import test from 'node:test';
import assert from 'node:assert/strict';
import { scrubPii } from './piiScrubber.ts';

test('scrubPii redacts emails, SSNs, phone numbers, and API keys', () => {
  const sample =
    'Contact user@example.com or call (415) 555-0199. SSN 123-45-6789. Key nvapi-abcdefghijklmnopqrstuvwxyz1234';
  const result = scrubPii(sample);
  assert.equal(result.text.includes('user@example.com'), false);
  assert.equal(result.text.includes('123-45-6789'), false);
  assert.equal(result.text.includes('415'), false);
  assert.equal(result.text.includes('nvapi-'), false);
  assert.ok(result.text.includes('[EMAIL]'));
  assert.ok(result.text.includes('[SSN]'));
  assert.ok(result.text.includes('[PHONE]'));
  assert.ok(result.text.includes('[API_KEY]'));
  assert.ok(result.redactions >= 4);
});
