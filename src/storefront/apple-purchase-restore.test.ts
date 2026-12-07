import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Purchase } from 'expo-iap';

import type { CommerceEntitlements } from './commerce-api';
import {
  collectApplePurchasesForRestore,
  reconcileApplePurchases,
} from './apple-purchase-restore';
import { APPLE_LIFETIME_ALL_DECKS_PRODUCT_ID } from './lifetime-access';

const entitlements: CommerceEntitlements = {
  installationId: 'installation-1',
  products: [
    {
      productId: 'com.cadelawless.whatzit.deck.worship_icons',
      kind: 'deck',
      targetId: 'worship-icons',
    },
  ],
  deckIds: ['worship-icons'],
  verifiedAt: '2026-08-20T12:00:00Z',
};

function purchase(overrides: Partial<Purchase> = {}): Purchase {
  return {
    id: 'transaction-1',
    productId: 'com.cadelawless.whatzit.deck.worship_icons',
    purchaseState: 'purchased',
    purchaseToken: 'signed-transaction-1',
    transactionId: 'transaction-1',
    ...overrides,
  } as Purchase;
}

describe('Apple purchase restoration', () => {
  it('restores a hidden lifetime offer product from StoreKit', async () => {
    const allAccess = { ...entitlements, allAccess: true, deckIds: ['worship-icons', 'future-deck'] };
    const verified: string[] = [];
    const result = await reconcileApplePurchases({
      purchases: [purchase({ productId: APPLE_LIFETIME_ALL_DECKS_PRODUCT_ID })],
      knownProductIds: new Set([APPLE_LIFETIME_ALL_DECKS_PRODUCT_ID]),
      verify: async (signedTransaction) => {
        verified.push(signedTransaction);
        return allAccess;
      },
      finish: async () => {},
      fetchEntitlements: async () => allAccess,
      persistEntitlements: async () => {},
      prepareEntitledDecks: async () => {},
    });
    assert.deepEqual(verified, ['signed-transaction-1']);
    assert.equal(result.entitlements.allAccess, true);
    assert.deepEqual(result.entitlements.deckIds, ['worship-icons', 'future-deck']);
  });

  it('always synchronizes StoreKit before taking the restore snapshot', async () => {
    const calls: string[] = [];
    const purchases = [purchase()];

    const result = await collectApplePurchasesForRestore({
      synchronizeStoreKit: async () => {
        calls.push('synchronize-storekit');
      },
      getPurchases: async () => {
        calls.push('get-purchases');
        return purchases;
      },
    });

    assert.equal(result, purchases);
    assert.deepEqual(calls, ['synchronize-storekit', 'get-purchases']);
  });

  it('uses owned purchases when StoreKit reports that synchronization did not complete', async () => {
    const calls: string[] = [];
    const purchases = [purchase()];

    const result = await collectApplePurchasesForRestore({
      synchronizeStoreKit: async () => {
        calls.push('synchronize-storekit');
        throw new Error('App Store purchase sync did not complete');
      },
      getPurchases: async () => {
        calls.push('get-purchases');
        return purchases;
      },
    });

    assert.equal(result, purchases);
    assert.deepEqual(calls, ['synchronize-storekit', 'get-purchases']);
  });

  it('treats an empty purchase snapshot as no purchases after a synchronization rejection', async () => {
    const result = await collectApplePurchasesForRestore({
      synchronizeStoreKit: async () => {
        throw new Error('App Store purchase sync did not complete');
      },
      getPurchases: async () => [],
    });

    assert.deepEqual(result, []);
  });

  it('still rejects when the authoritative purchase snapshot cannot be queried', async () => {
    const queryError = new Error('Current entitlements could not be queried');

    await assert.rejects(collectApplePurchasesForRestore({
      synchronizeStoreKit: async () => {},
      getPurchases: async () => {
        throw queryError;
      },
    }), queryError);
  });

  it('verifies each known transaction once before repairing local content', async () => {
    const calls: string[] = [];
    const result = await reconcileApplePurchases({
      purchases: [
        purchase(),
        purchase(),
        purchase({
          id: 'unknown-transaction',
          productId: 'com.example.unknown',
          transactionId: 'unknown-transaction',
        }),
      ],
      knownProductIds: new Set([
        'com.cadelawless.whatzit.deck.worship_icons',
      ]),
      verify: async (signedTransaction) => {
        calls.push(`verify:${signedTransaction}`);
        return entitlements;
      },
      finish: async (candidate) => {
        calls.push(`finish:${candidate.transactionId}`);
      },
      fetchEntitlements: async () => {
        calls.push('fetch-entitlements');
        return entitlements;
      },
      persistEntitlements: async () => {
        calls.push('persist-entitlements');
      },
      prepareEntitledDecks: async () => {
        calls.push('prepare-decks');
      },
    });

    assert.equal(result.verifiedTransactionCount, 1);
    assert.equal(result.finishFailureCount, 0);
    assert.equal(result.entitlements, entitlements);
    assert.deepEqual(calls, [
      'verify:signed-transaction-1',
      'finish:transaction-1',
      'fetch-entitlements',
      'persist-entitlements',
      'prepare-decks',
    ]);
  });

  it('still repairs existing server entitlements when StoreKit returns no purchases', async () => {
    const calls: string[] = [];
    const result = await reconcileApplePurchases({
      purchases: [],
      knownProductIds: new Set(),
      verify: async () => {
        throw new Error('No transaction should be verified.');
      },
      finish: async () => {
        throw new Error('No transaction should be finished.');
      },
      fetchEntitlements: async () => entitlements,
      persistEntitlements: async () => {
        calls.push('persist-entitlements');
      },
      prepareEntitledDecks: async () => {
        calls.push('prepare-decks');
      },
    });

    assert.equal(result.verifiedTransactionCount, 0);
    assert.equal(result.finishFailureCount, 0);
    assert.deepEqual(calls, ['persist-entitlements', 'prepare-decks']);
  });

  it('keeps verified restoration successful when StoreKit acknowledgement is already complete', async () => {
    const calls: string[] = [];
    const result = await reconcileApplePurchases({
      purchases: [purchase()],
      knownProductIds: new Set([
        'com.cadelawless.whatzit.deck.worship_icons',
      ]),
      verify: async () => entitlements,
      finish: async () => {
        throw new Error('Transaction already finished.');
      },
      fetchEntitlements: async () => entitlements,
      persistEntitlements: async () => {
        calls.push('persist-entitlements');
      },
      prepareEntitledDecks: async () => {
        calls.push('prepare-decks');
      },
    });

    assert.equal(result.verifiedTransactionCount, 1);
    assert.equal(result.finishFailureCount, 1);
    assert.deepEqual(calls, ['persist-entitlements', 'prepare-decks']);
  });
});
