import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';

test('Google Play internal testing uses the production package with the sandbox purchase service', () => {
  const config = JSON.parse(readFileSync(resolve('eas.json'), 'utf8')) as {
    build: Record<string, {
      distribution?: string;
      environment?: string;
      android?: { buildType?: string };
      env?: Record<string, string>;
    }>;
    submit: Record<string, { android?: { track?: string } }>;
  };
  const profile = config.build['play-internal'];
  assert.ok(profile, 'A separate Play internal-testing build profile is required');
  assert.equal(profile.distribution, 'store');
  assert.equal(profile.android?.buildType, 'app-bundle');
  assert.equal(profile.environment, 'preview');
  assert.equal(profile.env?.APP_VARIANT, 'preview');
  assert.equal(profile.env?.EXPO_PUBLIC_CATALOG_ENVIRONMENT, 'staging');
  assert.equal(profile.env?.EXPO_PUBLIC_CATALOG_SYNC, 'enabled');
  assert.equal(
    profile.env?.EXPO_PUBLIC_CATALOG_MANIFEST_URL,
    'https://api-staging.playwhatzit.com/api/v1/catalog/manifest',
  );
  assert.equal(
    profile.env?.EXPO_PUBLIC_COMMERCE_API_BASE_URL,
    'https://api-staging.playwhatzit.com',
  );
  assert.equal(config.submit['play-internal']?.android?.track, 'internal');

  const appJson = JSON.parse(readFileSync(resolve('app.json'), 'utf8')) as {
    expo: { android: { package: string } };
  };
  const require = createRequire(import.meta.url);
  const configure = require(resolve('app.config.js')) as (args: {
    config: typeof appJson.expo;
  }) => typeof appJson.expo;
  const previousVariant = process.env.APP_VARIANT;
  try {
    process.env.APP_VARIANT = profile.env.APP_VARIANT;
    const app = configure({ config: appJson.expo });
    assert.equal(app.android.package, 'com.cadelawless.whatzit');
  } finally {
    if (previousVariant === undefined) delete process.env.APP_VARIANT;
    else process.env.APP_VARIANT = previousVariant;
  }
});
