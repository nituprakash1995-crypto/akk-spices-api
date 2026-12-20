// api/_adminGuard.js
// Shared password check for the owner-only endpoints (admin-orders.js, admin-catalog.js).
// What it adds on top of the plain password comparison:
//   - after 6 WRONG passwords from one IP address, that IP is locked for 15 minutes (HTTP 429) and the password is not even
//     checked during the lock, so nobody can keep guessing;
//   - every wrong password makes the next answer slower;
//   - the comparison itself is constant-time.
// The counters live in memory of the running Vercel instance (best effort: a restart clears them). The real protection is still a LONG,
// random ADMIN_PASSWORD (14+ characters) that is used nowhere else.

'use strict';
const crypto = require('crypto');

const WINDOW_MS = 15 * 60 * 1000, MAX_WRONG = 6;
const failures = new Map();                                    // ip -> timestamps of wrong passwords
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function ipOf(req) { return String((req.headers && req.headers['x-forwarded-for']) || (req.socket && req.socket.remoteAddress) || 'x').split(',')[0].trim(); }
function recentWrong(ip) {
  const now = Date.now(), list = (failures.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  failures.set(ip, list);
  if (failures.size > 5000) failures.clear();                  // never grow without limit
  return list;
}

// Returns true when it already answered the request (wrong password / locked / not configured): the caller must just `return`.
async function rejectUnlessAdmin(req, res, password) {
  const expected = process.env.ADMIN_PASSWORD;
  if (!expected) { res.status(503).json({ error: 'admin_not_configured' }); return true; }
  const ip = ipOf(req), list = recentWrong(ip);
  if (list.length >= MAX_WRONG) {
    const minutes = Math.max(1, Math.ceil((WINDOW_MS - (Date.now() - list[0])) / 60000));
    res.setHeader('Retry-After', String(minutes * 60));
    res.status(429).json({ error: 'too_many_attempts', minutes });
    return true;
  }
  if (typeof password !== 'string' || !safeEqual(password, expected)) {
    list.push(Date.now()); failures.set(ip, list);
    await sleep(Math.min(900 + list.length * 500, 3500));
    res.status(401).json({ error: 'wrong_password', left: Math.max(0, MAX_WRONG - list.length) });
    return true;
  }
  failures.delete(ip);
  return false;
}
module.exports = { rejectUnlessAdmin, safeEqual, _failures: failures, MAX_WRONG };
