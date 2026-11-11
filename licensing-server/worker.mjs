// StaffPay license service (Cloudflare Worker + D1). Optional: the signed license key always works offline. This adds,
// for PCs that do reach the internet: withdrawing a license (suspend / revoke), delivering a renewed key without
// sending it by hand, and a record of which computers use which license.
//
//   POST /check                     called by the app. -> {reply: "<signed reply>"}
//   POST   /admin/licenses          register / update a license from its key           (Bearer ADMIN_TOKEN)
//   GET    /admin/licenses          list
//   GET    /admin/licenses/:id      one license: details, computers seen, recent check-ins
//   POST   /admin/licenses/:id/status   {status: active|suspended|revoked, message}
//   DELETE /admin/licenses/:id
//
// Secrets (see README.md): CLOUD_PRIVATE_KEY = base64 PKCS#8 DER of cloud-private.pem (signs replies),
// LICENSE_PUBLIC_KEY = base64 SPKI DER of the license public key (checks keys being registered), ADMIN_TOKEN.
// Binding: DB = the D1 database.
//
//   GET    /admin                   the web console (a static page; it signs in with ADMIN_TOKEN, held in the tab only)
//   GET    /admin/config            {can_issue}
//   POST   /admin/issue             make + register a key in one step (only when the LICENSE_PRIVATE_KEY secret is set —
//                                   base64 PKCS#8 DER of license-private.pem). Same id = a renewal the app picks up itself.

import { ADMIN_PAGE } from './admin-page.mjs';

