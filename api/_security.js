/**
 * Shared 3-Layer Security Helper for Vercel Serverless AI Endpoints:
 * 1) Same-Origin / Host verification (blocks third-party cross-origin abuse)
 * 2) In-memory IP rate limiting (sliding window, max 20 req / 10 min)
 * 3) Optional AI_ACCESS_PIN verification (constant-time comparison)
 */

import crypto from 'node:crypto';

const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_REQUESTS = 20;
const MAX_IMAGE_BASE64_BYTES = 4 * 1024 * 1024; // ~4 MB base64 limit

const ipBuckets = new Map();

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

  // Allow direct same-server calls only if no external origin was spoofed
  return true;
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

  // Opportunistic cleanup to keep memory bounded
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

  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) {
    return { ok: false, required: true };
  }

  const match = crypto.timingSafeEqual(a, b);
  return { ok: match, required: true };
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
}
