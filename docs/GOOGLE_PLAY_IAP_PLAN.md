# Google Play in-app purchase parity plan

## Goal and acceptance criteria

Give Android players the same visible paid deck and bundle experience as iOS: the shared Explore and detail screens, store-localized prices, owned-deck bundle discount tiers, server-verified purchase, offline deck preparation, and Restore Purchases. Android-only wording names Google Play and the Google Account. A hidden Google Play promo-code product grants all current and future paid decks, mirroring the iOS friends-and-family offer. Apple and Google ownership remain store-specific; no WHATZ IT player account is introduced.

The initial Play catalog uses the ten deck and eight bundle-tier IDs in [BUNDLE_IAP_ROLLOUT.md](./BUNDLE_IAP_ROLLOUT.md), plus the hidden `wz.all_access` product. Audit the active catalog before creating products so newly published paid records are included. Normal Google mappings stay draft until the exact Play products resolve in an internal-test build. Google full and discount price levels should correspond to iOS, while Android displays Google's localized price.

## Current state

- The mobile app already uses `expo-iap` and has shared iOS/Google product lookup, purchase verification, finish, entitlement download, and Google restore code. Release capabilities currently hide the Android storefront and commerce provider.
- The platform API already verifies Google one-time purchases, records deck/bundle entitlement snapshots, restores purchases, and acknowledges them. It does not grant the hidden Google all-decks benefit.
- Deck Manager's catalog model accepts Google product mappings and discount tiers, but its editor exposes only Apple mappings. Publication validates available Apple products against App Store Connect; it has no matching Google Play validation gate.
- Existing Google deck and bundle mappings are draft. The hidden iOS all-decks offer is separate from public catalog mappings.

## Implementation sequence

1. **Platform first:** Add a backward-compatible Google all-decks grant and verification path. Verify package, product ID, completed and unrevoked purchase state, and promo-code origin on Google's server before granting. Preserve idempotency, server acknowledgement, same-Google-Account restore to a replacement installation, and the existing `allAccess` entitlement response. Reject and promptly refund/revoke a paid `wz.all_access` transaction. Reconcile revocations on the next successful purchase check or restore, matching iOS; real-time store notifications are outside this launch.
2. **Deck Manager:** Show and save Google status, permanent product ID, and full/owned-count bundle mappings alongside Apple. Derive initial IDs from stable catalog IDs; keep IDs read-only after save. Require a shorter stable ID before first save if derivation would exceed Play's limit. Keep `wz.all_access` outside the normal editor. Add a fail-closed Google Play publication check for every Google mapping marked available. An available bundle requires its full product and every owned-count tier to be active, non-consumable, and usable in Play Console. Apply the check to test app updates, production publication, CLI publication, and forward rollback, corresponding to the Apple gate. Draft mappings do not make an offer purchasable.
3. **Play Console setup:** Create the documented normal one-time products and hidden `wz.all_access`, configure equivalent prices, regions and metadata, link a service account with the required Play Developer API permissions, and create one-time promo codes for the hidden product. Keep credentials outside source control and web roots. Product IDs are permanent, so compare them with the manager and catalog before creation.
4. **Mobile:** Enable Android storefront and commerce only when the server/catalog rollout is ready. Use shared screens and purchase states, adapt Apple-specific restore and error copy, and include `wz.all_access` in Android purchase reconciliation and restore without showing it in Explore. A Play-installed native build is required for end-to-end testing.
5. **Release:** Deploy compatible platform changes before the dependent app build. Promote Google mappings from draft only after product lookup and purchase/restore tests pass in Google Play internal testing. Then prepare public Android distribution. Keep older supported app/API behavior working throughout.

## Verification

Run repository-specific automated checks for Google product selection, bundle tiers, purchase verification, promo-only all-decks grants, duplicate callbacks, pending/canceled purchases, restore, and Deck Manager publication failures. On a Play-installed internal-test build, test all current paid decks and each bundle ownership tier, localized price consistency between Explore/detail/checkout, canceled and pending checkout, failed verification without access, download and offline play, reinstall and Restore Purchases, a hidden promo redeemed through Play, future paid deck access for that promo, and refund/revocation reconciliation. For bundle membership changes, prior buyers keep their purchase-time deck set while the hidden all-decks grant expands to new paid decks.

## External dependencies and limits

Play Console product creation, prices, promo codes, service-account permissions, and internal-test distribution require access to the project's Google Play account. Google limits one-time-product promo codes, and an active hidden product can potentially be purchased outside the app; the server must not grant a paid transaction and must refund/revoke it. Google recommends prompt acknowledgement after a verified grant. The Play API's current v2 product lookup omits promo origin, so the special grant also needs Google's product purchase lookup that reports promo `purchaseType`.

## References

- [Expo SDK 57 reference](https://docs.expo.dev/versions/v57.0.0/)
- [Google Play one-time purchase lifecycle](https://developer.android.com/google/play/billing/lifecycle/one-time)
- [Google Play product IDs and availability](https://support.google.com/googleplay/android-developer/answer/1153481)
- [Google Play promo codes](https://developer.android.com/google/play/billing/promo)
- [Google Play product purchase fields](https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.products)
- [Google Play one-time product listing API](https://developers.google.com/android-publisher/api-ref/rest/v3/monetization.onetimeproducts/list)
