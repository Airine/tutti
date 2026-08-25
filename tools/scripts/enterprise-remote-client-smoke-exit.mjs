export function createEnterpriseRemoteClientSmokeCompletionGate() {
  let state = "running";

  return Object.freeze({
    complete() {
      if (state !== "running") {
        return false;
      }
      state = "completed";
      return true;
    },
    hasTimedOut() {
      return state === "timed-out";
    },
    startTimeout() {
      if (state !== "running") {
        return false;
      }
      state = "timed-out";
      return true;
    }
  });
}

export function scheduleEnterpriseRemoteClientSmokeSuccessExit(input) {
  if (input.hasTimedOut()) {
    return false;
  }
  input.schedule(() => {
    if (!input.hasTimedOut()) {
      input.exit(0);
    }
  });
  return true;
}
