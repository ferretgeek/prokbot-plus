// Declaration only. The runtime implementation is pinned by the seed manifest.
export function recordToolCallOrder(
  calls: readonly { toolCallId: string | number; toolName: string }[],
): (id: string | number) => void;
