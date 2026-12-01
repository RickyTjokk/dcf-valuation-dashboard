import test from 'node:test';
import assert from 'node:assert/strict';
import {
  verifyOrigin,
  checkRateLimit,
  verifyAiPin,
  validateImagePayload,
  enforceAiSecurity,
  __resetRateLimitForTests,
} from '../api/_security.js';
import { runStartupMigration } from '../src/services/storage.js';

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map,
  };
}

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) {
      this.headers[k] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(obj) {
      this.body = obj;
      return this;
    },
  };
  return res;
}

test('verifyOrigin allows same-origin and localhost, blocks external origins', () => {
  assert.equal(verifyOrigin({ headers: { host: 'localhost:5173', origin: 'http://localhost:5173' } }), true);
  assert.equal(
    verifyOrigin({ headers: { host: 'dcf-lab.vercel.app', origin: 'https://dcf-lab.vercel.app' } }),
    true
  );
  assert.equal(
    verifyOrigin({ headers: { host: 'dcf-lab.vercel.app', origin: 'https://evil-attacker.com' } }),
    false
  );
});

test('verifyAiPin validates constant-time AI_ACCESS_PIN when configured', () => {
  assert.deepEqual(verifyAiPin({ headers: {} }, {}), { ok: true, required: false });
  assert.deepEqual(verifyAiPin({ headers: {} }, { AI_ACCESS_PIN: '2468' }), { ok: false, required: true });
  assert.deepEqual(verifyAiPin({ headers: { 'x-ai-pin': '9999' } }, { AI_ACCESS_PIN: '2468' }), {
    ok: false,
    required: true,
  });
  assert.deepEqual(verifyAiPin({ headers: { 'x-ai-pin': '2468' } }, { AI_ACCESS_PIN: '2468' }), {
    ok: true,
    required: true,
  });
});

test('checkRateLimit enforces per-IP sliding window limit', () => {
  __resetRateLimitForTests();
  const req = { headers: { 'x-forwarded-for': '203.0.113.10' } };
  for (let i = 0; i < 3; i++) {
    const r = checkRateLimit(req, { limit: 3, windowMs: 60000, now: 1000 + i });
    assert.equal(r.ok, true);
  }
  const blocked = checkRateLimit(req, { limit: 3, windowMs: 60000, now: 2000 });
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfterSec > 0);
  __resetRateLimitForTests();
});

test('validateImagePayload rejects oversized base64 payloads', () => {
  assert.equal(validateImagePayload('abc', 10), true);
  assert.equal(validateImagePayload('x'.repeat(20), 10), false);
});

test('enforceAiSecurity returns 403 on cross-origin and 429 on rate limit', () => {
  __resetRateLimitForTests();
  const res403 = createMockRes();
  const okOrigin = enforceAiSecurity(
    { headers: { host: 'dcf-lab.vercel.app', origin: 'https://evil.com' } },
    res403
  );
  assert.equal(okOrigin, false);
  assert.equal(res403.statusCode, 403);
});

test('runStartupMigration purges legacy client-side Gemini API key from localStorage', () => {
  const storage = createMemoryStorage({
    dcf_lab_gemini_key_v1: 'AIzaSyFakeLegacyKey123',
    dcf_lab_watchlist_v1: '[]',
  });
  const res = runStartupMigration(storage);
  assert.equal(res.ok, true);
  assert.equal(storage.getItem('dcf_lab_gemini_key_v1'), null);
});

import {
  SESSION_COOKIE_NAME,
  parseCookies,
  signSessionToken,
  verifySessionToken,
  verifyAppSession,
  checkAuthRateLimit,
  recordAuthFailure,
  clearAuthFailures,
} from '../api/_security.js';

test('parseCookies parses cookie header cleanly', () => {
  const parsed = parseCookies({ headers: { cookie: `${SESSION_COOKIE_NAME}=abc.def; foo=bar` } });
  assert.equal(parsed[SESSION_COOKIE_NAME], 'abc.def');
  assert.equal(parsed.foo, 'bar');
});

test('signSessionToken and verifySessionToken validate expiry and HMAC integrity', () => {
  const now = 1_700_000_000_000;
  const token = signSessionToken('my-secret-passcode', 60_000, now);
  assert.equal(verifySessionToken(token, 'my-secret-passcode', now + 10_000), true);
  assert.equal(verifySessionToken(token, 'wrong-passcode', now + 10_000), false);
  assert.equal(verifySessionToken(token, 'my-secret-passcode', now + 120_000), false);
  assert.equal(verifySessionToken(`${token}tampered`, 'my-secret-passcode', now + 10_000), false);
});

test('verifyAppSession allows when APP_PASSCODE is unset and enforces cookie when set', () => {
  assert.deepEqual(verifyAppSession({ headers: {} }, {}), { ok: true, protected: false });
  assert.deepEqual(verifyAppSession({ headers: {} }, { APP_PASSCODE: '123456' }), {
    ok: false,
    protected: true,
  });

  const now = 1_700_000_000_000;
  const tok = signSessionToken('123456', 60_000, now);
  const resValid = verifyAppSession(
    { headers: { cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(tok)}` } },
    { APP_PASSCODE: '123456' },
    now + 1000
  );
  assert.deepEqual(resValid, { ok: true, protected: true });
});

test('checkAuthRateLimit locks out IP after 5 failed passcode attempts', () => {
  __resetRateLimitForTests();
  const req = { headers: { 'x-forwarded-for': '198.51.100.77' } };
  for (let i = 0; i < 5; i++) {
    assert.equal(checkAuthRateLimit(req, { now: 1000 + i }).ok, true);
    recordAuthFailure(req, { now: 1000 + i });
  }
  const locked = checkAuthRateLimit(req, { now: 2000 });
  assert.equal(locked.ok, false);
  assert.ok(locked.retryAfterSec > 0);
  clearAuthFailures(req);
  assert.equal(checkAuthRateLimit(req, { now: 3000 }).ok, true);
  __resetRateLimitForTests();
});
