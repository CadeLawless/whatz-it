import type { Purchase } from 'expo-iap';

import type { CommerceEntitlements } from './commerce-api';

type ReconcileGooglePurchasesOptions = {
  purchases: Purchase[];
  knownProductIds: ReadonlySet<string>;
  verify: (purchase: Purchase) => Promise<CommerceEntitlements>;
  finish: (purchase: Purchase) => Promise<unknown>;
  fetchEntitlements: () => Promise<CommerceEntitlements>;
  reconcileSnapshot?: (purchaseTokens: string[]) => Promise<CommerceEntitlements>;
  persistEntitlements: (entitlements: CommerceEntitlements) => Promise<unknown>;
  prepareEntitledDecks: (entitlements: CommerceEntitlements) => Promise<void>;
};

export class GoogleRestorePreparationError extends Error {
  constructor(public readonly cause: unknown) {
    super('Entitled deck preparation failed');
    this.name = 'GoogleRestorePreparationError';
  }
}

export async function reconcileGooglePurchases({
  purchases,
  knownProductIds,
  verify,
  finish,
  fetchEntitlements,
  reconcileSnapshot,
  persistEntitlements,
  prepareEntitledDecks,
}: ReconcileGooglePurchasesOptions) {
  let verifiedTransactionCount = 0;
  let finishFailureCount = 0;
  const seenTokens = new Set<string>();
  for (const purchase of purchases) {
    const token = purchase.purchaseToken;
    if (
      purchase.purchaseState !== 'purchased'
      || !token
      || seenTokens.has(token)
      || !knownProductIds.has(purchase.productId)
    ) continue;
    seenTokens.add(token);
    await verify(purchase);
    verifiedTransactionCount += 1;
    try {
      await finish(purchase);
    } catch {
      finishFailureCount += 1;
    }
  }
  const snapshotTokens = Array.from(new Set(
    purchases.filter((purchase) => purchase.purchaseToken
      && (purchase.purchaseState === 'purchased' || purchase.purchaseState === 'pending'))
      .map((purchase) => purchase.purchaseToken!),
  ));
  const hasPendingPurchase = purchases.some((purchase) => purchase.purchaseState === 'pending');
  const entitlements = reconcileSnapshot && !hasPendingPurchase
    ? await reconcileSnapshot(snapshotTokens)
    : await fetchEntitlements();
  await persistEntitlements(entitlements);
  try {
    await prepareEntitledDecks(entitlements);
  } catch (error) {
    throw new GoogleRestorePreparationError(error);
  }
  return { entitlements, finishFailureCount, verifiedTransactionCount };
}
