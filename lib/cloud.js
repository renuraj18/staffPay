// The optional Cloudflare check. The signed license key always works offline; when the PC can reach your Worker,
// this adds: withdrawing a license (revoke / suspend), delivering a renewed key without sending it by hand, and
// telling you which computers use which license. Failure to connect is normal and never blocks anything.
//
// What is sent (nothing else): the license ID, this computer's code, the app version, how many employees and
// companies are set up, and a hash of the key in use. No names, salaries or files.
//
// Replies are signed by the Worker's key (`keys.cloud`, public part embedded in the app) and carry the nonce this
// request sent, so a copied, replayed or spoofed reply is rejected.
const crypto = require('crypto');
const { openToken } = require('./license');
const defaultKeys = require('./license-keys');

const STATUSES = ['active', 'suspended', 'revoked', 'unknown'];
const keyHash = key => crypto.createHash('sha256').update(String(key || '').replace(/\s+/g, '')).digest('hex');

// -> the verified reply payload, or throws. payload: {t:'cloud', nonce, at, license_id, status, message?, key?}
function verifyReply(token, { nonce, licenseId, keys = defaultKeys } = {}) {
  if (!keys.cloud) throw new Error('The Cloudflare check is not set up in this build');
  const { payload, error } = openToken(token, keys.cloud);
  if (error) throw new Error('The reply was not signed by your Cloudflare Worker');
  if (payload.t !== 'cloud') throw new Error('Unexpected reply');
  if (!nonce || payload.nonce !== nonce) throw new Error('The reply does not answer this request');
  if (payload.license_id !== licenseId) throw new Error('The reply is for another license');
  if (!STATUSES.includes(payload.status)) throw new Error('The reply has an unknown status');
  if (!Number.isFinite(Date.parse(payload.at))) throw new Error('The reply has no valid time');
  return payload;
}

// Asks the Worker about this license. -> {ok: true, reply} | {ok: false, offline: true|false, message}
async function checkIn({ url, license, key, machine, version, employees, companies, keys = defaultKeys, fetchImpl = globalThis.fetch, timeoutMs = 8000 }) {
  const nonce = crypto.randomBytes(16).toString('base64url');
  let res;
  try {
    res = await fetchImpl(`${String(url).replace(/\/$/, '')}/check`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ v: 1, license_id: license.id, machine, version, employees, companies, nonce, key_hash: keyHash(key) }),
    });
  } catch (e) {
    return { ok: false, offline: true, message: 'Could not reach Cloudflare (no internet?)' };
  }
  let data;
  try { data = await res.json(); } catch { data = {}; }
  if (!res.ok || !data.reply) return { ok: false, offline: false, message: data.error || `Cloudflare answered ${res.status}` };
  try { return { ok: true, reply: verifyReply(data.reply, { nonce, licenseId: license.id, keys }), token: data.reply }; } catch (e) {
    return { ok: false, offline: false, message: e.message };
  }
}

module.exports = { checkIn, verifyReply, keyHash, STATUSES };
