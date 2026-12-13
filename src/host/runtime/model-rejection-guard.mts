// The recovered Harness can leave a rejected model-stream branch unobserved
// after it has already turned the same failure into the current turn result.
function modelFailureDetails(reason: unknown) {
  let current = reason;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    if ('name' in current && current.name === 'ModelRequestError') {
      return { name: current.name, status: 'status' in current ? current.status : undefined,
        code: 'code' in current ? current.code : undefined };
    }
    current = 'cause' in current ? current.cause : undefined;
  }
  return undefined;
}

export function isContainedModelRejection(reason: unknown) {
  return modelFailureDetails(reason) !== undefined;
}

export function installModelRejectionGuard(target: { on(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown } = process) {
  target.on('unhandledRejection', reason => {
    const failure = modelFailureDetails(reason);
    if (failure) {
      // The request has its own error path; never include provider text or credentials in process logs.
      console.error(`[local-host] contained unhandled model rejection ${JSON.stringify(failure)}`);
      return;
    }
    // Attaching this listener changes Node's default rejection policy, so preserve it for unrelated defects.
    throw reason;
  });
}
