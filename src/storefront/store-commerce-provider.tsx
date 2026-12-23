import NetInfo from '@react-native-community/netinfo';
import Constants from 'expo-constants';
import { ErrorCode, fetchProducts, getAvailablePurchases, type Product, type Purchase, useIAP } from 'expo-iap';
import { type PropsWithChildren, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';

import { openCatalogDatabase } from '@/catalog/catalog-database';
import { useCatalog } from '@/catalog/catalog-provider';

import {
  configuredCommerceApiBaseUrl,
  CommerceApiError,
  fetchEntitlements,
  reconcileGoogleSnapshot,
  registerInstallation,
  resetSandboxPurchases,
  type CommerceEntitlements,
  verifyApplePurchase,
  verifyGooglePurchase,
} from './commerce-api';
import { selectBundleProduct, type StorePlatform } from './bundle-product-selection';
import { bundleOffer } from './bundle-offer';
import {
  collectApplePurchasesForRestore,
  reconcileApplePurchases,
} from './apple-purchase-restore';
import { GoogleRestorePreparationError, reconcileGooglePurchases } from './google-purchase-restore';
import {
  CommerceProvider,
  type CommerceAdapter,
  type CommerceRestoreState,
  type CommerceTestingState,
} from './commerce-provider';
import {
  entitledCommerceState,
  type CommerceProductState,
  type CommerceTarget,
} from './commerce-state';
import { installEntitledDeck } from './entitled-deck-installer';
import { APPLE_LIFETIME_ALL_DECKS_PRODUCT_ID } from './lifetime-access';
import { GOOGLE_PROMO_ALL_DECKS_PRODUCT_ID } from './google-promo-access';
import {
  EntitledDeckPreparationError,
  EntitledDeckPreparationQueue,
  entitlementsForPreparation,
} from './entitled-deck-preparation';
import { resetLocalPaidOwnership } from './commerce-testing';
import { describeCommerceError, logCommerceDiagnostic } from './commerce-diagnostics';
import {
  commerceProductFingerprint,
  commerceProductIndexFromFingerprint,
} from './commerce-product-index';
import {
  productsForCurrentCatalog,
  refreshCommerceSession,
  unownedCommerceState,
  type CommerceConnectionState,
  type StoreProductRequestState,
} from './commerce-availability';
import {
  loadOrCreateInstallationIdentity,
  resetInstallationIdentity,
  type InstallationIdentity,
} from './installation-identity';

type OwnedProduct = CommerceEntitlements['products'][number];
type StoreProductSnapshot = {
  fingerprint: string;
  status: StoreProductRequestState;
  products: Product[];
};

const STORE_CONNECTION_TIMEOUT_MS = 10_000;
const STORE_PROMPT_DELAY_NOTICE_MS = 8_000;

type ActivePurchase = {
  operationId: string;
  productId: string;
  startedAt: number;
  target: { kind: 'deck' | 'bundle'; id: string };
};

export function StoreCommerceProvider({ children }: PropsWithChildren) {
  const catalogState = useCatalog();
  const { catalog, refreshCatalog } = catalogState;
  const catalogSyncStatus = catalogState.status === 'ready'
    ? catalogState.syncStatus
    : null;
  const apiBaseUrl = configuredCommerceApiBaseUrl();
  const [identity, setIdentity] = useState<InstallationIdentity | null>(null);
  const [ownedProducts, setOwnedProducts] = useState<OwnedProduct[]>([]);
  const [ownedDeckIds, setOwnedDeckIds] = useState<Set<string>>(new Set());
  const [ownsAllAccess, setOwnsAllAccess] = useState(false);
  const [operationStates, setOperationStates] = useState<Map<string, CommerceProductState>>(new Map());
  const [activePurchase, setActivePurchase] = useState<ActivePurchase | null>(null);
  const [purchaseErrors, setPurchaseErrors] = useState<Map<string, string>>(new Map());
  const [restoreState, setRestoreState] = useState<CommerceRestoreState>({ status: 'idle' });
  const [testingState, setTestingState] = useState<CommerceTestingState>({ status: 'idle' });
  const [serviceState, setServiceState] = useState<CommerceConnectionState>('loading');
  const [networkOffline, setNetworkOffline] = useState(false);
  const [storeSnapshot, setStoreSnapshot] = useState<StoreProductSnapshot>({
    fingerprint: '', status: 'waiting', products: [],
  });
  const processedTransactions = useRef(new Set<string>());
  const failedPurchases = useRef(new Map<string, Purchase>());
  const restoreInFlight = useRef(false);
  const lifetimeRefreshInFlight = useRef(false);
  const connectionRefreshRef = useRef<Promise<boolean> | null>(null);
  const storeProductRefreshRef = useRef<{ fingerprint: string; request: Promise<void> } | null>(null);
  const storeRequestGeneration = useRef(0);
  const activePurchaseRef = useRef<ActivePurchase | null>(null);

  const storePlatform: StorePlatform | null = Platform.OS === 'ios'
    ? 'apple'
    : Platform.OS === 'android'
      ? 'google'
      : null;
  const storeProductFingerprint = storePlatform
    ? commerceProductFingerprint(catalog, storePlatform)
    : '[]';
  const storeProducts = useMemo(
    () => commerceProductIndexFromFingerprint(storeProductFingerprint),
    [storeProductFingerprint],
  );
  const currentFingerprintRef = useRef(storeProductFingerprint);
  useEffect(() => {
    currentFingerprintRef.current = storeProductFingerprint;
  }, [storeProductFingerprint]);
  const storeProductRequestState = storeSnapshot.fingerprint === storeProductFingerprint
    ? storeSnapshot.status : 'waiting';
  const products = useMemo(
    () => productsForCurrentCatalog(storeSnapshot, storeProductFingerprint),
    [storeProductFingerprint, storeSnapshot],
  );

  const setTargetState = useCallback((target: { kind: string; id: string }, state?: CommerceProductState) => {
    const key = `${target.kind}:${target.id}`;
    setOperationStates((current) => {
      const next = new Map(current);
      if (state) next.set(key, state);
      else next.delete(key);
      return next;
    });
  }, []);

  const clearActivePurchase = useCallback((operationId?: string) => {
    if (!activePurchaseRef.current || (operationId && activePurchaseRef.current.operationId !== operationId)) return;
    activePurchaseRef.current = null;
    setActivePurchase(null);
  }, []);

  const setPurchaseError = useCallback((target: { kind: string; id: string }, error?: unknown) => {
    const key = `${target.kind}:${target.id}`;
    setPurchaseErrors((current) => {
      const next = new Map(current);
      if (error && !isPurchaseCancellation(error)) next.set(key, 'The store could not start your purchase. Please try again.');
      else next.delete(key);
      return next;
    });
  }, []);

  const preparationQueue = useMemo(
    () => new EntitledDeckPreparationQueue<{
      database: Awaited<ReturnType<typeof openCatalogDatabase>>;
      identity: InstallationIdentity;
    }>(
      async (deckId, ownershipSource, context) => {
        if (!apiBaseUrl) return;
        await installEntitledDeck(
          context.database,
          apiBaseUrl,
          context.identity,
          deckId,
          ownershipSource,
        );
      },
      refreshCatalog,
    ),
    [apiBaseUrl, refreshCatalog],
  );

  const persistEntitlements = useCallback(async (entitlements: CommerceEntitlements) => {
    const database = await openCatalogDatabase();
    await database.withExclusiveTransactionAsync(async (transaction) => {
      await transaction.runAsync('DELETE FROM commerce_entitlements');
      await transaction.runAsync('DELETE FROM commerce_deck_entitlements');
      for (const product of entitlements.products) {
        await transaction.runAsync(
          `INSERT INTO commerce_entitlements (product_id, target_type, target_id, verified_at)
           VALUES (?, ?, ?, ?)`,
          product.productId,
          product.kind,
          product.targetId,
          entitlements.verifiedAt,
        );
      }
      for (const deckId of new Set(entitlements.deckIds)) {
        await transaction.runAsync(
          'INSERT INTO commerce_deck_entitlements (deck_id, verified_at) VALUES (?, ?)',
          deckId,
          entitlements.verifiedAt,
        );
      }
      await transaction.runAsync(
        `INSERT INTO commerce_state (singleton_id, last_synced_at, last_error_code)
         VALUES (1, ?, NULL)
         ON CONFLICT(singleton_id) DO UPDATE SET
           last_synced_at = excluded.last_synced_at, last_error_code = NULL`,
        entitlements.verifiedAt,
      );
    });
    setOwnedProducts(entitlements.products);
    setOwnedDeckIds(new Set(entitlements.deckIds));
    setOwnsAllAccess(entitlements.allAccess === true);
    return database;
  }, []);

  const prepareEntitledDecks = useCallback(async (
    entitlements: CommerceEntitlements,
    currentIdentity: InstallationIdentity,
    requiredDeckIds?: readonly string[],
  ) => {
    if (!apiBaseUrl) return;
    const database = await openCatalogDatabase();
    try {
      await preparationQueue.prepare(
        currentIdentity.installationId,
        entitlementsForPreparation(entitlements, requiredDeckIds),
        { database, identity: currentIdentity },
      );
    } catch (error) {
      if (error instanceof EntitledDeckPreparationError) {
        logCommerceDiagnostic('entitled-deck-preparation-failed', {
          failures: error.failures.map((failure) => ({
            deckId: failure.deckId,
            error: describeCommerceError(failure.error),
          })),
        }, 'warn');
      }
      throw error;
    }
  }, [apiBaseUrl, preparationQueue]);

  const refreshCommerceConnection = useCallback(() => {
    if (!apiBaseUrl || !storePlatform) return Promise.resolve(false);
    // The initial catalog state is `loading`, so syncStatus is null until the
    // first server manifest has either activated or failed. Starting commerce
    // during that window can observe bundled paid-deck rows before their
    // protected content hashes have been hydrated from the manifest.
    if (catalogSyncStatus === null || catalogSyncStatus === 'syncing') {
      logCommerceDiagnostic('server-refresh-deferred-for-catalog-sync');
      return Promise.resolve(false);
    }
    if (connectionRefreshRef.current) return connectionRefreshRef.current;

    const startedAt = Date.now();
    logCommerceDiagnostic('server-refresh-started');
    const request = (async () => {
      const { entitlements } = await refreshCommerceSession({
        connect: async () => {
          const currentIdentity = await loadOrCreateInstallationIdentity();
          setIdentity(currentIdentity);
          await registerInstallation(apiBaseUrl, currentIdentity, storePlatform);
          const entitlements = await fetchEntitlements(apiBaseUrl, currentIdentity);
          await persistEntitlements(entitlements);
          return { currentIdentity, entitlements };
        },
        ready: () => setServiceState('ready'),
        prepare: ({ currentIdentity, entitlements }) => prepareEntitledDecks(entitlements, currentIdentity),
        preparationFailed: (error) => {
          logCommerceDiagnostic('server-refresh-content-preparation-failed', {
            error: describeCommerceError(error),
          }, 'warn');
        },
      });
      logCommerceDiagnostic('server-refresh-completed', {
        durationMs: Date.now() - startedAt,
        productCount: entitlements.products.length,
      });
      return true;
    })()
      .catch((error) => {
        logCommerceDiagnostic('server-refresh-failed', {
          durationMs: Date.now() - startedAt,
          error: describeCommerceError(error),
        }, 'warn');
        console.warn('[StoreCommerce] Commerce connection refresh failed', error);
        setServiceState('error');
        return false;
      })
      .finally(() => {
        if (connectionRefreshRef.current === request) {
          connectionRefreshRef.current = null;
        }
      });

    connectionRefreshRef.current = request;
    return request;
  }, [apiBaseUrl, catalogSyncStatus, persistEntitlements, prepareEntitledDecks, storePlatform]);

  const processPurchaseRef = useRef<(purchase: Purchase) => Promise<void>>(async () => {});
  const iap = useIAP({
    onPurchaseSuccess: (purchase) => {
      const currentActive = activePurchaseRef.current;
      const active = currentActive?.productId === purchase.productId
        ? currentActive
        : null;
      logCommerceDiagnostic('store.purchase-success-callback', {
        elapsedMs: active ? Date.now() - active.startedAt : null,
        operationId: active?.operationId ?? null,
        productId: purchase.productId,
        purchaseState: purchase.purchaseState,
        tokenPresent: Boolean(purchase.purchaseToken),
      });
      if (restoreInFlight.current) {
        logCommerceDiagnostic('restore.purchase-callback-deferred', {
          productId: purchase.productId,
        });
        return;
      }
      void processPurchaseRef.current(purchase);
    },
    onPurchaseError: (error) => {
      const active = activePurchaseRef.current;
      const target = error.productId
        ? storeProducts.get(error.productId)
          ?? (active?.productId === error.productId ? active.target : undefined)
        : active?.target;
      logCommerceDiagnostic('store.purchase-error-callback', {
        elapsedMs: active ? Date.now() - active.startedAt : null,
        error: describeCommerceError(error),
        operationId: active?.operationId ?? null,
        productId: error.productId ?? active?.productId ?? null,
      }, 'warn');
      if (target) {
        setTargetState(target);
        setPurchaseError(target, error);
      }
      if (!error.productId || active?.productId === error.productId) {
        clearActivePurchase(active?.operationId);
      }
    },
    onError: (error) => {
      logCommerceDiagnostic('store.general-error', {
        error: describeCommerceError(error),
      }, 'warn');
      console.error('[StoreCommerce] App Store request failed', error);
    },
  });

  const {
    connected,
    finishTransaction,
    reconnect,
    requestPurchase,
    restorePurchases: restoreStorePurchases,
  } = iap;
  const prices = useMemo(
    () => new Map(products.map((product) => [product.id, product.displayPrice])),
    [products],
  );
  const storePrices = useMemo(
    () => new Map(products.map((product) => [
      product.id,
      { currency: product.currency, price: product.price },
    ])),
    [products],
  );

  useEffect(() => {
    logCommerceDiagnostic('store.connection-state', {
      connected,
      loadedProductCount: products.length,
    });
  }, [connected, products.length]);

  const refreshStoreProducts = useCallback(() => {
    if (!storePlatform || storeProducts.size === 0) return Promise.resolve();
    if (storeProductRefreshRef.current?.fingerprint === storeProductFingerprint) {
      return storeProductRefreshRef.current.request;
    }
    const fingerprint = storeProductFingerprint;
    const generation = ++storeRequestGeneration.current;
    setStoreSnapshot({ fingerprint, status: 'loading', products: [] });
    const startedAt = Date.now();
    logCommerceDiagnostic('store.products-requested', {
      connected,
      productCount: storeProducts.size,
    });

    const request = (async () => {
      try {
        const storeConnected = connected || await reconnect();
        if (!storeConnected) {
          throw new Error('The App Store connection is unavailable.');
        }

        // The hook merges results with previous products. Use the raw response so a
        // removed product or an older catalog request cannot keep an offer visible.
        const result = await fetchProducts({ skus: [...storeProducts.keys()], type: 'in-app' });
        if (currentFingerprintRef.current !== fingerprint || storeRequestGeneration.current !== generation) return;
        const returnedProducts = (result ?? []) as Product[];
        setStoreSnapshot({ fingerprint, status: 'complete', products: returnedProducts });
        logCommerceDiagnostic('store.products-request-returned', {
          durationMs: Date.now() - startedAt,
          requestedProductCount: storeProducts.size,
          missingProductIds: [...storeProducts.keys()].filter((id) => !returnedProducts.some((product) => product.id === id)),
        });
      } catch (error) {
        logCommerceDiagnostic('store.products-request-failed', {
          durationMs: Date.now() - startedAt,
          error: describeCommerceError(error),
          requestedProductCount: storeProducts.size,
        }, 'warn');
        console.error('[StoreCommerce] Product loading failed', error);
        if (currentFingerprintRef.current === fingerprint && storeRequestGeneration.current === generation) {
          setStoreSnapshot({ fingerprint, status: 'error', products: [] });
        }
      }
    })().finally(() => {
      if (storeProductRefreshRef.current?.request === request) {
        storeProductRefreshRef.current = null;
      }
    });

    storeProductRefreshRef.current = { fingerprint, request };
    return request;
  }, [connected, reconnect, storePlatform, storeProducts, storeProductFingerprint]);

  const processPurchase = useCallback(async (purchase: Purchase) => {
    const currentActive = activePurchaseRef.current;
    const active = currentActive?.productId === purchase.productId
      ? currentActive
      : null;
    const target = storeProducts.get(purchase.productId) ?? active?.target;
    if (!target && purchase.productId !== APPLE_LIFETIME_ALL_DECKS_PRODUCT_ID
        && purchase.productId !== GOOGLE_PROMO_ALL_DECKS_PRODUCT_ID) return;
    if (!apiBaseUrl || !identity || !storePlatform) {
      logCommerceDiagnostic('purchase-processing-missing-prerequisite', {
        apiConfigured: Boolean(apiBaseUrl),
        identityReady: Boolean(identity),
        operationId: active?.operationId ?? null,
        platform: Platform.OS,
        productId: purchase.productId,
      }, 'warn');
      if (target) {
        setTargetState(target, {
          status: 'retry',
          message: 'We couldn’t finish your purchase. Tap Try Again to continue.',
        });
      }
      if (activePurchaseRef.current?.operationId === active?.operationId) {
        clearActivePurchase(active?.operationId);
      }
      return;
    }
    const transactionKey = purchase.transactionId ?? purchase.id;
    if (processedTransactions.current.has(transactionKey)) {
      logCommerceDiagnostic('purchase-processing-duplicate', {
        operationId: active?.operationId ?? null,
        productId: purchase.productId,
      });
      return;
    }
    if (purchase.purchaseState === 'pending') {
      if (target) setTargetState(target, { status: 'pending' });
      logCommerceDiagnostic('purchase-pending', {
        operationId: active?.operationId ?? null,
        productId: purchase.productId,
      });
      if (activePurchaseRef.current?.operationId === active?.operationId) {
        clearActivePurchase(active?.operationId);
      }
      return;
    }
    if (purchase.purchaseState !== 'purchased' || !purchase.purchaseToken) {
      logCommerceDiagnostic('purchase-invalid-callback', {
        operationId: active?.operationId ?? null,
        productId: purchase.productId,
        purchaseState: purchase.purchaseState,
        tokenPresent: Boolean(purchase.purchaseToken),
      }, 'warn');
      if (target) {
        setTargetState(target, {
          status: 'retry',
          message: 'We couldn’t finish your purchase. Tap Try Again to continue.',
        });
      }
      if (activePurchaseRef.current?.operationId === active?.operationId) {
        clearActivePurchase(active?.operationId);
      }
      return;
    }
    processedTransactions.current.add(transactionKey);
    if (target) setTargetState(target, { status: 'verifying' });
    logCommerceDiagnostic('verification-started', {
      elapsedMs: active ? Date.now() - active.startedAt : null,
      operationId: active?.operationId ?? null,
      productId: purchase.productId,
    });
    try {
      const entitlements = storePlatform === 'apple'
        ? await verifyApplePurchase(
            apiBaseUrl,
            identity,
            purchase.purchaseToken,
            'purchase',
          )
        : await verifyGooglePurchase(
            apiBaseUrl,
            identity,
            {
              productId: purchase.productId,
              purchaseToken: purchase.purchaseToken,
              packageName: ('packageNameAndroid' in purchase
                ? purchase.packageNameAndroid
                : null) ?? Constants.expoConfig?.android?.package ?? '',
            },
            'purchase',
          );
      logCommerceDiagnostic('verification-completed', {
        elapsedMs: active ? Date.now() - active.startedAt : null,
        operationId: active?.operationId ?? null,
        productCount: entitlements.products.length,
        productId: purchase.productId,
      });
      await persistEntitlements(entitlements);
      await finishTransaction({ purchase, isConsumable: false });
      logCommerceDiagnostic('store-transaction-finished', {
        elapsedMs: active ? Date.now() - active.startedAt : null,
        operationId: active?.operationId ?? null,
        productId: purchase.productId,
      });
      if (target) setTargetState(target, { status: 'preparing' });
      const requiredDeckIds = target?.kind === 'deck' ? [target.id]
        : target ? catalog.getBundleById(target.id)?.deckIds : undefined;
      await prepareEntitledDecks(entitlements, identity, requiredDeckIds);
      if (target) failedPurchases.current.delete(`${target.kind}:${target.id}`);
      if (target) setTargetState(target);
      setServiceState('ready');
      if (activePurchaseRef.current?.operationId === active?.operationId) {
        clearActivePurchase(active?.operationId);
      }
      logCommerceDiagnostic('purchase-completed', {
        elapsedMs: active ? Date.now() - active.startedAt : null,
        operationId: active?.operationId ?? null,
        productId: purchase.productId,
      });
    } catch (error) {
      processedTransactions.current.delete(transactionKey);
      if (activePurchaseRef.current?.operationId === active?.operationId) {
        clearActivePurchase(active?.operationId);
      }
      logCommerceDiagnostic('purchase-processing-failed', {
        elapsedMs: active ? Date.now() - active.startedAt : null,
        error: describeCommerceError(error),
        operationId: active?.operationId ?? null,
        productId: purchase.productId,
      }, 'warn');
      console.error('[StoreCommerce] Purchase verification or preparation failed', {
        error,
        productId: purchase.productId,
        transactionId: purchase.transactionId,
      });
      if (target) {
        failedPurchases.current.set(`${target.kind}:${target.id}`, purchase);
        setTargetState(target, {
          status: 'retry',
          message: purchaseFailureMessage(error),
        });
      }
    }
  }, [apiBaseUrl, catalog, clearActivePurchase, finishTransaction, identity, persistEntitlements, prepareEntitledDecks, setTargetState, storePlatform, storeProducts]);
  useEffect(() => {
    processPurchaseRef.current = processPurchase;
  }, [processPurchase]);

  const refreshLifetimeAccess = useCallback(async () => {
    if (!storePlatform || !apiBaseUrl || !identity || !connected
        || lifetimeRefreshInFlight.current || restoreInFlight.current) return;
    lifetimeRefreshInFlight.current = true;
    try {
      await connectionRefreshRef.current;
      const purchases = storePlatform === 'apple'
        ? await getAvailablePurchases({
            alsoPublishToEventListenerIOS: false,
            onlyIncludeActiveItemsIOS: true,
          })
        : await getAvailablePurchases();
      if (storePlatform === 'google') {
        await reconcileGooglePurchases({
          purchases,
          knownProductIds: new Set([...storeProducts.keys(), GOOGLE_PROMO_ALL_DECKS_PRODUCT_ID]),
          verify: (purchase) => verifyGooglePurchase(apiBaseUrl, identity, {
            productId: purchase.productId,
            purchaseToken: purchase.purchaseToken ?? '',
            packageName: ('packageNameAndroid' in purchase
              ? purchase.packageNameAndroid : null) ?? Constants.expoConfig?.android?.package ?? '',
          }, 'restore'),
          finish: (purchase) => finishTransaction({ purchase, isConsumable: false }),
          fetchEntitlements: () => fetchEntitlements(apiBaseUrl, identity),
          reconcileSnapshot: (tokens) => reconcileGoogleSnapshot(apiBaseUrl, identity, tokens),
          persistEntitlements,
          prepareEntitledDecks: (entitlements) => prepareEntitledDecks(entitlements, identity),
        });
        return;
      }
      const offer = purchases.find((purchase) =>
        purchase.productId === (storePlatform === 'apple'
          ? APPLE_LIFETIME_ALL_DECKS_PRODUCT_ID : GOOGLE_PROMO_ALL_DECKS_PRODUCT_ID)
        && purchase.purchaseState === 'purchased'
        && Boolean(purchase.purchaseToken));
      if (!offer?.purchaseToken) return;
      const entitlements = storePlatform === 'apple'
        ? await verifyApplePurchase(apiBaseUrl, identity, offer.purchaseToken, 'restore')
        : await verifyGooglePurchase(apiBaseUrl, identity, {
            productId: offer.productId,
            purchaseToken: offer.purchaseToken,
            packageName: ('packageNameAndroid' in offer
              ? offer.packageNameAndroid : null) ?? Constants.expoConfig?.android?.package ?? '',
          }, 'restore');
      await persistEntitlements(entitlements);
      await prepareEntitledDecks(entitlements, identity);
      processedTransactions.current.add(offer.transactionId ?? offer.id);
    } catch (error) {
      logCommerceDiagnostic('lifetime-access-refresh-failed', {
        error: describeCommerceError(error),
      }, 'warn');
    } finally {
      lifetimeRefreshInFlight.current = false;
    }
  }, [apiBaseUrl, connected, finishTransaction, identity, persistEntitlements, prepareEntitledDecks, storePlatform, storeProducts]);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void refreshLifetimeAccess();
    });
    return () => { cancelled = true; };
  }, [refreshLifetimeAccess]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const database = await openCatalogDatabase();
      const [localProducts, localDecks] = await Promise.all([
        database.getAllAsync<OwnedProduct>(
          'SELECT product_id AS productId, target_type AS kind, target_id AS targetId FROM commerce_entitlements',
        ),
        database.getAllAsync<{ deckId: string }>(
          'SELECT deck_id AS deckId FROM commerce_deck_entitlements',
        ),
      ]);
      if (!cancelled) {
        setOwnedProducts(localProducts);
        setOwnedDeckIds(new Set(localDecks.map(({ deckId }) => deckId)));
      }
      if (!cancelled) await refreshCommerceConnection();
    })().catch(() => {
      if (!cancelled) setServiceState('error');
    });
    return () => { cancelled = true; };
  }, [refreshCommerceConnection]);

  useEffect(() => {
    if (!apiBaseUrl || !storePlatform) return;
    let wasOnline: boolean | null = null;
    return NetInfo.addEventListener((network) => {
      // Reachability probes and server failures are not proof the device is offline.
      setNetworkOffline(network.isConnected === false);
      const online = network.isConnected === true;
      if (online && wasOnline !== true) {
        void refreshCommerceConnection();
        void refreshStoreProducts();
      }
      wasOnline = online;
    });
  }, [apiBaseUrl, refreshCommerceConnection, refreshStoreProducts, storePlatform]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void refreshCommerceConnection();
        void refreshStoreProducts();
        void refreshLifetimeAccess();
      }
    });
    return () => subscription.remove();
  }, [refreshLifetimeAccess, refreshCommerceConnection, refreshStoreProducts]);

  useEffect(() => {
    if (!connected || !storePlatform || storeProducts.size === 0) return;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void refreshStoreProducts();
    });
    return () => { cancelled = true; };
  }, [connected, refreshStoreProducts, storePlatform, storeProducts]);

  useEffect(() => {
    if (connected || !storePlatform || storeProducts.size === 0) return;
    const timeout = setTimeout(() => {
      setStoreSnapshot((current) => current.fingerprint !== storeProductFingerprint
        || current.status === 'waiting'
        ? { fingerprint: storeProductFingerprint, status: 'error', products: [] }
        : current);
    }, STORE_CONNECTION_TIMEOUT_MS);
    return () => clearTimeout(timeout);
  }, [connected, storePlatform, storeProducts, storeProductFingerprint]);

  const targetProductId = useCallback((target: CommerceTarget) => {
    if (!storePlatform) return undefined;
    if (target.kind === 'deck') {
      const record = catalog.getDeckById(target.id);
      const mapping = record?.storeProducts?.[storePlatform];
      return mapping?.status === 'available' ? mapping.productId : undefined;
    }
    const bundle = catalog.getBundleById(target.id);
    return bundle
      ? selectBundleProduct(bundle, ownedDeckIds, storePlatform).productId ?? undefined
      : undefined;
  }, [catalog, ownedDeckIds, storePlatform]);

  const getProductState = useCallback((target: CommerceTarget): CommerceProductState => {
    if (target.access === 'free') return { status: 'owned', source: 'included' };
    const activeOperation = operationStates.get(`${target.kind}:${target.id}`);
    if (activeOperation) return activeOperation;
    if (ownsAllAccess) {
      const statuses = target.kind === 'bundle'
        ? catalog.getBundleById(target.id)?.decks.map((deck) => deck.installationStatus) ?? []
        : [target.installationStatus];
      return entitledCommerceState('all_access', statuses);
    }
    if (target.kind === 'bundle') {
      const bundle = catalog.getBundleById(target.id);
      if (
        bundle
        && bundle.deckIds.length > 0
        && bundle.deckIds.every((deckId) => ownedDeckIds.has(deckId))
      ) {
        return entitledCommerceState(
          'purchase',
          bundle.decks.map((deck) => deck.installationStatus),
        );
      }
    } else if (ownedDeckIds.has(target.id)) {
      const direct = ownedProducts.some(
        (product) => product.kind === 'deck' && product.targetId === target.id,
      );
      return entitledCommerceState(direct ? 'purchase' : 'bundle', [target.installationStatus]);
    }
    const productId = targetProductId(target);
    const availableState = unownedCommerceState({
      configured: Boolean(productId && storePlatform && apiBaseUrl),
      networkOffline,
      serviceState,
      storeState: !connected && storeProductRequestState === 'complete' ? 'error' : storeProductRequestState,
      localizedPrice: productId ? prices.get(productId) : undefined,
    });
    if (availableState.status !== 'available') return availableState;
    return {
      ...availableState,
      blocked: Boolean(activePurchase),
      errorMessage: purchaseErrors.get(`${target.kind}:${target.id}`),
    };
  }, [activePurchase, apiBaseUrl, catalog, connected, operationStates, ownedDeckIds, ownedProducts, ownsAllAccess, prices, purchaseErrors, networkOffline, serviceState, storePlatform, storeProductRequestState, targetProductId]);

  const getBundleOffer = useCallback((bundleId: string) => {
    const bundle = catalog.getBundleById(bundleId);
    return bundle ? bundleOffer(bundle, ownedDeckIds, storePlatform, storePrices) : null;
  }, [catalog, ownedDeckIds, storePlatform, storePrices]);

  const purchase = useCallback(async (target: CommerceTarget) => {
    if (getProductState(target).status !== 'available') return;
    const productId = targetProductId(target);
    if (!productId || !identity || !storePlatform) {
      logCommerceDiagnostic('store.request-skipped', {
        identityReady: Boolean(identity),
        platform: Platform.OS,
        productId: productId ?? null,
        targetId: target.id,
        targetKind: target.kind,
      }, 'warn');
      return;
    }
    if (activePurchaseRef.current) {
      logCommerceDiagnostic('store.request-ignored-while-active', {
        activeOperationId: activePurchaseRef.current.operationId,
        activeProductId: activePurchaseRef.current.productId,
        productId,
      }, 'warn');
      return;
    }
    const operation: ActivePurchase = {
      operationId: createCommerceOperationId(),
      productId,
      startedAt: Date.now(),
      target: { kind: target.kind, id: target.id },
    };
    activePurchaseRef.current = operation;
    setActivePurchase(operation);
    setPurchaseError(target);
    logCommerceDiagnostic('store.request-started', {
      connected,
      operationId: operation.operationId,
      productId,
      targetId: target.id,
      targetKind: target.kind,
    });
    setTargetState(target, { status: 'purchasing', localizedPrice: prices.get(productId) ?? '' });
    setTimeout(() => {
      if (activePurchaseRef.current?.operationId !== operation.operationId) return;
      setTargetState(target, {
        status: 'purchasing',
        localizedPrice: prices.get(productId) ?? '',
        waitingForStore: true,
      });
      logCommerceDiagnostic('store.prompt-delayed', {
        elapsedMs: Date.now() - operation.startedAt,
        operationId: operation.operationId,
        productId,
      }, 'warn');
    }, STORE_PROMPT_DELAY_NOTICE_MS);
    try {
      await requestPurchase({
        request: storePlatform === 'apple'
          ? { apple: { sku: productId, appAccountToken: identity.appAccountToken } }
          : { google: { skus: [productId], obfuscatedAccountId: identity.appAccountToken } },
        type: 'in-app',
      });
      logCommerceDiagnostic('store.request-returned', {
        elapsedMs: Date.now() - operation.startedAt,
        operationId: operation.operationId,
        productId,
      });
    } catch (error) {
      logCommerceDiagnostic('store.request-rejected', {
        elapsedMs: Date.now() - operation.startedAt,
        error: describeCommerceError(error),
        operationId: operation.operationId,
        productId,
      }, 'warn');
      if (activePurchaseRef.current?.operationId === operation.operationId) {
        clearActivePurchase(operation.operationId);
        setTargetState(target);
        setPurchaseError(target, error);
      }
    }
  }, [clearActivePurchase, connected, getProductState, identity, prices, requestPurchase, setPurchaseError, setTargetState, storePlatform, targetProductId]);

  const restorePurchases = useCallback(async () => {
    if (restoreInFlight.current) return;
    if (!identity || !apiBaseUrl || !storePlatform || !connected) {
      setRestoreState({
        status: 'error',
        message: 'Connect to the store and try restoring again.',
      });
      return;
    }

    restoreInFlight.current = true;
    const ownedBeforeRestore = new Set(ownedProducts.map((product) => product.productId));
    const startedAt = Date.now();
    let restoreStage: 'store' | 'service' = 'store';
    logCommerceDiagnostic('restore.started', {
      ownedProductCount: ownedBeforeRestore.size,
    });
    setRestoreState({ status: 'restoring' });
    try {
      if (ownedBeforeRestore.size > 0) {
        logCommerceDiagnostic('restore.known-entitlements-repair-started', {
          productCount: ownedBeforeRestore.size,
        });
      }
      const purchases = storePlatform === 'apple'
        ? await collectApplePurchasesForRestore({
            synchronizeStoreKit: async () => {
              await restoreStorePurchases({ alsoPublishToEventListenerIOS: false });
              logCommerceDiagnostic('restore.store-sync-completed', {
                elapsedMs: Date.now() - startedAt,
              });
            },
            getPurchases: () => getAvailablePurchases({
              alsoPublishToEventListenerIOS: false,
              onlyIncludeActiveItemsIOS: true,
            }),
          })
        : await getAvailablePurchases();
      logCommerceDiagnostic('restore.purchase-snapshot-received', {
        elapsedMs: Date.now() - startedAt,
        purchaseCount: purchases.length,
      });
      restoreStage = 'service';
      const result = storePlatform === 'apple'
        ? await reconcileApplePurchases({
            purchases,
            knownProductIds: new Set([...storeProducts.keys(), APPLE_LIFETIME_ALL_DECKS_PRODUCT_ID]),
            verify: (signedTransaction) =>
              verifyApplePurchase(apiBaseUrl, identity, signedTransaction, 'restore'),
            finish: (purchase) => finishTransaction({ purchase, isConsumable: false }),
            fetchEntitlements: () => fetchEntitlements(apiBaseUrl, identity),
            persistEntitlements,
            prepareEntitledDecks: (entitlements) =>
              prepareEntitledDecks(entitlements, identity),
          })
        : await reconcileGooglePurchases({
            purchases,
            knownProductIds: new Set([...storeProducts.keys(), GOOGLE_PROMO_ALL_DECKS_PRODUCT_ID]),
            verify: (purchase) => verifyGooglePurchase(apiBaseUrl, identity, {
              productId: purchase.productId,
              purchaseToken: purchase.purchaseToken ?? '',
              packageName: ('packageNameAndroid' in purchase
                ? purchase.packageNameAndroid
                : null) ?? Constants.expoConfig?.android?.package ?? '',
            }, 'restore'),
            finish: (purchase) => finishTransaction({ purchase, isConsumable: false }),
            fetchEntitlements: () => fetchEntitlements(apiBaseUrl, identity),
            reconcileSnapshot: (purchaseTokens) => reconcileGoogleSnapshot(apiBaseUrl, identity, purchaseTokens),
            persistEntitlements,
            prepareEntitledDecks: (entitlements) => prepareEntitledDecks(entitlements, identity),
          });
      for (const purchase of purchases) {
        if (
          purchase.purchaseState === 'purchased'
          && purchase.purchaseToken
          && (storeProducts.has(purchase.productId)
            || (storePlatform === 'apple'
              && purchase.productId === APPLE_LIFETIME_ALL_DECKS_PRODUCT_ID)
            || (storePlatform === 'google'
              && purchase.productId === GOOGLE_PROMO_ALL_DECKS_PRODUCT_ID))
        ) {
          processedTransactions.current.add(purchase.transactionId ?? purchase.id);
        }
      }
      const newlyRestoredProductCount = result.entitlements.products.filter(
        (product) => !ownedBeforeRestore.has(product.productId),
      ).length + (result.entitlements.allAccess && !ownsAllAccess ? 1 : 0);
      setServiceState('ready');
      setRestoreState({
        status: 'success',
        newlyRestoredProductCount,
        restoredProductCount: result.entitlements.products.length + (result.entitlements.allAccess ? 1 : 0),
      });
      logCommerceDiagnostic('restore.completed', {
        elapsedMs: Date.now() - startedAt,
        finishFailureCount: result.finishFailureCount,
        repairedKnownEntitlements: ownedBeforeRestore.size > 0,
        newlyRestoredProductCount,
        restoredProductCount: result.entitlements.products.length,
        verifiedTransactionCount: result.verifiedTransactionCount,
      });
    } catch (error) {
      logCommerceDiagnostic('restore.failed', {
        elapsedMs: Date.now() - startedAt,
        error: describeCommerceError(error),
      }, 'warn');
      setRestoreState({
        status: 'error',
        message: error instanceof GoogleRestorePreparationError
          ? 'Your purchases were restored, but some decks could not download. Tap Restore Purchases to try again.'
          : restoreStage === 'store'
            ? 'Could not check purchases with the store. Tap Restore Purchases to try again.'
            : 'Could not verify purchases with the service. Tap Restore Purchases to try again.',
      });
    } finally {
      restoreInFlight.current = false;
    }
  }, [
    apiBaseUrl,
    connected,
    finishTransaction,
    identity,
    ownedProducts,
    ownsAllAccess,
    persistEntitlements,
    prepareEntitledDecks,
    restoreStorePurchases,
    storePlatform,
    storeProducts,
  ]);

  const retryPreparation = useCallback(async (target: CommerceTarget) => {
    if (!identity || !apiBaseUrl) return;
    const failedPurchase = failedPurchases.current.get(`${target.kind}:${target.id}`);
    if (failedPurchase) {
      await processPurchase(failedPurchase);
      return;
    }
    setTargetState(target, { status: 'preparing' });
    try {
      const entitlements = await fetchEntitlements(apiBaseUrl, identity);
      await persistEntitlements(entitlements);
      const requiredDeckIds = target.kind === 'deck' ? [target.id]
        : catalog.getBundleById(target.id)?.deckIds;
      await prepareEntitledDecks(entitlements, identity, requiredDeckIds);
      setTargetState(target);
      setServiceState('ready');
    } catch (error) {
      setTargetState(target, {
        status: 'retry',
        message: purchaseFailureMessage(error),
      });
    }
  }, [apiBaseUrl, catalog, identity, persistEntitlements, prepareEntitledDecks, processPurchase, setTargetState]);

  const testingEnabled =
    process.env.EXPO_PUBLIC_COMMERCE_TESTING === 'enabled'
    && Platform.OS === 'ios'
    && Boolean(apiBaseUrl);

  const clearLocalOwnership = useCallback(async () => {
    const database = await openCatalogDatabase();
    await resetLocalPaidOwnership(database);
    processedTransactions.current.clear();
    setOwnedProducts([]);
    setOwnedDeckIds(new Set());
    setOperationStates(new Map());
    setRestoreState({ status: 'idle' });
    await refreshCatalog();
  }, [refreshCatalog]);

  const simulateNewDevice = useCallback(async () => {
    if (!testingEnabled || !apiBaseUrl) return;
    setTestingState({ status: 'working', operation: 'new-device' });
    try {
      await clearLocalOwnership();
      const newIdentity = await resetInstallationIdentity();
      await registerInstallation(apiBaseUrl, newIdentity, 'apple');
      setIdentity(newIdentity);
      setServiceState('ready');
      setTestingState({
        status: 'success',
        message: 'A new test installation is ready. Tap Restore Purchases to recover this Apple Account’s decks.',
      });
    } catch {
      setTestingState({
        status: 'error',
        message: 'The new-device simulation could not finish. Check the staging connection and try again.',
      });
    }
  }, [apiBaseUrl, clearLocalOwnership, testingEnabled]);

  const resetSandboxOwnership = useCallback(async () => {
    if (!testingEnabled || !apiBaseUrl) return;
    if (!identity) {
      setTestingState({
        status: 'error',
        message: 'The staging installation is still connecting. Wait a moment and try again.',
      });
      return;
    }
    setTestingState({ status: 'working', operation: 'reset-ownership' });
    try {
      const result = await resetSandboxPurchases(apiBaseUrl, identity);
      await clearLocalOwnership();
      setServiceState('ready');
      setTestingState({
        status: 'success',
        message: `${result.revokedEntitlementCount} sandbox entitlement${result.revokedEntitlementCount === 1 ? '' : 's'} reset. Clear the Sandbox Apple Account purchase history before buying again.`,
      });
    } catch {
      setTestingState({
        status: 'error',
        message: 'Sandbox ownership could not be reset. Confirm the staging API is deployed and try again.',
      });
    }
  }, [apiBaseUrl, clearLocalOwnership, identity, testingEnabled]);

  const adapter = useMemo<CommerceAdapter>(() => ({
    getProductState,
    getBundleOffer,
    getOwnedDeckIds: () => ownedDeckIds,
    purchase,
    refreshCommerceConnection: async () => { await refreshCommerceConnection(); },
    refreshStoreProducts,
    restorePurchases: storePlatform && apiBaseUrl ? restorePurchases : undefined,
    restoreState,
    retryPreparation,
    testing: testingEnabled ? {
      simulateNewDevice,
      resetSandboxOwnership,
      state: testingState,
    } : undefined,
  }), [
    apiBaseUrl,
    getProductState,
    getBundleOffer,
    ownedDeckIds,
    purchase,
    refreshCommerceConnection,
    refreshStoreProducts,
    resetSandboxOwnership,
    restorePurchases,
    storePlatform,
    restoreState,
    retryPreparation,
    simulateNewDevice,
    testingEnabled,
    testingState,
  ]);

  return <CommerceProvider adapter={adapter}>{children}</CommerceProvider>;
}

function createCommerceOperationId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function isPurchaseCancellation(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error
    && error.code === ErrorCode.UserCancelled;
}

function purchaseFailureMessage(error: unknown) {
  if (error instanceof CommerceApiError) {
    if (error.code === 'network_error' || error.code === 'request_timeout') {
      return 'The download could not finish. Please try again.';
    }
  }
  return 'Your purchase went through, but we couldn’t finish the download. Tap Try Again to finish.';
}
