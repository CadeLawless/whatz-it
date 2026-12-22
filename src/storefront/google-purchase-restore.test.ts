import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Purchase } from 'expo-iap';

import { reconcileGooglePurchases } from './google-purchase-restore';
import { GOOGLE_PROMO_ALL_DECKS_PRODUCT_ID } from './google-promo-access';

const entitlements = {
  installationId: 'installation',
  products: [{ productId: 'bundle-owned-1', kind: 'bundle' as const, targetId: 'bundle' }],
  deckIds: ['a', 'b'],
  verifiedAt: '2026-09-14T00:00:00Z',
};

describe('Google purchase restoration', () => {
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
