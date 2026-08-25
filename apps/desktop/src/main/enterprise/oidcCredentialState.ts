import type { SecureDesktopCredentialStore } from "./oidcContracts.ts";
import {
  createStoredRefreshCredentialContext,
  decodeStoredRefreshCredential,
  encodeStoredRefreshCredential,
  type StoredRefreshCredentialContext,
  type StoredRefreshCredentialContextInput,
  type StoredRefreshCredentialV2
} from "./oidcCredentialBinding.ts";

export interface EnterpriseOIDCCredentialState {
  readonly context: StoredRefreshCredentialContext;
  delete(): Promise<void>;
  deleteCurrent(): Promise<void>;
  load(signal?: AbortSignal): Promise<StoredRefreshCredentialV2 | null>;
  purgeOtherContexts(signal?: AbortSignal): Promise<void>;
  save(
    input: { refreshCredential: string; subject: string },
    signal?: AbortSignal
  ): Promise<void>;
}

export function createEnterpriseOIDCCredentialState(input: {
  context: StoredRefreshCredentialContextInput;
  store: SecureDesktopCredentialStore;
}): EnterpriseOIDCCredentialState {
  const context = createStoredRefreshCredentialContext(input.context);
  const legacyStorageKey = context.credentialKey;
  const purgeOtherContexts = (signal?: AbortSignal): Promise<void> =>
    input.store.deleteOtherRefreshCredentials?.(context.storageKey, signal) ??
    Promise.resolve();

  const deleteCurrentKeys = async (): Promise<void> => {
    const errors: unknown[] = [];
    for (const key of [context.storageKey, legacyStorageKey]) {
      try {
        await input.store.deleteRefreshCredential(key);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, "OIDC credential state cleanup failed.");
    }
  };
  const deleteKeys = async (): Promise<void> => {
    const errors: unknown[] = [];
    try {
      await purgeOtherContexts();
    } catch (error) {
      errors.push(error);
    }
    try {
      await deleteCurrentKeys();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, "OIDC credential state cleanup failed.");
    }
  };

  return {
    context,
    delete: deleteKeys,
    deleteCurrent: deleteCurrentKeys,
    async load(signal) {
      const serialized = await input.store.loadRefreshCredential(
        context.storageKey,
        signal
      );
      if (serialized === null) {
        // V1 used the caller-provided key directly. It has no trustworthy
        // issuer or client binding, so remove it without network traffic.
        await input.store.deleteRefreshCredential(legacyStorageKey, signal);
        return null;
      }
      try {
        return decodeStoredRefreshCredential(serialized, context.contextHash);
      } catch (error) {
        await deleteKeys();
        throw error;
      }
    },
    purgeOtherContexts,
    async save(value, signal) {
      // Prevent an old, raw-key V1 snapshot from coexisting with the bound V2
      // state in the current product namespace.
      await purgeOtherContexts(signal);
      await input.store.deleteRefreshCredential(legacyStorageKey, signal);
      await input.store.saveRefreshCredential(
        context.storageKey,
        encodeStoredRefreshCredential({
          contextHash: context.contextHash,
          refreshCredential: value.refreshCredential,
          subject: value.subject,
          version: 2
        }),
        signal
      );
    }
  };
}
