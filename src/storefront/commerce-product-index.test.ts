import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  commerceProductFingerprint,
  commerceProductIndexFromFingerprint,
} from './commerce-product-index';

describe('commerce product index', () => {
  it('stays stable when catalog installation state changes', () => {
    const before = fixtureCatalog('not_owned');
    const after = fixtureCatalog('installed');

    assert.equal(
      commerceProductFingerprint(before),
      commerceProductFingerprint(after),
    );
  });

  it('changes when the published StoreKit mapping changes', () => {
    const before = fixtureCatalog('not_owned');
    const after = fixtureCatalog('not_owned');
    after.decks[0].storeProducts!.apple!.productId = 'deck-product-2';

    assert.notEqual(
      commerceProductFingerprint(before),
      commerceProductFingerprint(after),
    );
  });

  it('reconstructs deck and bundle targets', () => {
    const fingerprint = commerceProductFingerprint(fixtureCatalog('not_owned'));
    const index = commerceProductIndexFromFingerprint(fingerprint);

    assert.deepEqual(index.get('deck-product'), { kind: 'deck', id: 'deck-a' });
    assert.deepEqual(index.get('bundle-product'), { kind: 'bundle', id: 'bundle-a' });
  });

  it('only indexes available Google products and tiers', () => {
    const catalog: Parameters<typeof commerceProductFingerprint>[0] = {
      decks: [
        { id: 'available', storeProducts: { google: { productId: 'deck-live', status: 'available' } } },
        { id: 'draft', storeProducts: { google: { productId: 'deck-draft', status: 'draft' } } },
      ],
      bundles: [
        { id: 'bundle', storeProducts: { google: {
          productId: 'bundle-live', status: 'available',
          ownedDeckCountProducts: {
            '1': { productId: 'tier-live', status: 'available' },
            '2': { productId: 'tier-draft', status: 'draft' },
          },
        } } },
        { id: 'draft-bundle', storeProducts: { google: {
          productId: 'bundle-draft', status: 'draft',
          ownedDeckCountProducts: { '1': { productId: 'draft-parent-tier', status: 'available' } },
        } } },
      ],
    };
    assert.deepEqual([...commerceProductIndexFromFingerprint(commerceProductFingerprint(catalog, 'google')).keys()],
      ['deck-live', 'bundle-live', 'tier-live']);
  });
});

function fixtureCatalog(installationStatus: 'not_owned' | 'installed') {
  const deck = {
    id: 'deck-a',
    installationStatus,
    storeProducts: { apple: { productId: 'deck-product', status: 'available' } },
  };
  return {
    decks: [deck],
    bundles: [
      {
        id: 'bundle-a',
        decks: [deck],
        storeProducts: { apple: { productId: 'bundle-product', status: 'available' } },
      },
    ],
  };
}
