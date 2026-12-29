# WHATZ IT

WHATZ IT is a React Native party game built with Expo. Players choose a themed deck, hold the phone to their forehead, and guess cards from their friends' clues.

This repository currently contains the Milestone 3 motion-control implementation:

- Expo SDK 57 with React Native and TypeScript
- Expo Router navigation
- A branded deck library
- Deck detail and preview screens
- Three typed local sample decks
- Shared theme tokens
- Timer presets and a custom 30–300 second timer
- Three-second ready countdown
- Shuffled, reducer-driven rounds
- Button controls for correct and pass
- Accurate timestamp-based round timing
- Results, scoring, and replay
- Automated tests for core game behavior
- Landscape ready and gameplay screens
- Neutral-position motion calibration
- Smoothed tilt detection with debounce and return-to-neutral rearming
- Tilt down for correct and tilt up to pass
- Haptic feedback for card outcomes
- Screen-awake behavior during gameplay
- Button controls when motion is unavailable or denied

Motion thresholds are intentionally configurable in `src/game/tilt-detector.ts` and must be tuned on physical iOS and Android devices before Milestone 3 is considered fully validated.

## Requirements

- Node.js 22.13 or newer
- npm
- Expo Go or an Android/iOS simulator

## Run locally

```bash
npm install
npm start
```

Then scan the QR code with Expo Go or choose an available simulator from the Expo terminal interface.

This project uses Expo SDK 57 and includes a custom development client. During the SDK 57 transition, use an EAS development build rather than Expo Go on a physical phone.

## Test on a physical phone

Sign in to an Expo account and configure the remote EAS project once:

```bash
npx eas-cli@latest login
npx eas-cli@latest init
```

Create an installable development build:

```bash
# Android phone
npx eas-cli@latest build --platform android --profile development

# iPhone (requires an active Apple Developer membership)
npx eas-cli@latest build --platform ios --profile development
```

Install the resulting build from its QR code. For later development sessions, start Metro with:

```bash
npm start
```

The application identifiers are `com.cadelawless.whatzit` on both platforms.

### Google Play internal purchase testing

Use the `play-internal` profile for a release build installed through Google
Play's internal-testing track. It keeps the production Android package ID so
Play Billing works, but connects to the staging catalog and purchase API so
license-tester transactions can be verified. The regular `production` profile
connects to the production purchase API, which rejects Google Play test
purchases. The installable `preview` APK is not a Play internal-testing build.

```bash
npx eas-cli@latest build --platform android --profile play-internal
npx eas-cli@latest submit --platform android --profile play-internal --id <build-id>
```

After installing the new Play build, use Restore Purchases to recover any test
purchase that completed in Google Play before content became available. Keep
production builds and production purchase verification on the production API.

Refund and revocation check for issue #47: on a license tester account, buy a
direct deck, a bundle, and redeem the hidden All-Deck Access promo in separate
runs. Confirm each unlocks its decks, then refund and revoke that transaction
in Play Console. While the device is offline, confirm the last verified decks
remain playable. Reconnect and tap Restore Purchases (or restart the app), then
confirm only the refunded grant disappears. For a bundle, check its purchase-time
deck set. For All-Deck Access, check a deck published after the promo was
redeemed. Repeat Restore Purchases and confirm ownership does not change again.
Also repeat with another valid grant for the same deck to confirm it stays open.

## Catalog rollout and rollback

The app uses the local SQLite catalog by default. On first launch it imports the
bundled release baseline, so the starter decks remain available without a
network connection. To test synchronization against staging locally, create an
ignored `.env.local` file containing:

```dotenv
EXPO_PUBLIC_CATALOG_SOURCE=sqlite
EXPO_PUBLIC_CATALOG_MANIFEST_URL=https://api-staging.playwhatzit.com/api/v1/catalog/manifest
```

Restart Metro after changing these values. A successful sync persists verified
free cards, covers, and thumbnails for later offline use; an interrupted or
invalid sync leaves the last activated local revision unchanged.

After the parallel production API is live, a development client can follow
production catalog publications without creating an app-store build. Copy
`.env.production-catalog.example` to the ignored `.env.local`, then restart
Metro. This mode deliberately disables commerce: use the staging environment
for sandbox purchase and restore testing. Production catalog sync still makes
new metadata and free starter-deck content available to the development app.

For unpublished authoring review, copy `.env.dev-preview.example` instead and
add the same 64-character preview key stored in the production API and Deck
Manager configuration. The manager's deliberate **Update Dev Preview** action
creates a private snapshot; ordinary draft autosaves do not affect the app.
Expo development then downloads that snapshot—including paid deck cards for
authoring review—through secret-authenticated routes. Preview mode is gated by
`__DEV__`, uses its own SQLite database, and is absent from release/EAS
profiles, so preview ownership and draft content cannot enter the production
catalog cache or a store build. It also uses the dedicated
`EXPO_PUBLIC_DEV_PREVIEW_MANIFEST_URL`; while preview mode is enabled, the app
will never fall back to the normal staging or production catalog URL.

The preview EAS profile uses that staging endpoint. Production intentionally
has no catalog URL checked into the repository: configure
`EXPO_PUBLIC_CATALOG_MANIFEST_URL` with the production HTTPS manifest URL in the
production build environment before enabling live production updates. Without
a manifest URL, SQLite continues using its bundled or last-synchronized data
and makes no catalog request.

For an emergency build-time rollback, set:

```dotenv
EXPO_PUBLIC_CATALOG_SOURCE=bundled
```

That restores the original synchronous TypeScript catalog and disables network
synchronization. An invalid source value also fails closed to the bundled path.
If SQLite initialization itself fails, app startup retains the bundled snapshot
so the existing game remains usable.

