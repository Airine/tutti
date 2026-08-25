export function createEnterpriseRemoteClientSmokeCompletionGate(): Readonly<{
  complete(): boolean;
  hasTimedOut(): boolean;
  startTimeout(): boolean;
}>;

export function scheduleEnterpriseRemoteClientSmokeSuccessExit(input: {
  exit(code: number): void;
  hasTimedOut(): boolean;
  schedule(callback: () => void): unknown;
}): boolean;
