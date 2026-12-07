import assert from 'node:assert/strict';
import { it } from 'node:test';

import { buildSupportEmailUrl } from './support-email';

it('opens a plain support email with recipient, subject, and prompt', () => {
  const url = buildSupportEmailUrl('support@example.test');
  assert.equal(
    decodeURIComponent(url),
    'mailto:support@example.test?subject=WHATZ IT? Support&body=Please describe what happened:\n\n',
  );
});
