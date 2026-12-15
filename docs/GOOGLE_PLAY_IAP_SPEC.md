## Problem Statement

Android players cannot browse or buy paid WHATZ IT? decks and bundles because the Android storefront is disabled. The Google purchase API and draft catalog mappings exist, but Deck Manager only exposes and validates Apple products. The iOS friends-and-family all-decks offer also has no Android equivalent. This leaves Android players without the purchase, discount, restore, and special-offer experience available on iOS, and leaves publishers without a safe way to make Google products available.

## Solution

Enable the shared storefront on Android with Google Play one-time, non-consumable purchases for the same paid decks and bundles as iOS. Show Google-localized prices and the same Bundle Ownership Tier based on already owned member decks. Grant a Confirmed Purchase only after server verification, then prepare Ready-to-Play Content for offline play. Restore purchases through the Google Account without a WHATZ IT? account. Add a hidden, promo-only Google product for All-Deck Access, including future paid decks. Extend Deck Manager to edit and validate Google products and every bundle tier before catalog publication. Roll out through Google Play internal testing before public availability.

## User Stories

1. As an Android player, I want to open Explore and see the same paid deck and bundle listings as on iOS, so that I can discover content available to buy.
2. As an Android player, I want deck and bundle detail screens to use the same layout and actions as iOS, so that the experience feels consistent.
3. As an Android player, I want store-related text to name Google Play and my Google Account, so that restore and purchase instructions make sense on my device.
4. As an Android player, I want to see Google's localized price in Explore, details, and checkout, so that the displayed offer matches what I pay.
5. As an Android player, I want paid listings hidden when their Google product is draft, retired, missing, or cannot be fetched, so that I am not offered an unavailable purchase.
6. As an Android player, I want a failed store or purchase-service lookup to prevent an unowned offer from being advertised, so that price text is never mistaken for proof of availability.
7. As an Android player, I want to buy an individual deck through Google Play, so that I can unlock that deck permanently on my Google Account.
8. As an Android player, I want to buy a bundle with no owned members at its full Google price, so that I can get all of its current decks together.
9. As an Android player who owns one or more bundle members, I want the corresponding Bundle Ownership Tier and its Google price, so that I receive the intended discount.
10. As an Android player, I want the ownership tier shown in Explore to be the same product submitted at checkout, so that the price does not change unexpectedly.
11. As an Android player who owns every current bundle member, I want the bundle shown as owned with no buy action, so that I cannot buy redundant content.
12. As an Android player, I want a canceled or Pending Approval purchase to grant no access, so that ownership reflects a completed transaction.
13. As an Android player, I want a failed store verification to grant no access, so that my library reflects only Confirmed Purchases.
14. As an Android player, I want a Confirmed Purchase to download and validate its decks, so that they become Ready-to-Play Content even while offline later.
15. As an Android player, I want an interrupted download to be retryable without losing my Confirmed Purchase, so that a network failure does not cost me content.
16. As an Android player, I want Restore Purchases to recover my Google purchases after reinstalling or moving to a new Android device, so that I can use the content I already own.
17. As an Android player, I want repeated purchase callbacks and restores to preserve one entitlement, so that my ownership is stable.
18. As an Android player who purchased a bundle, I want to keep the exact decks granted at purchase time when the catalog later changes, so that previously purchased content is not removed or silently expanded.
19. As an Android player, I want restored deck ownership to count toward current bundle tiers, so that discounts reflect all my verified decks.
20. As a player who uses both iOS and Android, I want each platform's ownership to remain with its store account, so that the app's restore behavior is predictable without a WHATZ IT? account.
21. As a friends-and-family recipient, I want to redeem a Google Play promo code for hidden All-Deck Access, so that I can play current and future paid decks without buying them individually.
22. As a friends-and-family recipient, I want the hidden offer absent from Explore, so that it is not presented as a normal paid product.
23. As a friends-and-family recipient, I want returning to the app or using Restore Purchases to recognize my redeemed code, so that I can access the granted decks.
24. As a friends-and-family recipient, I want All-Deck Access restored on another Android device using the same Google Account, so that I do not need a WHATZ IT? login.
25. As a player whose purchase was refunded or revoked, I want ownership updated on the next successful reconciliation, so that access reflects the store's verified state.
26. As a Deck Manager editor, I want to see Apple and Google product mappings for each paid deck and bundle, so that I can manage both storefronts from one catalog.
27. As a Deck Manager editor, I want new Google IDs derived from stable catalog IDs and saved IDs kept read-only, so that permanent Play products cannot drift when titles change.
28. As a Deck Manager editor, I want an overlong derived Google ID rejected before first save with a request for a shorter stable ID, so that the product can be created safely in Play Console.
29. As a Deck Manager editor, I want to manage the full Google bundle product and every owned-count tier, so that the Android discount matrix matches iOS.
30. As a Deck Manager editor, I want draft and retired Google mappings to remain unsold, so that catalog preparation does not expose unfinished products.
31. As a catalog publisher, I want publication blocked when an available Google product or required bundle tier is missing, inactive, the wrong type, or unusable in Play Console, so that players never see a broken offer.
32. As a catalog publisher, I want publication blocked if Play validation is unavailable, so that an outage cannot make an unverified product available.
33. As a catalog publisher, I want the Google check applied to test updates, production publication, CLI publication, and forward rollback, so that every route to an active catalog has the same protection.
34. As a release tester, I want to exercise each deck, bundle tier, restore path, and hidden promo on a Play-installed internal-test build, so that public rollout is based on actual Play Billing behavior.

