import { constructRecoveredModules } from './recovered-modules.mjs';
import { wrapAnysphereAgent, wrapCreateTurnAgentComposition } from './turn-continuity.mjs';
import { wrapSkillTurns } from './skill-files.mjs';
import { wrapCursorPluginTurns } from './cursor-plugin-files.mjs';
import {
  wrapBuildSandSubagentSystemPrompt,
  wrapBuildSubagentConfigs,
  wrapBuildTurnTools,
  wrapSandSubagentHostAdapter,
} from './cursor-plugin-subagents.mjs';

export function constructRecoveredHarness(library, directory, options = {}) {
  const original = library.getHarnessRecoveryBindings();
  if (typeof original.AnysphereAgent !== 'function') {
    throw new TypeError('Missing Harness dependency: AnysphereAgent');
  }
  const bindings = {
    ...original,
    AnysphereAgent: wrapAnysphereAgent(original.AnysphereAgent),
    ...(typeof original.buildSubagentConfigs === 'function'
      ? { buildSubagentConfigs: wrapBuildSubagentConfigs(original.buildSubagentConfigs, options) } : {}),
    ...(typeof original.buildSandSubagentSystemPrompt === 'function'
      ? { buildSandSubagentSystemPrompt: wrapBuildSandSubagentSystemPrompt(original.buildSandSubagentSystemPrompt, options) } : {}),
    ...(typeof original.buildTurnTools === 'function'
      ? { buildTurnTools: wrapBuildTurnTools(original.buildTurnTools, options) } : {}),
  };
  const hasAdapterExport = library.harnessRecoveryPlan?.modules?.some(module =>
    (module.exports ?? []).includes('SandSubagentHostAdapter') || (module.sharedExports ?? []).includes('SandSubagentHostAdapter'));
  return constructRecoveredModules(library.harnessRecoveryPlan, bindings, directory, 'Harness', {
    overrides: {
      ...(hasAdapterExport
        ? { SandSubagentHostAdapter: recovered => wrapSandSubagentHostAdapter(recovered, original.SubagentArgs, options) } : {}),
      createTurnAgentComposition: recovered => wrapCreateTurnAgentComposition(recovered),
      createTurnRunShell: recovered => wrapCursorPluginTurns(wrapSkillTurns(recovered)),
    },
  });
}

export async function installRecoveredHarness(library, directory, options = {}) {
  const constructed = await constructRecoveredHarness(library, directory, options);
  const bindings = library.installRecoveredHarness(constructed.bindings);
  return { installed: true, factoryLifetime: 'One instance of each module per Host process',
    bindings, modules: constructed.modules, originalDependencyCount: constructed.originalDependencyCount };
}
