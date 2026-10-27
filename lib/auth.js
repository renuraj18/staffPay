// Optional PIN lock: the PIN is stored as a scrypt hash in config.json; an unlocked browser gets a session
// cookie that expires after IDLE_MS without use (or when StaffPay restarts).
const crypto = require('crypto');

const IDLE_MS = 30 * 60 * 1000;
const PIN = /^\d{4,8}$/;
const COOKIE = 'staffpay_session';

function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: crypto.scryptSync(String(pin), salt, 32).toString('hex') };
}
function verifyPin(pin, rec) {
  if (!rec?.salt || !rec?.hash) return false;
  const got = crypto.scryptSync(String(pin ?? ''), rec.salt, 32);
  const want = Buffer.from(rec.hash, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

function createSessions({ now = () => Date.now() } = {}) {
  const sessions = new Map(); // token -> {last, userId}
  const fails = new Map();    // key (a username, or '' for the PIN) -> {count, until}
  return {
    // userId: the signed-in user (accounts), or omitted for the old PIN lock.
    create(userId = null) {
      const token = crypto.randomBytes(24).toString('hex');
      sessions.set(token, { last: now(), userId });
      return token;
    },
    // The session (refreshed) while it has been used within IDLE_MS, else null.
    touch(token) {
      const s = token && sessions.get(token);
      if (!s) return null;
      if (now() - s.last > IDLE_MS) { sessions.delete(token); return null; }
      s.last = now();
      return s;
    },
    remove: token => sessions.delete(token),
    // Everyone signed in as this user (after a password reset or when the account is switched off).
    removeUser(userId) { for (const [t, s] of sessions) if (s.userId === userId) sessions.delete(t); },
    clear: () => sessions.clear(),
    // Five wrong passwords in a row for one name (or PIN) block that name for 30 seconds.
    waitSeconds: (key = '') => Math.max(0, Math.ceil(((fails.get(key)?.until || 0) - now()) / 1000)),
    failed(key = '') {
      const f = fails.get(key) || { count: 0, until: 0 };
      if (++f.count >= 5) { f.count = 0; f.until = now() + 30 * 1000; }
      fails.set(key, f);
    },
    succeeded: (key = '') => fails.delete(key),
  };
}

const readCookie = (req, name = COOKIE) => {
  const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? m[1] : '';
};
const sessionCookie = token => `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`;
const clearCookie = () => `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;

module.exports = { hashPin, verifyPin, createSessions, readCookie, sessionCookie, clearCookie, PIN, IDLE_MS };
