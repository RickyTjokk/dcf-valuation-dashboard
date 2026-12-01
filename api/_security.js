/**
 * Shared 4-Layer Security Helper for Vercel Serverless Endpoints:
 * 1) Full-App Passcode Session verification (Signed HttpOnly Cookie `dcf_session`)
 * 2) Same-Origin / Host verification (blocks third-party cross-origin abuse)
 * 3) In-memory IP rate limiting (sliding window for AI + brute-force lockout for auth)
 * 4) Optional AI_ACCESS_PIN verification (constant-time comparison)
 */

import crypto from 'node:crypto';

export const SESSION_COOKIE_NAME = 'dcf_session';
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_REQUESTS = 20;
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_MAX_FAILURES = 5;
const MAX_IMAGE_BASE64_BYTES = 4 * 1024 * 1024; // ~4 MB base64 limit

const ipBuckets = new Map();
const authFailureBuckets = new Map();

export function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

export function verifyOrigin(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase();
  const origin = String(req.headers.origin || '').toLowerCase();
  const referer = String(req.headers.referer || '').toLowerCase();

  // Allow local development hosts
  if (host.startsWith('localhost:') || host === 'localhost' || host.startsWith('127.0.0.1')) {
    return true;
  }

  // If browser sent Origin, it must match our host
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      return Boolean(host && originHost === host);
    } catch {
      return false;
    }
  }

  // Fallback to Referer check if Origin was omitted
  if (referer) {
    try {
      const refHost = new URL(referer).host.toLowerCase();
      return Boolean(host && refHost === host);
    } catch {
      return false;
    }
  }

  return true;
}

export function parseCookies(req) {
  const raw = String(req?.headers?.cookie || '');
  const out = {};
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

export function isAppProtected(env = process.env) {
  return Boolean(env.APP_PASSCODE && String(env.APP_PASSCODE).trim().length > 0);
}

function deriveSessionSecret(passcode) {
  return crypto
    .createHmac('sha256', 'dcf-valuation-lab-session-key-v1')
    .update(String(passcode))
    .digest();
}

export function signSessionToken(passcode, ttlMs = 7 * 24 * 60 * 60 * 1000, now = Date.now()) {
  const exp = Math.floor(now + ttlMs);
  const payload = String(exp);
  const sig = crypto.createHmac('sha256', deriveSessionSecret(passcode)).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

export function verifySessionToken(token, passcode, now = Date.now()) {
  if (!token || !passcode) return false;
  const parts = String(token).split('.');
  if (parts.length !== 2) return false;
  const [payload, sigHex] = parts;
  const exp = Number(payload);
  if (!Number.isFinite(exp) || exp <= now) return false;

  const expectedHex = crypto.createHmac('sha256', deriveSessionSecret(passcode)).update(payload).digest('hex');
  const a = Buffer.from(sigHex, 'utf8');
  const b = Buffer.from(expectedHex, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function constantTimeEqual(aStr, bStr) {
  const a = Buffer.from(String(aStr || ''), 'utf8');
  const b = Buffer.from(String(bStr || ''), 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

export function verifyAppSession(req, env = process.env, now = Date.now()) {
  if (!isAppProtected(env)) {
    return { ok: true, protected: false };
  }
  const passcode = String(env.APP_PASSCODE).trim();
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE_NAME];
  const valid = verifySessionToken(token, passcode, now);
  return { ok: valid, protected: true };
}

export function checkAuthRateLimit(req, { limit = AUTH_MAX_FAILURES, windowMs = AUTH_WINDOW_MS, now = Date.now() } = {}) {
  const ip = getClientIp(req);
  const cutoff = now - windowMs;
  const failures = (authFailureBuckets.get(ip) || []).filter((ts) => ts > cutoff);
  authFailureBuckets.set(ip, failures);

  if (failures.length >= limit) {
    const oldest = failures[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    return { ok: false, remainingAttempts: 0, retryAfterSec };
  }
  return { ok: true, remainingAttempts: limit - failures.length, retryAfterSec: 0 };
}

export function recordAuthFailure(req, { windowMs = AUTH_WINDOW_MS, now = Date.now() } = {}) {
  const ip = getClientIp(req);
  const cutoff = now - windowMs;
  const failures = (authFailureBuckets.get(ip) || []).filter((ts) => ts > cutoff);
  failures.push(now);
  authFailureBuckets.set(ip, failures);
  return Math.max(0, AUTH_MAX_FAILURES - failures.length);
}

export function clearAuthFailures(req) {
  authFailureBuckets.delete(getClientIp(req));
}

export function checkRateLimit(req, { limit = RATE_MAX_REQUESTS, windowMs = RATE_WINDOW_MS, now = Date.now() } = {}) {
  const ip = getClientIp(req);
  const cutoff = now - windowMs;
  const timestamps = (ipBuckets.get(ip) || []).filter((ts) => ts > cutoff);

  if (timestamps.length >= limit) {
    const oldest = timestamps[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    ipBuckets.set(ip, timestamps);
    return { ok: false, remaining: 0, retryAfterSec };
  }

  timestamps.push(now);
  ipBuckets.set(ip, timestamps);

  if (ipBuckets.size > 500) {
    for (const [k, list] of ipBuckets.entries()) {
      if (!list.length || list[list.length - 1] <= cutoff) ipBuckets.delete(k);
    }
  }

  return { ok: true, remaining: Math.max(0, limit - timestamps.length), retryAfterSec: 0 };
}

export function isPinRequired(env = process.env) {
  return Boolean(env.AI_ACCESS_PIN && String(env.AI_ACCESS_PIN).trim().length > 0);
}

export function verifyAiPin(req, env = process.env) {
  const expected = env.AI_ACCESS_PIN ? String(env.AI_ACCESS_PIN).trim() : '';
  if (!expected) {
    return { ok: true, required: false };
  }

  const provided = req.headers['x-ai-pin'] ? String(req.headers['x-ai-pin']).trim() : '';
  if (!provided) {
    return { ok: false, required: true };
  }

  return { ok: constantTimeEqual(provided, expected), required: true };
}

export function validateImagePayload(imageBase64, maxBytes = MAX_IMAGE_BASE64_BYTES) {
  if (!imageBase64) return true;
  return String(imageBase64).length <= maxBytes;
}

export function enforceAiSecurity(req, res, { imageBase64 = '' } = {}) {
  if (!verifyOrigin(req)) {
    res.status(403).json({ ok: false, error: 'Origin tidak diizinkan.' });
    return false;
  }

  const sessionCheck = verifyAppSession(req);
  if (!sessionCheck.ok) {
    res.status(401).json({
      ok: false,
      authRequired: true,
      error: 'Sesi terkunci. Masukkan passcode untuk mengakses dashboard.',
    });
    return false;
  }

  const rl = checkRateLimit(req);
  if (!rl.ok) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    res.status(429).json({
      ok: false,
      rateLimited: true,
      error: `Terlalu banyak permintaan AI. Coba lagi dalam ${rl.retryAfterSec} detik.`,
    });
    return false;
  }

  const pinCheck = verifyAiPin(req);
  if (!pinCheck.ok) {
    res.status(401).json({
      ok: false,
      pinRequired: true,
      error: 'Masukkan AI Access PIN untuk menggunakan fitur Gemini AI.',
    });
    return false;
  }

  if (!validateImagePayload(imageBase64)) {
    res.status(413).json({
      ok: false,
      error: 'Ukuran screenshot terlalu besar (maksimal 4 MB).',
    });
    return false;
  }

  return true;
}

export function __resetRateLimitForTests() {
  ipBuckets.clear();
  authFailureBuckets.clear();
}
