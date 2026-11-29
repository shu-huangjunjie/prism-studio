import type { PrismBridgeAction } from '@prism/types';
import type { VaultFocusPayload } from '@vault/types';

type PrismActionHandler = (action: PrismBridgeAction) => void | Promise<void>;
type VaultFocusHandler = (payload: VaultFocusPayload) => void;

const prismListeners = new Set<PrismActionHandler>();
const vaultListeners = new Set<VaultFocusHandler>();
const pendingPrismActions: PrismBridgeAction[] = [];
const pendingVaultFocus: VaultFocusPayload[] = [];

/**
 * 0ms in-process event bus linking Context Vault and PrismStudio Workbench
 * inside the unified desktop shell (replaces cross-process TCP loopback).
 */
export const inProcessBridge = {
  dispatchToWorkbench(action: PrismBridgeAction): void {
    if (prismListeners.size === 0) {
      pendingPrismActions.push(action);
      return;
    }
    for (const handler of prismListeners) {
      void handler(action);
    }
  },

  subscribeWorkbench(handler: PrismActionHandler): () => void {
    prismListeners.add(handler);
    if (pendingPrismActions.length > 0) {
      const queued = pendingPrismActions.splice(0, pendingPrismActions.length);
      for (const act of queued) {
        void handler(act);
      }
    }
    return () => {
      prismListeners.delete(handler);
    };
  },

  dispatchToVault(payload: VaultFocusPayload): void {
    if (vaultListeners.size === 0) {
      pendingVaultFocus.push(payload);
      return;
    }
    for (const handler of vaultListeners) {
      handler(payload);
    }
  },

  subscribeVault(handler: VaultFocusHandler): () => void {
    vaultListeners.add(handler);
    if (pendingVaultFocus.length > 0) {
      const queued = pendingVaultFocus.splice(0, pendingVaultFocus.length);
      for (const item of queued) {
        handler(item);
      }
    }
    return () => {
      vaultListeners.delete(handler);
    };
  },
};