## Implementation Decisions

- Reuse the existing shared storefront screens and commerce provider. Enable Android's currently gated storefront and native commerce after the platform and catalog are ready. Preserve iOS behavior.
- Use Google Play one-time, non-consumable products. The ten current deck IDs and eight bundle-tier IDs already documented for rollout are permanent. Use `wz.all_access` for the hidden special product. Audit the active catalog for additional paid records before creating products.
- Use the same ownership-count selection as iOS: zero owned members selects the full product; an exact available tier selects its product; all members owned disables purchase. The selected store product supplies the localized price shown across the purchase flow.
- Keep Bundle Ownership Tier and Confirmed Purchase distinct. Verification grants a durable entitlement snapshot for the bundle's member decks at transaction time; download status determines whether content is Ready-to-Play.
- Keep Apple and Google ownership store-specific. Use the existing installation identity and Google purchase tokens for idempotent verification and same-account restore; do not introduce player accounts or cross-store entitlement transfer.
- Extend the purchase service with a separate Google All-Deck Access grant. Verify completed purchase state, package and product identity, and promo origin with Google's server before granting. The ordinary Google product lookup does not expose promo origin, so the special path must also use the product purchase lookup that reports promo `purchaseType`. Reject and promptly refund/revoke a paid transaction of the hidden product; acknowledge a verified, granted redemption.
- Preserve the platform-agnostic `allAccess` entitlement response and expand it to current and future paid decks for verified Google promo recipients. Include the hidden product in Android purchase reconciliation and restore, but exclude it from normal catalog mappings and Deck Manager editing.
- Extend Deck Manager's editor and publication boundary for Google mappings. Derive IDs from stable catalog IDs at creation, require a shorter stable ID before save if any required ID would exceed Play limits, and keep saved IDs immutable. An available bundle requires its full product and all owned-count products. Fail closed on Play API errors or unusable products; draft mappings remain editable and unavailable for sale.
- Keep catalog and purchase APIs backward compatible. Deploy additive platform changes and migration before the dependent Android build. Retain older supported app behavior.
- Configure equivalent full and discount price levels in Google Play, but treat Google Play's localized price as authoritative in the app. Store console setup and service-account secrets stay outside the repositories and web roots.
- Release through Google Play internal testing. Promote Google catalog mappings from draft after successful product resolution and purchase/restore checks. Public rollout follows the internal-test gate.

## Testing Decisions

- Test externally observable behavior at the highest existing seams: app purchase and restore flows with controlled store/service responses, and platform verification plus Deck Manager publication with controlled Google API responses. Avoid tests that only repeat helper implementation details.
- Extend the existing mobile storefront, bundle selection, restore, release-capability, and purchase-card test patterns. Cover visible Android parity, Google-specific wording, localized selected price, every ownership tier, unavailable products, pending/canceled/failed purchases, duplicate callbacks, reinstall restore, and hidden promo reconciliation.
- Extend the existing platform commerce and publication integration test patterns. Cover valid promo-only grants, paid hidden-product rejection and refund, idempotency, restore, revocation, bundle snapshots, draft/available/retired mappings, missing or unusable Play products, all required tiers, and validation-service failure across publication entry points.
- Use a Play-installed internal-test build for the final billing contract: each normal product and tier, price consistency, checkout cancellation and pending state, server failure, download/offline play, reinstall restore, promo redemption and future-deck access, and refund/revocation. A local simulator or mock is insufficient for this gate.
- Run checks separately in each affected repository, including mobile typecheck/lint/tests and platform PHP/JavaScript tests, before promoting catalog mappings.

## Out of Scope

- Automatic ownership transfer between Apple and Google.
- A WHATZ IT? player account or account linking.
- A visible all-decks purchase or in-app promo-code entry screen.
- Real-time Apple or Google refund/revocation notifications; reconciliation remains the freshness boundary for this release.
- Replacing the iOS purchase flow, changing existing Apple product IDs, or changing the static landing page.

## Further Notes

- The platform already verifies ordinary Google purchases and acknowledges them, while Android storefront access is currently gated off. Deck Manager accepts Google catalog data but lacks Google editor controls and a Play Console publication gate.
- Current Google catalog mappings are draft. Product IDs in Google Play are permanent. Create the Play products and prices before changing mappings to available.
- The hidden Play product must be active for promo codes. A purchase outside the app may be possible, so the promo-only server rule includes a paid-purchase refund path.
- Deploy the backward-compatible platform change before the mobile release. Test and promote the catalog through the normal staging and internal-test process.
