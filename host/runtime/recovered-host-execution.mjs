import { combineRecoveryPlans, constructRecoveredModules } from './recovered-modules.mjs';
import { withLocalLibraryRunner } from './host-library-files.mjs';
import { withCommandHistoryFilter } from './chat-commands.mjs';
import { withMcpBotAccessRunner } from './mcp-bot-access.mjs';
import { withSkillBotAccessRunner } from './skill-bot-access.mjs';
import {
  wrapResolveNamedActivityHold,
  wrapRunLifecycle,
  wrapTurnRuntime,
} from './turn-continuity.mjs';

export async function installRecoveredHostExecutionAndSession(library, directory) {
  const plans = [library.hostExecutionRecoveryPlan, library.hostSessionRecoveryPlan];
  const original = library.getHostExecutionRecoveryBindings();
  for (const [name, value] of Object.entries(library.getHostSessionRecoveryBindings())) {
    if (Object.hasOwn(original, name) && original[name] !== value) throw new Error(`Inconsistent recovery identity: ${name}`);
    original[name] = value;
  }
  if (typeof original.SandAgentRunner !== 'function') {
    throw new TypeError('Missing Host execution dependency: SandAgentRunner');
  }
  if (typeof original.resolveNamedActivityHold !== 'function') {
    throw new TypeError('Missing Host execution dependency: resolveNamedActivityHold');
  }
  if (!original.INITIAL_NAMED_ACTIVITY_HOLD_STATE || typeof original.INITIAL_NAMED_ACTIVITY_HOLD_STATE !== 'object') {
    throw new TypeError('Missing Host execution dependency: INITIAL_NAMED_ACTIVITY_HOLD_STATE');
  }
  if (typeof original.setTurnTraceAttributes !== 'function') {
    throw new TypeError('Missing Host execution dependency: setTurnTraceAttributes');
  }
  const plan = combineRecoveryPlans(plans);
  original.SandAgentRunner = withMcpBotAccessRunner(
    withLocalLibraryRunner(
      withSkillBotAccessRunner(withCommandHistoryFilter(original.SandAgentRunner)),
      library,
    ),
  );
  original.resolveNamedActivityHold = wrapResolveNamedActivityHold(
    original.resolveNamedActivityHold,
    original.INITIAL_NAMED_ACTIVITY_HOLD_STATE,
  );
  const constructed = await constructRecoveredModules(plan, original, directory, 'Host execution/session', {
    overrides: {
      RunLifecycle: recovered => wrapRunLifecycle(recovered),
      TurnRuntime: recovered => wrapTurnRuntime(recovered, {
        setTurnTraceAttributes: original.setTurnTraceAttributes,
      }),
    },
  });
  // Both groups are validated and constructed before changing either bundle group.
  const sessionBindings = library.installRecoveredHostSession(constructed.bindings);
  const executionBindings = library.installRecoveredHostExecution(constructed.bindings);
  const describe = (source, bindings) => {
    const files = new Set(source.modules.map(module => module.name));
    const modules = constructed.modules.filter(module => files.has(module.file));
    return { installed: true, factoryLifetime: 'Once per Host process, jointly ordered after Harness and before SandHost construction',
      bindings, modules, originalDependencyCount: new Set(plan.modules.filter(module => files.has(module.name))
        .flatMap(module => module.originalDependencies)).size };
  };
  return { hostExecution: describe(plans[0], executionBindings), hostSession: describe(plans[1], sessionBindings),
    jointFactoryOrder: plan.modules.map(module => module.name) };
}
