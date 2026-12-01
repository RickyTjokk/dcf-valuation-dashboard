/**
 * Vercel Serverless Function: /api/auth
 * GET    -> checks whether APP_PASSCODE is active and if current HttpOnly cookie is valid
 * POST   -> verifies passcode (constant-time + anti brute-force 5x/15min), sets Signed HttpOnly Cookie
 * DELETE -> clears session cookie (locks dashboard immediately)
 */

import {
  SESSION_COOKIE_NAME,
  isAppProtected,
  verifyAppSession,
  verifyOrigin,
  checkAuthRateLimit,
  recordAuthFailure,
  clearAuthFailures,
  constantTimeEqual,
  signSessionToken,
} from './_security.js';

function buildCookieHeader(value, { maxAgeSec = null, req }) {
  const proto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  const host = String(req.headers.host || '').toLowerCase();
  const isLocal = host.startsWith('localhost') || host.startsWith('127.0.0.1');
  const secureFlag = proto === 'https' || !isLocal ? '; Secure' : '';
  const maxAgePart = typeof maxAgeSec === 'number' ? `; Max-Age=${maxAgeSec}` : '';
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict${secureFlag}${maxAgePart}`;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method === 'GET') {
    const check = verifyAppSession(req);
    return res.status(200).json({
      protected: check.protected,
      authenticated: check.ok,
    });
  }

  if (req.method === 'DELETE') {
    res.setHeader('Set-Cookie', buildCookieHeader('', { maxAgeSec: 0, req }));
    return res.status(200).json({ ok: true, authenticated: false });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method tidak didukung' });
  }

  if (!verifyOrigin(req)) {
    return res.status(403).json({ ok: false, error: 'Origin tidak diizinkan.' });
  }

  if (!isAppProtected(process.env)) {
    return res.status(200).json({ ok: true, protected: false, authenticated: true });
  }

  const rl = checkAuthRateLimit(req);
  if (!rl.ok) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    return res.status(429).json({
      ok: false,
      rateLimited: true,
      error: `Terlalu banyak percobaan salah. Coba lagi dalam ${Math.ceil(rl.retryAfterSec / 60)} menit.`,
    });
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  const provided = String(body.passcode || '').trim();
  const remember = Boolean(body.remember);
  const expected = String(process.env.APP_PASSCODE || '').trim();

  if (!constantTimeEqual(provided, expected)) {
    const remaining = recordAuthFailure(req);
    return res.status(401).json({
      ok: false,
      error:
        remaining > 0
          ? `Passcode salah. Sisa ${remaining} percobaan sebelum dikunci sementara.`
          : 'Passcode salah. Terlalu banyak percobaan — coba lagi dalam 15 menit.',
      remainingAttempts: remaining,
    });
  }

  clearAuthFailures(req);
  const ttlMs = remember ? 7 * 24 * 60 * 60 * 1000 : 12 * 60 * 60 * 1000;
  const maxAgeSec = remember ? 7 * 24 * 60 * 60 : null;
  const token = signSessionToken(expected, ttlMs);

  res.setHeader('Set-Cookie', buildCookieHeader(token, { maxAgeSec, req }));
  return res.status(200).json({
    ok: true,
    protected: true,
    authenticated: true,
  });
}
