import { constructRecoveredModules } from './recovered-modules.mjs';
import { installRemoteBoxAdapter } from './remote-box.mjs';
import { createComputerParkOverrides, readDesktopParkConfig } from './idle-desktop-park.mjs';

export async function installRecoveredComputer(library, directory, env = process.env) {
  const original = library.getComputerRecoveryBindings();
  const parkEnabled = readDesktopParkConfig(env).enabled;
  const overrides = parkEnabled
    ? createComputerParkOverrides(original, message => console.warn(message))
    : undefined;
  const constructed = await constructRecoveredModules(library.computerRecoveryPlan,
    original, directory, 'Computer/Box', overrides ? { overrides } : {});
  const extraClasses = [library.LoopbackSandBox, original.LoopbackSandBox, constructed.bindings.LoopbackSandBox];
  const deployment = installRemoteBoxAdapter(constructed.bindings, original, env, extraClasses);
  const bindings = library.installRecoveredComputer(constructed.bindings);
  // The secrets applier talks to forever-box.box, which is typically the recovered
  // SharedDesktopSandBox wrapping a recovered LoopbackSandBox created inside
  // constructRecoveredModules — a different function object than library.LoopbackSandBox.
  installRemoteBoxAdapter(constructed.bindings, original, env, [
    ...extraClasses,
    bindings?.LoopbackSandBox,
    constructed.bindings.LoopbackSandBox,
  ]);
  wrapSharedDesktopApplyEnvironment(constructed.bindings);
  wrapSharedDesktopApplyEnvironment(bindings);
  return { installed: true, factoryLifetime: 'Once per Host process, before Harness and Host construction',
    bindings, sharedBindings: library.computerRecoveryPlan.modules.flatMap(module => module.sharedExports ?? []),
    modules: constructed.modules, originalDependencyCount: constructed.originalDependencyCount, deployment };
}

/** After applying env to the primary box, also push it to live per-bot fork windows. */
export function wrapSharedDesktopApplyEnvironment(bindings) {
  const shared = bindings?.SharedDesktopSandBox;
  if (!shared || typeof shared.prototype?.applyEnvironment !== 'function') return false;
  const prev = shared.prototype.applyEnvironment;
  if (prev.__forkWindowFanout) return false;
  async function applyEnvironment(ctx, update) {
    await prev.call(this, ctx, update);
    const inner = this.inner;
    if (inner && typeof inner.applyEnvironmentToLiveForkWindows === 'function') {
      await inner.applyEnvironmentToLiveForkWindows(ctx, update);
    }
  }
  applyEnvironment.__forkWindowFanout = true;
  shared.prototype.applyEnvironment = applyEnvironment;
  return true;
}
