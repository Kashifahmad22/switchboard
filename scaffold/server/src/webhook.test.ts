import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { verifySignature } from './webhook.js';

const SECRET = 'whsec_test';
const body = Buffer.from('{"id":"evt_1","type":"message.inbound"}');
const sign = (t: number, b: Buffer = body, secret = SECRET) => `t=${t},v1=` + crypto.createHmac('sha256', secret).update(t + '.').update(b).digest('hex');
const now = 1_800_000_000;

test('accepts a genuine, fresh signature', () => {
  assert.equal(verifySignature(sign(now), body, SECRET, now), null);
});

test('accepts a signature up to five minutes old', () => {
  assert.equal(verifySignature(sign(now - 300), body, SECRET, now), null);
});

test('rejects a stale timestamp even with a valid MAC', () => {
  assert.equal(verifySignature(sign(now - 301), body, SECRET, now), 'stale timestamp');
});

test('rejects a wrong secret, a changed body, and garbage', () => {
  assert.equal(verifySignature(sign(now, body, 'other'), body, SECRET, now), 'bad signature');
  assert.equal(verifySignature(sign(now), Buffer.from(body.toString() + ' '), SECRET, now), 'bad signature');
  assert.equal(verifySignature(undefined, body, SECRET, now), 'missing signature');
  assert.equal(verifySignature('nonsense', body, SECRET, now), 'malformed signature');
  assert.equal(verifySignature(`t=${now},v1=zz`, body, SECRET, now), 'bad signature');
});

test('a forged signature with a valid-looking timestamp is not accepted', () => {
  const forged = `t=${now},v1=` + 'a'.repeat(64);
  assert.equal(verifySignature(forged, body, SECRET, now), 'bad signature');
});
