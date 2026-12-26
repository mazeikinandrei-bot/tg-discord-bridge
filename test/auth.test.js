import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hashPassword,
  verifyPassword,
  checkAdminPassword,
  createSessionToken,
  verifySessionToken,
  parseCookies,
  isOwner,
} from '../src/auth.js';

test('hashPassword / verifyPassword (scrypt)', () => {
  const hash = hashPassword('super-secret-password');
  assert.match(hash, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.equal(verifyPassword('super-secret-password', hash), true);
  assert.equal(verifyPassword('wrong-password', hash), false);
  assert.equal(verifyPassword('', hash), false);
  // Две соли → разные хэши
  assert.notEqual(hash, hashPassword('super-secret-password'));
});

test('hashPassword rejects short passwords', () => {
  assert.throws(() => hashPassword('abc'), /минимум/);
});

test('verifyPassword supports plain ADMIN_PASSWORD from env', () => {
  assert.equal(verifyPassword('plain-pass', 'plain-pass'), true);
  assert.equal(verifyPassword('nope', 'plain-pass'), false);
  assert.equal(verifyPassword('x', ''), false);
});

test('checkAdminPassword prefers hash over plain', () => {
  const hash = hashPassword('right');
  assert.equal(checkAdminPassword('right', { passwordHash: hash, password: 'other' }), true);
  assert.equal(checkAdminPassword('other', { passwordHash: hash, password: 'other' }), false);
  assert.equal(checkAdminPassword('other', { passwordHash: '', password: 'other' }), true);
  assert.equal(checkAdminPassword('any', { passwordHash: '', password: '' }), false);
});

test('session token roundtrip, expiry and tamper protection', () => {
  const secret = 'session-secret';
  const now = 1_700_000_000_000;
  const token = createSessionToken(secret, 60, now);
  assert.equal(verifySessionToken(token, secret, now + 30_000), true);
  assert.equal(verifySessionToken(token, secret, now + 61_000), false);
  assert.equal(verifySessionToken(token, 'other-secret', now), false);
  const parts = token.split('.');
  const tampered = `${Number(parts[0]) + 100}.${parts[1]}.${parts[2]}`;
  assert.equal(verifySessionToken(tampered, secret, now), false);
  assert.equal(verifySessionToken('garbage', secret, now), false);
  assert.equal(verifySessionToken('', secret, now), false);
});

test('parseCookies decodes values', () => {
  const c = parseCookies('a=1; bridge_admin=abc%2Edef; empty=');
  assert.deepEqual(c, { a: '1', bridge_admin: 'abc.def', empty: '' });
  assert.deepEqual(parseCookies(undefined), {});
});

test('isOwner checks whitelist; empty whitelist denies everyone (fail-closed)', () => {
  assert.equal(isOwner('111', ['111', '222']), true);
  assert.equal(isOwner('333', ['111', '222']), false);
  assert.equal(isOwner('333', []), false);
  assert.equal(isOwner('333', undefined), false);
  assert.equal(isOwner(111, ['111']), true);
});