## App-release catalog baseline

Before preparing an app-store build, compare the bundled starter catalog with
the active public catalog:

```bash
npm run catalog:baseline:check -- https://api.example.com/api/v1/catalog/manifest
```

If the check reports `STALE`, regenerate the baseline and review the generated
catalog and cover changes:

```bash
npm run catalog:baseline:update -- https://api.example.com/api/v1/catalog/manifest
npm test
npm run typecheck
npm run lint
git diff -- src/data/bundles.ts assets/images/decks/baseline
```

The check is read-only. The update verifies each public artifact's HTTPS URL,
byte count, and SHA-256 hash before writing anything. It embeds the active
catalog metadata plus free starter cards and content-addressed free covers;
paid card payloads and paid covers are never added to the app baseline. Commit
the reviewed generated changes with the release. Normal Deck Manager publishes
still reach existing installations through catalog sync and do not require an
app-store release.

Catalog schema evolution, old-build support, artifact retention, and the
evidence required before legacy cleanup are defined in
[`CATALOG_COMPATIBILITY_POLICY.md`](./CATALOG_COMPATIBILITY_POLICY.md).

The EAS production profile runs this check automatically after native
dependencies are installed. Configure `EXPO_PUBLIC_CATALOG_MANIFEST_URL` in the
EAS `production` environment with the production manifest URL. Production
builds stop before compilation if that variable is missing or the committed
baseline is stale; development, preview, and staging profiles skip this gate.

### Automated baseline reconciliation

The `Reconcile Bundled Catalog Baseline` GitHub Actions workflow updates the
same generated files through one rolling pull request on
`automation/catalog-baseline`. It runs after an authenticated
`catalog-production-published` repository dispatch, once daily to recover a
missed event, or manually from **Actions → Reconcile Bundled Catalog Baseline →
Run workflow**. New runs cancel obsolete work and regenerate from the active
public manifest; the event revision is retained only as trace metadata.

Repository setup is required before enabling the workflow:

1. Define the Actions repository variable `CATALOG_MANIFEST_URL` as the active
   production HTTPS manifest URL.
2. Create and install a dedicated GitHub App on only this repository. Grant it
   **Contents: Read and write** and **Pull requests: Read and write**—no Actions,
   administration, release, or deployment permissions are needed.
3. Define `CATALOG_RECONCILER_APP_CLIENT_ID` as an Actions repository variable
   and store the App private key in the
   `CATALOG_RECONCILER_APP_PRIVATE_KEY` Actions repository secret.
4. Require the repository's ordinary pull-request quality check on `main`.
   Auto-merge must not bypass that branch-protection rule.
5. Optionally enable repository auto-merge. If it is disabled, a valid forward
   update remains open for review instead of failing reconciliation.

The publication sender must dispatch only after a successful production
publication and include this `client_payload`:

```json
{
  "environment": "production",
  "status": "succeeded",
  "published_revision": 42,
  "correlation_id": "publication-01J..."
}
```

Draft, preview, staging, failed, and other non-production activity must not send
the `catalog-production-published` event. The receiver also rejects a dispatch
whose `environment` is not `production`. The sender should use its own narrowly
scoped GitHub App installation token rather than a personal access token.

Each run independently fetches and verifies the active public manifest and its
artifacts. Only `src/data/bundles.ts` and content-addressed files under
`assets/images/decks/baseline/` are staged. Unexpected paths are included in
review metadata and keep the pull request out of auto-merge. Forward revisions
become auto-merge eligible after local lint, typecheck, test, and live-baseline
checks; revision regressions stay open with auto-merge disabled. A failed check
leaves the pull request open. Neither reconciliation nor merging invokes
EAS, TestFlight, or a store submission.

For recovery, correct missing variables or App installation permissions and
rerun the workflow manually. If a publication event was missed, the manual or
next daily run converges the fixed pull request on the currently active public
manifest. Use the correlation identifier in the workflow run name, commit, and
pull-request body to trace a publication end to end.

## Checks

The canonical local and CI quality gate runs Expo Doctor, cacheless ESLint,
TypeScript, the complete test suite, and a live read-only Bundled Catalog
Baseline check, in that order. Set the production manifest URL before running it:

```bash
# PowerShell
$env:CATALOG_MANIFEST_URL = 'https://api.example.com/api/v1/catalog/manifest'
npm run quality

# bash/zsh
CATALOG_MANIFEST_URL=https://api.example.com/api/v1/catalog/manifest npm run quality
```

For local runs, the baseline scripts also load `CATALOG_MANIFEST_URL` from an
ignored `.env.local` file when present. The command fails clearly when that
variable is missing. Live catalog
requests make at most three attempts for transient network failures, timeouts,
rate limiting, and server errors; invalid data and integrity failures fail
immediately. To enable the same gate in GitHub Actions, create the repository
variable `CATALOG_MANIFEST_URL` under **Settings → Secrets and variables →
Actions → Variables**. Use the public production HTTPS manifest URL; no secret
credential is required or expected.

After the workflow has completed successfully on `main`, an administrator must
manually add **Canonical quality gate** as a required status check in the
`main` branch protection rule (or ruleset). Repository workflows cannot safely
make that governance change themselves.

For individual checks:

```bash
npm run typecheck
npm run lint
npm run test:node
npm run test:react
npm test
```

`test:node` runs the platform-independent `*.test.ts` suites with Node's test
runner. `test:react` runs the `*.react-test.tsx` component and provider suites
through Jest and the Expo React Native preset. The aggregate `test` command
runs both collections in that order; use it when a change crosses the pure
logic and rendered React boundaries.

See [PROJECT_PLAN.md](./PROJECT_PLAN.md) for the complete scope, milestones, architecture, and release criteria.
