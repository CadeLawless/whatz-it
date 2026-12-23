import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Purchase } from 'expo-iap';

import { GoogleRestorePreparationError, reconcileGooglePurchases } from './google-purchase-restore';
import { GOOGLE_PROMO_ALL_DECKS_PRODUCT_ID } from './google-promo-access';

const entitlements = {
  installationId: 'installation',
  products: [{ productId: 'bundle-owned-1', kind: 'bundle' as const, targetId: 'bundle' }],
  deckIds: ['a', 'b'],
  verifiedAt: '2026-09-14T00:00:00Z',
};

describe('Google purchase restoration', () => {
  it('reconciles a successful snapshot after verification and persists the reduced ownership', async () => {
    const calls: string[] = [];
    const reduced = { ...entitlements, products: [], deckIds: [], allAccess: false };
    const result = await reconcileGooglePurchases({
      purchases: [{ id: 'revoked', productId: 'bundle-owned-1', purchaseState: 'canceled', purchaseToken: 'revoked-token' } as unknown as Purchase],
      knownProductIds: new Set(['bundle-owned-1']),
      verify: async () => { throw new Error('unexpected verification'); },
      finish: async () => { throw new Error('unexpected finish'); },
      fetchEntitlements: async () => { throw new Error('snapshot must be authoritative'); },
      reconcileSnapshot: async (tokens) => {
        assert.deepEqual(tokens, []);
        calls.push('reconcile');
        return reduced;
      },
      persistEntitlements: async (value) => { assert.deepEqual(value, reduced); calls.push('persist'); },
      prepareEntitledDecks: async () => { calls.push('prepare'); },
    });
    assert.deepEqual(result.entitlements, reduced);
    assert.deepEqual(calls, ['reconcile', 'persist', 'prepare']);
  });

  it('holds the last verified ownership while a Play purchase is pending', async () => {
    const result = await reconcileGooglePurchases({
      purchases: [{ productId: 'bundle-owned-1', purchaseState: 'pending', purchaseToken: 'pending-token' } as Purchase],
      knownProductIds: new Set(['bundle-owned-1']),
      verify: async () => { throw new Error('unexpected verification'); },
      finish: async () => {},
      fetchEntitlements: async () => entitlements,
      reconcileSnapshot: async () => { throw new Error('pending snapshot must not revoke'); },
      persistEntitlements: async () => {},
      prepareEntitledDecks: async () => {},
    });
    assert.deepEqual(result.entitlements, entitlements);
  });

  it('does not replace cached ownership when snapshot reconciliation fails', async () => {
    let persisted = false;
    await assert.rejects(reconcileGooglePurchases({
      purchases: [], knownProductIds: new Set(),
      verify: async () => entitlements,
      finish: async () => {},
      fetchEntitlements: async () => entitlements,
      reconcileSnapshot: async () => { throw new Error('service unavailable'); },
      persistEntitlements: async () => { persisted = true; },
      prepareEntitledDecks: async () => {},
    }), /service unavailable/);
    assert.equal(persisted, false);
  });
  it('verifies a hidden promo once and prepares all entitled decks', async () => {
    const calls: string[] = [];
    const promo = {
      id: 'promo', productId: GOOGLE_PROMO_ALL_DECKS_PRODUCT_ID,
      purchaseState: 'purchased', purchaseToken: 'promo-token',
    } as Purchase;
    const allAccess = { ...entitlements, allAccess: true, deckIds: ['a', 'b', 'future'] };
    const result = await reconcileGooglePurchases({
      purchases: [promo, promo],
      knownProductIds: new Set([GOOGLE_PROMO_ALL_DECKS_PRODUCT_ID]),
      verify: async () => { calls.push('verify'); return allAccess; },
      finish: async () => { calls.push('finish'); },
      fetchEntitlements: async () => { calls.push('fetch'); return allAccess; },
      persistEntitlements: async () => { calls.push('persist'); },
      prepareEntitledDecks: async (value) => {
        assert.deepEqual(value.deckIds, ['a', 'b', 'future']);
        calls.push('prepare');
      },
    });
    assert.equal(result.entitlements.allAccess, true);
    assert.equal(result.verifiedTransactionCount, 1);
    assert.deepEqual(calls, ['verify', 'finish', 'fetch', 'persist', 'prepare']);
  });

  it('verifies known purchased tokens once and then refreshes durable entitlements', async () => {
    const calls: string[] = [];
    const purchase = {
      id: 'purchase', productId: 'bundle-owned-1', purchaseState: 'purchased', purchaseToken: 'token',
    } as Purchase;
    const result = await reconcileGooglePurchases({
      purchases: [purchase, purchase, { ...purchase, productId: 'unknown', purchaseToken: 'other' }],
      knownProductIds: new Set(['bundle-owned-1']),
      verify: async () => { calls.push('verify'); return entitlements; },
      finish: async () => { calls.push('finish'); },
      fetchEntitlements: async () => { calls.push('fetch'); return entitlements; },
      persistEntitlements: async () => { calls.push('persist'); },
      prepareEntitledDecks: async () => { calls.push('prepare'); },
    });
    assert.deepEqual(calls, ['verify', 'finish', 'fetch', 'persist', 'prepare']);
    assert.equal(result.verifiedTransactionCount, 1);
  });

  it('does not verify or finish pending, canceled, or unknown purchases', async () => {
    const calls: string[] = [];
    const result = await reconcileGooglePurchases({
      purchases: [
        { productId: 'bundle-owned-1', purchaseState: 'pending', purchaseToken: 'pending' },
        { productId: 'bundle-owned-1', purchaseState: 'canceled', purchaseToken: 'canceled' },
        { productId: 'unknown', purchaseState: 'purchased', purchaseToken: 'unknown' },
      ] as Purchase[],
      knownProductIds: new Set(['bundle-owned-1']),
      verify: async () => { calls.push('verify'); return entitlements; },
      finish: async () => { calls.push('finish'); },
      fetchEntitlements: async () => { calls.push('fetch'); return { ...entitlements, products: [], deckIds: [] }; },
      persistEntitlements: async () => { calls.push('persist'); },
      prepareEntitledDecks: async () => { calls.push('prepare'); },
    });
    assert.equal(result.verifiedTransactionCount, 0);
    assert.deepEqual(result.entitlements.deckIds, []);
    assert.deepEqual(calls, ['fetch', 'persist', 'prepare']);
  });

  it('finds no promo on a replacement installation with no Google purchases', async () => {
    const result = await reconcileGooglePurchases({
      purchases: [],
      knownProductIds: new Set([GOOGLE_PROMO_ALL_DECKS_PRODUCT_ID]),
      verify: async () => { throw new Error('unexpected verification'); },
      finish: async () => { throw new Error('unexpected finish'); },
      fetchEntitlements: async () => ({ ...entitlements, products: [], deckIds: [] }),
      persistEntitlements: async () => {},
      prepareEntitledDecks: async () => {},
    });
    assert.equal(result.verifiedTransactionCount, 0);
    assert.deepEqual(result.entitlements.deckIds, []);
  });

  it('re-verifies the same promo on a repeated restore and keeps the entitlement result stable', async () => {
    let verifies = 0;
    const promo = {
      productId: GOOGLE_PROMO_ALL_DECKS_PRODUCT_ID,
      purchaseState: 'purchased', purchaseToken: 'promo-token',
    } as Purchase;
    const restore = () => reconcileGooglePurchases({
      purchases: [promo],
      knownProductIds: new Set([GOOGLE_PROMO_ALL_DECKS_PRODUCT_ID]),
      verify: async () => { verifies += 1; return { ...entitlements, allAccess: true }; },
      finish: async () => {},
      fetchEntitlements: async () => ({ ...entitlements, allAccess: true }),
      persistEntitlements: async () => {},
      prepareEntitledDecks: async () => {},
    });
    assert.deepEqual((await restore()).entitlements, (await restore()).entitlements);
    assert.equal(verifies, 2);
  });

  it('keeps verified ownership retryable when one deck fails to download', async () => {
    let persisted = false;
    const promo = {
      productId: GOOGLE_PROMO_ALL_DECKS_PRODUCT_ID,
      purchaseState: 'purchased', purchaseToken: 'promo-token',
    } as Purchase;
    await assert.rejects(reconcileGooglePurchases({
      purchases: [promo],
      knownProductIds: new Set([GOOGLE_PROMO_ALL_DECKS_PRODUCT_ID]),
      verify: async () => ({ ...entitlements, allAccess: true }),
      finish: async () => {},
      fetchEntitlements: async () => ({ ...entitlements, allAccess: true }),
      persistEntitlements: async () => { persisted = true; },
      prepareEntitledDecks: async () => { throw new Error('deck b failed'); },
    }), GoogleRestorePreparationError);
    assert.equal(persisted, true);
  });

  it('does not finish or grant a purchase when verification fails', async () => {
    const calls: string[] = [];
    await assert.rejects(reconcileGooglePurchases({
      purchases: [{ productId: 'bundle-owned-1', purchaseState: 'purchased', purchaseToken: 'token' } as Purchase],
      knownProductIds: new Set(['bundle-owned-1']),
      verify: async () => { calls.push('verify'); throw new Error('verification failed'); },
      finish: async () => { calls.push('finish'); },
      fetchEntitlements: async () => { calls.push('fetch'); return entitlements; },
      persistEntitlements: async () => { calls.push('persist'); },
      prepareEntitledDecks: async () => { calls.push('prepare'); },
    }), /verification failed/);
    assert.deepEqual(calls, ['verify']);
  });
});
