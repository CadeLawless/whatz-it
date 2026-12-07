import { createContext, type PropsWithChildren, use, useMemo } from 'react';

import {
  fallbackCommerceState,
  type CommerceProductState,
  type CommerceTarget,
} from './commerce-state';
import type { BundleOffer } from './bundle-offer';
import type { CatalogSnapshot } from '@/catalog/catalog-snapshot';
import { commerceListingVisible, commerceTarget } from './commerce-availability';

export type CommerceAdapter = {
  getProductState: (target: CommerceTarget) => CommerceProductState;
  getBundleOffer?: (bundleId: string) => BundleOffer | null;
  getOwnedDeckIds?: () => ReadonlySet<string>;
  purchase?: (target: CommerceTarget) => void | Promise<void>;
  restorePurchases?: () => void | Promise<void>;
  restoreState?: CommerceRestoreState;
  refreshCommerceConnection?: () => void | Promise<void>;
  refreshStoreProducts?: () => void | Promise<void>;
  retryPreparation?: (target: CommerceTarget) => void | Promise<void>;
  testing?: CommerceTestingAdapter;
};

export type CommerceTestingState =
  | { status: 'idle' }
  | { status: 'working'; operation: 'new-device' | 'reset-ownership' }
  | { status: 'success'; message: string }
  | { status: 'error'; message: string };

export type CommerceTestingAdapter = {
  simulateNewDevice: () => void | Promise<void>;
  resetSandboxOwnership: () => void | Promise<void>;
  state: CommerceTestingState;
};

export type CommerceRestoreState =
  | { status: 'idle' }
  | { status: 'restoring' }
  | {
      status: 'success';
      newlyRestoredProductCount: number;
      restoredProductCount: number;
    }
  | { status: 'error'; message: string };

const fallbackAdapter: CommerceAdapter = {
  getProductState: fallbackCommerceState,
};

const CommerceContext = createContext<CommerceAdapter>(fallbackAdapter);

export function CommerceProvider({
  adapter,
  children,
}: PropsWithChildren<{ adapter: CommerceAdapter }>) {
  return <CommerceContext value={adapter}>{children}</CommerceContext>;
}

export function useCommerceProduct(target: CommerceTarget) {
  const adapter = use(CommerceContext);
  const state = adapter.getProductState(target);

  return {
    purchase:
      adapter.purchase && state.status === 'available' && !state.blocked
        ? () => adapter.purchase?.(target)
        : undefined,
    retry:
      (state.status === 'offline' || (state.status === 'unavailable'
        && (state.reason === 'store_unavailable' || state.reason === 'service_unavailable')))
        ? () => Promise.all([adapter.refreshCommerceConnection?.(), adapter.refreshStoreProducts?.()])
        : state.status === 'retry' && adapter.retryPreparation
        ? () => adapter.retryPreparation?.(target)
        : undefined,
    state,
  };
}

export function localizedCommercePrice(state: CommerceProductState) {
  if (state.status === 'available' || state.status === 'purchasing') {
    return state.localizedPrice;
  }
  return undefined;
}

export function useStorefrontAvailability(catalog: CatalogSnapshot) {
  const adapter = use(CommerceContext);
  return useMemo(() => {
    const deckStates = catalog.decks.map((deck) => [
      deck.id, adapter.getProductState(commerceTarget(deck, 'deck')),
    ] as const);
    const bundleStates = catalog.bundles.map((bundle) => [
      bundle.id, adapter.getProductState(commerceTarget(bundle, 'bundle')),
    ] as const);
    const states = [...deckStates, ...bundleStates].map(([, state]) => state);
    return {
      deckIds: new Set(deckStates.filter(([, state]) => commerceListingVisible(state)).map(([id]) => id)),
      bundleIds: new Set(bundleStates.filter(([, state]) => commerceListingVisible(state)).map(([id]) => id)),
      checking: states.some((state) => state.status === 'loading'),
      unavailable: states.some((state) => state.status === 'offline' || (state.status === 'unavailable'
        && (state.reason === 'store_unavailable' || state.reason === 'service_unavailable'))),
      refresh: () => Promise.all([adapter.refreshCommerceConnection?.(), adapter.refreshStoreProducts?.()]),
    };
  }, [adapter, catalog]);
}

export function useBundleOffer(bundleId: string) {
  return use(CommerceContext).getBundleOffer?.(bundleId) ?? null;
}

const noOwnedDeckIds: ReadonlySet<string> = new Set();

export function useOwnedDeckIds() {
  return use(CommerceContext).getOwnedDeckIds?.() ?? noOwnedDeckIds;
}

export function useRestorePurchases() {
  const adapter = use(CommerceContext);
  return {
    restorePurchases: adapter.restorePurchases,
    state: adapter.restoreState ?? { status: 'idle' as const },
  };
}

export function useCommerceTesting() {
  return use(CommerceContext).testing;
}
