export type DesktopRemoteAuthorizationInvalidationReason =
  | "assignment_invalidated"
  | "authorization_invalidated"
  | "credential_refresh_failed"
  | "logout"
  | "runtime_stop"
  | "update_readiness_failed";

export interface DesktopRemoteAuthorizationSnapshot {
  active: boolean;
  epoch: number;
  reason: DesktopRemoteAuthorizationInvalidationReason | null;
}

export type DesktopRemoteAuthorizationInvalidationListener = (
  reason: DesktopRemoteAuthorizationInvalidationReason,
  epoch: number
) => void;

export interface DesktopRemoteAuthorizationLease {
  assertCurrent(expectedEpoch?: number): void;
  invalidate(reason: DesktopRemoteAuthorizationInvalidationReason): boolean;
  snapshot(): DesktopRemoteAuthorizationSnapshot;
  subscribe(
    listener: DesktopRemoteAuthorizationInvalidationListener
  ): () => void;
}

export class DesktopRemoteAuthorizationError extends Error {
  constructor() {
    super("Remote desktop authorization is no longer active.");
    this.name = "DesktopRemoteAuthorizationError";
  }
}

export function createDesktopRemoteAuthorizationLease(): DesktopRemoteAuthorizationLease {
  let snapshot: DesktopRemoteAuthorizationSnapshot = {
    active: true,
    epoch: 0,
    reason: null
  };
  const listeners = new Set<DesktopRemoteAuthorizationInvalidationListener>();

  return {
    assertCurrent(expectedEpoch) {
      if (
        !snapshot.active ||
        (expectedEpoch !== undefined && expectedEpoch !== snapshot.epoch)
      ) {
        throw new DesktopRemoteAuthorizationError();
      }
    },
    invalidate(reason) {
      if (!snapshot.active) {
        return false;
      }
      snapshot = {
        active: false,
        epoch: snapshot.epoch + 1,
        reason
      };

      const errors: unknown[] = [];
      for (const listener of [...listeners]) {
        try {
          listener(reason, snapshot.epoch);
        } catch (error) {
          errors.push(error);
        }
      }
      listeners.clear();
      if (errors.length > 0) {
        throw new AggregateError(
          errors,
          "Remote desktop authorization cleanup failed."
        );
      }
      return true;
    },
    snapshot() {
      return { ...snapshot };
    },
    subscribe(listener) {
      if (!snapshot.active && snapshot.reason) {
        listener(snapshot.reason, snapshot.epoch);
        return () => undefined;
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };
}
