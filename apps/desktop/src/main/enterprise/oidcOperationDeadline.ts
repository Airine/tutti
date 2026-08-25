const maximumEnterpriseOIDCRefreshTimeoutMs = 60_000;

export function normalizeEnterpriseOIDCRefreshTimeoutMs(
  value: number | undefined
): number {
  const timeoutMs = value ?? maximumEnterpriseOIDCRefreshTimeoutMs;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > maximumEnterpriseOIDCRefreshTimeoutMs
  ) {
    throw new Error(
      "Enterprise OIDC refresh timeout must be between 1 and 60000 milliseconds."
    );
  }
  return timeoutMs;
}

export async function runWithEnterpriseOIDCRefreshDeadline<T>(input: {
  onLateFailure?(error: unknown): void;
  onTimeout(operation: Promise<T>): void;
  operation(signal: AbortSignal): Promise<T>;
  timeoutError: Error;
  timeoutMs: number;
}): Promise<T> {
  const abortController = new AbortController();
  const operation = Promise.resolve().then(() =>
    input.operation(abortController.signal)
  );
  void operation.catch((error: unknown) => {
    input.onLateFailure?.(error);
  });

  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      input.onTimeout(operation);
      abortController.abort(input.timeoutError);
      reject(input.timeoutError);
    }, input.timeoutMs);
  });

  try {
    return await Promise.race([operation, deadline]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

export async function waitForEnterpriseOIDCBoundedOperation<T>(input: {
  operation: Promise<T>;
  timeoutError: Error;
  timeoutMs: number;
}): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => reject(input.timeoutError), input.timeoutMs);
  });
  // Promise.race observes a late rejection even after the deadline wins.
  try {
    return await Promise.race([input.operation, deadline]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

export function notifyTerminalTokenFailure(
  callback: (() => void) | undefined
): void {
  try {
    callback?.();
  } catch {
    // Credential cleanup must still run even if an injected observer fails.
  }
}

export async function waitForStableAuthorizationCleanup(
  readTail: () => Promise<void>
): Promise<void> {
  for (;;) {
    const observed = readTail();
    await observed;
    await Promise.resolve();
    if (observed === readTail()) {
      return;
    }
  }
}

export async function waitForEnterpriseOIDCAbortSignal<T>(
  operation: Promise<T>,
  signal: AbortSignal | undefined
): Promise<T> {
  if (!signal) {
    return operation;
  }
  signal.throwIfAborted();
  let rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const onAbort = (): void => {
    rejectAbort(signal.reason);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