const enc = new TextEncoder();
const toB64url = bytes => {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const fromB64 = text => Uint8Array.from(atob(String(text).replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const fail = (status, error) => json({ error }, status);

const ID = /^[A-Za-z0-9._-]{1,64}$/;
const MACHINE = /^[0-9A-F]{4}(-[0-9A-F]{4}){4}$/;
const NONCE = /^[A-Za-z0-9_-]{16,64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const STATUSES = ['active', 'suspended', 'revoked'];
const count = v => (Number.isInteger(v) && v >= 0 && v <= 1e6 ? v : null);

// The same hash the app makes of its key, so the Worker can tell whether the app already has the latest one.
export async function keyHash(key, subtle = globalThis.crypto.subtle) {
  const bytes = await subtle.digest('SHA-256', enc.encode(String(key || '').replace(/\s+/g, '')));
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// "<base64url JSON>.<base64url Ed25519 signature>" — the format the app checks (lib/license.js openToken).
export async function signToken(payload, privateKeyB64, subtle = globalThis.crypto.subtle) {
  const key = await subtle.importKey('pkcs8', fromB64(privateKeyB64), { name: 'Ed25519' }, false, ['sign']);
  const body = toB64url(enc.encode(JSON.stringify(payload)));
  return `${body}.${toB64url(await subtle.sign({ name: 'Ed25519' }, key, enc.encode(body)))}`;
}

// A license key made by tools/make-license.js -> its payload, or null when the signature is not yours.
export async function openLicenseKey(key, publicKeyB64, subtle = globalThis.crypto.subtle) {
  const [body, sig] = String(key || '').replace(/\s+/g, '').split('.');
  if (!body || !sig) return null;
  try {
    const pub = await subtle.importKey('spki', fromB64(publicKeyB64), { name: 'Ed25519' }, false, ['verify']);
    if (!(await subtle.verify({ name: 'Ed25519' }, pub, fromB64(sig), enc.encode(body)))) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromB64(body)));
    return payload?.t === 'license' && ID.test(String(payload.id || '')) ? payload : null;
  } catch { return null; }
}


// ---- Issuing (mirrors tools/issuer.js validate/issueLicense) ----
const bad = message => Object.assign(new Error(message), { status: 400 });
export function validateIssue(input = {}) {
  const customer = String(input.customer ?? '').trim().slice(0, 120);
  if (!customer) throw bad('The customer name is required');
  const machine = String(input.machine ?? '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
  if (!/^[0-9A-F]{20}$/.test(machine)) throw bad('The computer code should be 20 letters/digits, like ABCD-EF01-2345-6789-ABCD');
  const employees = Number(input.employees);
  if (!Number.isInteger(employees) || employees < 1 || employees > 1e6) throw bad('Employees must be a whole number of 1 or more');
  const ctext = String(input.companies ?? '').trim().toLowerCase();
  if (!ctext) throw bad('Companies is required: a number (1 or more), or "unlimited"');
  const companies = ctext === 'unlimited' ? null : Number(ctext);
  if (companies !== null && (!Number.isInteger(companies) || companies < 1)) throw bad('Companies must be a whole number of 1 or more, or "unlimited"');
  const days = Number(input.days === undefined || input.days === '' ? 365 : input.days);
  if (!Number.isFinite(days) || days < 1 || days > 3650) throw bad('Days must be a number from 1 to 3650');
  const id = String(input.id ?? '').trim();
  if (id && !ID.test(id)) throw bad('The license ID can only use letters, digits, dots, dashes and underscores (up to 64 characters)');
  const features = (Array.isArray(input.features) ? input.features : String(input.features ?? '').split(',')).map(x => String(x).trim()).filter(Boolean).slice(0, 12);
  return { customer, machine: machine.match(/.{4}/g).join('-'), employees, companies, days, id, features };
}

async function register(env, payload, key) {
  const now = Date.now();
  await env.DB.prepare(`INSERT INTO licenses (id, customer, machine, max_employees, max_companies, issued, expires, features, key, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
      ON CONFLICT(id) DO UPDATE SET customer = excluded.customer, machine = excluded.machine, max_employees = excluded.max_employees, max_companies = excluded.max_companies,
        issued = excluded.issued, expires = excluded.expires, features = excluded.features, key = excluded.key, updated_at = excluded.updated_at`)
    .bind(payload.id, payload.customer || '', payload.machine || '', payload.max_employees ?? null, payload.max_companies ?? null, payload.issued || null, payload.expires || null, JSON.stringify(payload.features || []), key, now, now).run();
}

const sameString = (a, b) => {
  const x = enc.encode(String(a)), y = enc.encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
};
const isAdmin = (request, env) => {
  const m = /^Bearer (.+)$/.exec(request.headers.get('Authorization') || '');
  return Boolean(env.ADMIN_TOKEN) && Boolean(m) && sameString(m[1], env.ADMIN_TOKEN);
};

async function check(request, env) {
  let b;
  try { b = await request.json(); } catch { return fail(400, 'Invalid request'); }
  if (b?.v !== 1 || !ID.test(String(b.license_id || '')) || !NONCE.test(String(b.nonce || ''))) return fail(400, 'Invalid request');
  const machine = String(b.machine || '').toUpperCase();
  if (!MACHINE.test(machine)) return fail(400, 'Invalid computer code');
  const id = String(b.license_id);
  const now = Date.now();
  const ip = request.headers.get('CF-Connecting-IP') || '';
  const version = String(b.version || '').slice(0, 20);
  const employees = count(b.employees), companies = count(b.companies);

  const row = await env.DB.prepare('SELECT * FROM licenses WHERE id = ?').bind(id).first();
  if (row) {
    await env.DB.prepare('UPDATE licenses SET last_check_at = ?, last_version = ?, last_machine = ?, last_employees = ?, last_companies = ?, last_ip = ? WHERE id = ?')
      .bind(now, version, machine, employees, companies, ip, id).run();
    await env.DB.prepare('INSERT INTO checkins (license_id, at, machine, version, employees, companies, ip, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, now, machine, version, employees, companies, ip, row.status).run();
  }
  const payload = { t: 'cloud', nonce: b.nonce, at: new Date(now).toISOString(), license_id: id, status: row ? row.status : 'unknown' };
  if (row?.message) payload.message = row.message;
  // The app reports the hash of the key it holds; if you registered a newer key for this license, send it.
  if (row && row.status === 'active' && HEX64.test(String(b.key_hash || '')) && (await keyHash(row.key)) !== b.key_hash) payload.key = row.key;
  return json({ reply: await signToken(payload, env.CLOUD_PRIVATE_KEY) });
}

const summary = r => ({
  id: r.id, customer: r.customer, machine: r.machine, max_employees: r.max_employees, max_companies: r.max_companies, issued: r.issued, expires: r.expires,
  features: r.features ? JSON.parse(r.features) : [], status: r.status, message: r.message || '',
  last_check_at: r.last_check_at ? new Date(r.last_check_at).toISOString() : null, last_version: r.last_version, last_machine: r.last_machine,
  last_employees: r.last_employees, last_companies: r.last_companies, other_machines: r.other_machines ?? 0,
});

async function admin(request, env, url) {
  if (!isAdmin(request, env)) return fail(401, 'Unauthorized');
  const parts = url.pathname.split('/').filter(Boolean); // ['admin', 'licenses', id?, 'status'?]
  const method = request.method;
  if (parts[1] === 'config' && method === 'GET' && parts.length === 2) return json({ can_issue: Boolean(env.LICENSE_PRIVATE_KEY) });
  if (parts[1] === 'issue' && method === 'POST' && parts.length === 2) {
    if (!env.LICENSE_PRIVATE_KEY) return fail(503, 'Issuing here is switched off: the LICENSE_PRIVATE_KEY secret is not set');
    let b; try { b = await request.json(); } catch { return fail(400, 'Invalid request'); }
    let v; try { v = validateIssue(b); } catch (e) { return fail(e.status || 400, e.message); }
    const now = new Date();
    const issued = now.toISOString().slice(0, 10);
    const rand = [...crypto.getRandomValues(new Uint8Array(2))].map(x => x.toString(16).padStart(2, '0')).join('').toUpperCase();
    const payload = {
      t: 'license', id: v.id || `LIC-${issued.replace(/-/g, '')}-${rand}`, customer: v.customer, machine: v.machine, max_employees: v.employees, max_companies: v.companies,
      issued, expires: new Date(now.getTime() + v.days * 86400000).toISOString().slice(0, 10), features: v.features,
    };
    let key; try { key = await signToken(payload, env.LICENSE_PRIVATE_KEY); } catch { return fail(500, 'LICENSE_PRIVATE_KEY is not a valid signing key'); }
    await register(env, payload, key);
    return json({ key, license: summary(await env.DB.prepare('SELECT * FROM licenses WHERE id = ?').bind(payload.id).first()) });
  }
  if (parts[1] !== 'licenses') return fail(404, 'Not found');
  const id = parts[2];

  if (!id && method === 'GET') {
    // other_machines: computers other than the licensed one that have checked in (a key shared or copied).
    const { results } = await env.DB.prepare(`SELECT l.*, (SELECT COUNT(DISTINCT c.machine) FROM checkins c WHERE c.license_id = l.id AND c.machine <> l.machine) AS other_machines
        FROM licenses l ORDER BY l.customer, l.id`).all();
    return json({ licenses: results.map(summary) });
  }
  if (!id && method === 'POST') {
    let b; try { b = await request.json(); } catch { return fail(400, 'Invalid request'); }
    const p = await openLicenseKey(b?.key, env.LICENSE_PUBLIC_KEY);
    if (!p) return fail(400, 'That is not a license key made with your signing key');
    const key = String(b.key).replace(/\s+/g, '');
    await register(env, p, key);
    return json({ license: summary(await env.DB.prepare('SELECT * FROM licenses WHERE id = ?').bind(p.id).first()) });
  }
  if (!ID.test(String(id || ''))) return fail(400, 'Invalid license id');
  const row = await env.DB.prepare('SELECT * FROM licenses WHERE id = ?').bind(id).first();
  if (!row) return fail(404, 'No such license');

  if (parts.length === 3 && method === 'GET') {
    const machines = await env.DB.prepare('SELECT machine, COUNT(*) AS checkins, MAX(at) AS last_at FROM checkins WHERE license_id = ? GROUP BY machine ORDER BY last_at DESC').bind(id).all();
    const recent = await env.DB.prepare('SELECT at, machine, version, employees, companies, ip, result FROM checkins WHERE license_id = ? ORDER BY id DESC LIMIT 20').bind(id).all();
    return json({
      license: summary(row), key: row.key,
      machines: machines.results.map(m => ({ ...m, last_at: new Date(m.last_at).toISOString(), is_licensed_machine: m.machine === row.machine })),
      recent: recent.results.map(r => ({ ...r, at: new Date(r.at).toISOString() })),
    });
  }
  if (parts.length === 4 && parts[3] === 'status' && method === 'POST') {
    let b; try { b = await request.json(); } catch { return fail(400, 'Invalid request'); }
    if (!STATUSES.includes(b?.status)) return fail(400, 'Status must be active, suspended or revoked');
    await env.DB.prepare('UPDATE licenses SET status = ?, message = ?, updated_at = ? WHERE id = ?').bind(b.status, String(b.message || '').slice(0, 200), Date.now(), id).run();
    return json({ license: summary(await env.DB.prepare('SELECT * FROM licenses WHERE id = ?').bind(id).first()) });
  }
  if (parts.length === 3 && method === 'DELETE') {
    await env.DB.prepare('DELETE FROM checkins WHERE license_id = ?').bind(id).run();
    await env.DB.prepare('DELETE FROM licenses WHERE id = ?').bind(id).run();
    return json({ deleted: id });
  }
  return fail(404, 'Not found');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/' && request.method === 'GET') return json({ ok: true, service: 'staffpay-license' });
    if (url.pathname === '/check' && request.method === 'POST') {
      // Before the secrets are uploaded the service can't sign anything: say so plainly instead of failing.
      if (!env.CLOUD_PRIVATE_KEY) return fail(503, 'The license service is not configured yet (CLOUD_PRIVATE_KEY is missing)');
      return check(request, env);
    }
    if ((url.pathname === '/admin' || url.pathname === '/admin/') && request.method === 'GET') {
      return new Response(ADMIN_PAGE, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" } });
    }
    if (url.pathname.startsWith('/admin/')) return admin(request, env, url);
    return fail(404, 'Not found');
  },
  // Daily: keep the check-in history to 180 days.
  async scheduled(event, env) {
    await env.DB.prepare('DELETE FROM checkins WHERE at < ?').bind(Date.now() - 180 * 86400000).run();
  },
};
