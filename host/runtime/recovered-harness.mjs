import { constructRecoveredModules } from './recovered-modules.mjs';
import { wrapAnysphereAgent, wrapCreateTurnAgentComposition } from './turn-continuity.mjs';
import { wrapSkillTurns } from './skill-files.mjs';
import { wrapCursorPluginTurns } from './cursor-plugin-files.mjs';
import { normalizeSubagentKey, RESERVED_SUBAGENT_NAMES } from '../server/cursor-plugins.mjs';
import {
  wrapBuildSandSubagentSystemPrompt,
  wrapBuildSubagentConfigs,
  wrapBuildTurnTools,
  wrapSandSubagentHostAdapter,
} from './cursor-plugin-subagents.mjs';

/**
 * Derive the built-in subagent reservation set directly from the pinned Harness bindings
 * so future upstream built-in subagents (such as executor or swarm roles) can never be
 * shadowed by a plugin subagent.
 */
function collectReservedSubagentKeys(original, extra) {
  const keys = new Set(RESERVED_SUBAGENT_NAMES);
  if (extra) {
    for (const item of extra) {
      const normalized = normalizeSubagentKey(item);
      if (normalized) keys.add(normalized);
    }
  }
  const nameOf = typeof original?.getSubagentTypeName === 'function'
    ? config => original.getSubagentTypeName(config.subagent_type)
    : config => config?.subagent_type?.type?.value?.name ?? config?.subagent_type?.type?.case;
  const addConfig = config => {
    if (!config?.subagent_type) return;
    const name = nameOf(config);
    const normalized = normalizeSubagentKey(name);
    if (normalized) keys.add(normalized);
  };
  try {
    if (typeof original?.buildSubagentConfigs === 'function') {
      const builtIns = original.buildSubagentConfigs({
        customSubagents: [],
        includeComputerUseSubagent: true,
        includeExploreSubagent: true,
        includeShellSubagent: true,
        includeDebugSubagent: true,
        includeBrowserUseSubagent: true,
        includeWatchVideoSubagent: true,
        includeVideoReviewSubagent: true,
        includeVmSetupHelperSubagent: true,
        includePastConversationExplorerSubagent: true,
        includeCursorBlameLearningSubagent: true,
        includeGrindSwarmSubagent: true,
        includeCursorGuideSubagent: true,
        includeCiInvestigatorSubagent: true,
        includeBugbotSubagent: true,
        includeSecurityReviewSubagent: true,
        includeFsdSubagent: true,
        includeBestOfNRunnerSubagent: true,
        subagentModelOverrides: {},
      });
      for (const cfg of Array.isArray(builtIns) ? builtIns : []) addConfig(cfg);
    }
  } catch {
    // Fall back to static RESERVED_SUBAGENT_NAMES if a test mock supplies a partial binding.
  }
  for (const factory of [
    () => original?.createSandExecutorSubagentConfig?.(),
    () => original?.createSandComputerUseSubagentConfig?.({ browserUseOffered: true }),
    () => original?.createSandBrowserUseSubagentConfig?.(),
  ]) {
    try { addConfig(factory()); } catch {}
  }
  return keys;
}

export function constructRecoveredHarness(library, directory, options = {}) {
  const original = library.getHarnessRecoveryBindings();
  if (typeof original.AnysphereAgent !== 'function') {
    throw new TypeError('Missing Harness dependency: AnysphereAgent');
  }
  const pluginOptions = {
    ...options,
    reservedSubagentKeys: collectReservedSubagentKeys(original, options.reservedSubagentKeys),
  };
  const bindings = {
    ...original,
    AnysphereAgent: wrapAnysphereAgent(original.AnysphereAgent),
    ...(typeof original.buildSubagentConfigs === 'function'
      ? { buildSubagentConfigs: wrapBuildSubagentConfigs(original.buildSubagentConfigs, pluginOptions) } : {}),
    ...(typeof original.buildSandSubagentSystemPrompt === 'function'
      ? { buildSandSubagentSystemPrompt: wrapBuildSandSubagentSystemPrompt(original.buildSandSubagentSystemPrompt, pluginOptions) } : {}),
    ...(typeof original.buildTurnTools === 'function'
      ? { buildTurnTools: wrapBuildTurnTools(original.buildTurnTools, pluginOptions) } : {}),
  };
  const hasAdapterExport = library.harnessRecoveryPlan?.modules?.some(module =>
    (module.exports ?? []).includes('SandSubagentHostAdapter') || (module.sharedExports ?? []).includes('SandSubagentHostAdapter'));
  return constructRecoveredModules(library.harnessRecoveryPlan, bindings, directory, 'Harness', {
    overrides: {
      ...(hasAdapterExport
        ? { SandSubagentHostAdapter: recovered => wrapSandSubagentHostAdapter(recovered, original.SubagentArgs, pluginOptions) } : {}),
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
