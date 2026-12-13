/** Report the original bridge's registered/live machines to its parent process. */
type Computer = { id: string; label: string; connected?: boolean };
type Update = { type: 'local-computers'; available: boolean; computers: Computer[] };
type Bridge<Frame, Batch, Result> = {
  userComputers: { list(): Computer[] };
  registerProvider(sendFrame: Frame): () => void;
  submitResponses(batch: Batch): Result;
};
export function observeHostComputers<Frame, Batch, Result>(bridge: Bridge<Frame, Batch, Result>,
  { send, intervalMs = 5000 }: { send?(value: Update): void; intervalMs?: number } = {}) {
  if (!send && !process.send) return { bridge, close() {} };
  send ??= value => {
    if (process.connected) process.send?.(value, () => {});
  };
  const publish = () => {
    try {
      const computers = bridge.userComputers.list().map(({ id, label, connected }) => ({
        id, label, connected: connected === true,
        platform: id.startsWith('mac-') ? 'darwin' : id.startsWith('win-') ? 'win32' : id.startsWith('linux-') ? 'linux' : 'unknown',
        capabilities: ['exec', 'files'],
      }));
      send({ type: 'local-computers', available: true, computers });
    } catch {
      send({ type: 'local-computers', available: false, computers: [] });
    }
  };
  const timer = setInterval(publish, intervalMs);
  timer.unref();
  publish();
  return {
    bridge: {
      ...bridge,
      registerProvider(sendFrame: Frame) {
        const unregister = bridge.registerProvider(sendFrame);
        publish();
        return () => { unregister(); publish(); };
      },
      submitResponses(batch: Batch) {
        const result = bridge.submitResponses(batch);
        publish();
        return result;
      },
    },
    close() {
      clearInterval(timer);
      send({ type: 'local-computers', available: false, computers: [] });
    },
  };
}
