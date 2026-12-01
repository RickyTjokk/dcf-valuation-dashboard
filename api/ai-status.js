/**
 * Vercel Serverless Function: GET /api/ai-status
 * Reports non-sensitive AI configuration status without exposing any secrets.
 */

import { isPinRequired, verifyAppSession } from './_security.js';

export default function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Gunakan GET' });
  }

  res.setHeader('Cache-Control', 'no-store, max-age=0');

  const sessionCheck = verifyAppSession(req);
  if (!sessionCheck.ok) {
    return res.status(401).json({ ok: false, authRequired: true });
  }

  return res.status(200).json({
    configured: Boolean(process.env.GEMINI_API_KEY && String(process.env.GEMINI_API_KEY).trim()),
    pinRequired: isPinRequired(process.env),
    appProtected: sessionCheck.protected,
  });
}
