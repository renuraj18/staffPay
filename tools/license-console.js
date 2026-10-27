#!/usr/bin/env node
// The license console: a small web page on YOUR computer to issue, renew and manage StaffPay licenses.
//
//   node tools/license-console.js [--port 8790] [--keys <folder>] [--no-open]
//
// It runs locally because issuing a key needs your private signing key (~/.staffpay-keys/license-private.pem), which must
// never leave your computer. If you have deployed the Cloudflare service (licensing-server/) connect it on the page (or set
// STAFFPAY_ADMIN_URL / STAFFPAY_ADMIN_TOKEN) to also see live status and suspend / revoke / reinstate; without it the
// console still issues keys and keeps your history (issued.log).
//
// Safety: it listens on 127.0.0.1 only, needs the secret link printed below (stored in a cookie), refuses other Host /
// Origin headers (so a web page you visit cannot drive it) and requires a custom header on every change.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { exec } = require('child_process');
const { DEFAULT_KEYS_DIR, ID, validate, issueLicense, readIssued, byLicense } = require('./issuer');

const DAY = 86400000;
const send = (res, status, body, headers = {}) => {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': isJson ? 'application/json' : 'text/html; charset=utf-8', ...headers });
  res.end(isJson ? JSON.stringify(body) : body);
};
const fail = (status, message) => Object.assign(new Error(message), { status });

function createConsole({ keysDir = DEFAULT_KEYS_DIR, fetchImpl = globalThis.fetch, port = 0, now = () => new Date(), env = process.env } = {}) {
  const session = crypto.randomBytes(24).toString('hex');
  const connFile = path.join(keysDir, 'console.json');
  const notesFile = path.join(keysDir, 'notes.json');
  const html = () => fs.readFileSync(path.join(__dirname, 'console', 'index.html'), 'utf8');
  const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };

  // ---- the Cloudflare connection (optional) ----
  const connection = () => {
    const saved = readJson(connFile, {});
    const url = String(env.STAFFPAY_ADMIN_URL || saved.url || '').replace(/\/$/, '');
    const token = env.STAFFPAY_ADMIN_TOKEN || saved.token || '';
    return url && token ? { url, token, fromEnv: Boolean(env.STAFFPAY_ADMIN_URL) } : null;
  };
  async function worker(method, route, body, conn = connection()) {
    if (!conn) throw fail(409, 'Not connected to Cloudflare');
    let res;
    try {
      res = await fetchImpl(`${conn.url}${route}`, {
        method, headers: { Authorization: `Bearer ${conn.token}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
      });
    } catch (e) { throw fail(502, `Could not reach ${conn.url}: ${e.message}`); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw fail(res.status === 401 ? 401 : 502, res.status === 401 ? 'Cloudflare refused the admin token' : (data.error || `Cloudflare answered ${res.status}`));
    return data;
  }

  // ---- everything the page shows ----
  async function buildState() {
    const local = byLicense(readIssued(keysDir));
    const notes = readJson(notesFile, {});
    const conn = connection();
    let remote = new Map();
    let remoteError = '';
    if (conn) {
      try { remote = new Map((await worker('GET', '/admin/licenses')).licenses.map(l => [l.id, l])); } catch (e) { remoteError = e.message; }
    }
    const today = now().getTime();
    const rows = [];
    for (const id of new Set([...local.keys(), ...remote.keys()])) {
      const l = local.get(id)?.latest || null;
      const r = remote.get(id) || null;
      const src = l || r;
      const expires = src.expires || null;
      const daysLeft = expires ? Math.ceil((Date.parse(expires) - today) / DAY) : null;
      const maxE = src.max_employees ?? null, maxC = src.max_companies ?? null;
      rows.push({
        id, customer: src.customer || '', machine: src.machine || '', max_employees: maxE, max_companies: maxC, issued: src.issued || null, expires, features: src.features || [],
        note: notes[id] ?? l?.note ?? '', local: Boolean(l), keys_issued: 1 + (local.get(id)?.history.length || 0),
        registered: Boolean(r), status: r ? r.status : null, message: r?.message || '',
        last_check_at: r?.last_check_at || null, last_version: r?.last_version || null, last_machine: r?.last_machine || null,
        last_employees: r?.last_employees ?? null, last_companies: r?.last_companies ?? null,
        days_left: daysLeft, expired: daysLeft !== null && daysLeft < 0,
        over_limit: (maxE !== null && r?.last_employees > maxE) || (maxC !== null && r?.last_companies > maxC) || false,
        other_computer: (r?.other_machines || 0) > 0,
        // A newer key was issued here but the service still holds the old one.
        unsynced: Boolean(l && r && (l.expires !== r.expires || l.max_employees !== r.max_employees || (l.max_companies ?? null) !== (r.max_companies ?? null) || l.issued !== r.issued)),
      });
    }
    rows.sort((a, b) => a.customer.localeCompare(b.customer) || a.id.localeCompare(b.id));
    return {
      connected: Boolean(conn) && !remoteError, connection: conn ? { url: conn.url, from_env: conn.fromEnv } : null, remote_error: remoteError,
      can_issue: fs.existsSync(path.join(keysDir, 'license-private.pem')), keys_dir: keysDir, licenses: rows,
      summary: {
        total: rows.length, active: rows.filter(r => r.status === 'active').length, withdrawn: rows.filter(r => r.status === 'suspended' || r.status === 'revoked').length,
        expiring: rows.filter(r => r.days_left !== null && r.days_left >= 0 && r.days_left <= 30).length, expired: rows.filter(r => r.expired).length,
        unregistered: rows.filter(r => !r.registered).length, over_limit: rows.filter(r => r.over_limit).length,
      },
    };
  }

  async function detail(id) {
    const entries = byLicense(readIssued(keysDir)).get(id);
    let remote = null;
    if (connection()) { try { remote = await worker('GET', `/admin/licenses/${encodeURIComponent(id)}`); } catch (e) { if (e.status !== 404) throw e; } }
    if (!entries && !remote) throw fail(404, 'No such license');
    return {
      key: entries?.latest.key || null,
      history: entries ? [entries.latest, ...entries.history].map(e => ({ key: e.key, issued: e.issued, expires: e.expires, max_employees: e.max_employees, max_companies: e.max_companies ?? null, logged_at: e.logged_at || null })) : [],
      machines: remote?.machines || [], recent: remote?.recent || [],
    };
  }

  const registerKey = key => worker('POST', '/admin/licenses', { key });

  // ---- the API ----
  async function api(req, url, body) {
    const route = `${req.method} ${url.pathname}`;
    const m = url.pathname.match(/^\/api\/licenses\/([^/]+)(?:\/(status|register|note))?$/);
    const id = m ? decodeURIComponent(m[1]) : null;
    if (id && !ID.test(id)) throw fail(400, 'Invalid license id');

    if (route === 'GET /api/state') return buildState();
    if (route === 'POST /api/connect') {
      const conn = { url: String(body.url || '').trim().replace(/\/$/, ''), token: String(body.token || '').trim() };
      if (!/^https?:\/\//.test(conn.url) || !conn.token) throw fail(400, 'Enter the Worker address (https://…) and the admin token');
      await worker('GET', '/admin/licenses', undefined, conn);   // proves both are right
      fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(connFile, JSON.stringify(conn), { mode: 0o600 });
      return buildState();
    }
    if (route === 'POST /api/disconnect') { fs.rmSync(connFile, { force: true }); return buildState(); }
    if (route === 'POST /api/issue') {
      const { payload, key } = issueLicense(body, { keysDir, now: now() });
      let published = false, publishError = '';
      if (body.publish && connection()) { try { await registerKey(key); published = true; } catch (e) { publishError = e.message; } }
      return { key, license: payload, published, publish_error: publishError, state: await buildState() };
    }
    if (route === 'POST /api/sync') {
      const results = [];
      for (const [lid, v] of byLicense(readIssued(keysDir))) {
        try { await registerKey(v.latest.key); results.push({ id: lid, ok: true }); } catch (e) { results.push({ id: lid, ok: false, error: e.message }); if (e.status === 409 || e.status === 401) throw e; }
      }
      return { results, state: await buildState() };
    }
    if (id && !m[2] && req.method === 'GET') return detail(id);
    if (id && m[2] === 'status' && req.method === 'POST') {
      if (!['active', 'suspended', 'revoked'].includes(body.status)) throw fail(400, 'Status must be active, suspended or revoked');
      await worker('POST', `/admin/licenses/${encodeURIComponent(id)}/status`, { status: body.status, message: body.status === 'active' ? '' : String(body.message || '').slice(0, 200) });
      return buildState();
    }
    if (id && m[2] === 'register' && req.method === 'POST') {
      const latest = byLicense(readIssued(keysDir)).get(id)?.latest;
      if (!latest) throw fail(404, 'This license was not issued from this computer, so there is no key to register');
      await registerKey(latest.key);
      return buildState();
    }
    if (id && m[2] === 'note' && req.method === 'POST') {
      const notes = readJson(notesFile, {});
      const text = String(body.note ?? '').trim().slice(0, 300);
      if (text) notes[id] = text; else delete notes[id];
      fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(notesFile, JSON.stringify(notes, null, 2), { mode: 0o600 });
      return buildState();
    }
    if (id && !m[2] && req.method === 'DELETE') { await worker('DELETE', `/admin/licenses/${encodeURIComponent(id)}`); return buildState(); }
    throw fail(404, 'Not found');
  }

  // ---- HTTP ----
  const cookieOf = req => /(?:^|;\s*)console_session=([a-f0-9]+)/.exec(req.headers.cookie || '')?.[1] || '';
  async function handler(req, res) {
    const url = new URL(req.url, 'http://x');
    const host = String(req.headers.host || '');
    const p = server.address()?.port ?? port;
    // A page on another site (or a rebinding DNS name) cannot get through: only our own address is accepted.
    if (host !== `127.0.0.1:${p}` && host !== `localhost:${p}`) return send(res, 403, 'Forbidden');
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.get('t') === session) {
      return send(res, 302, '', { Location: '/', 'Set-Cookie': `console_session=${session}; HttpOnly; SameSite=Strict; Path=/` });
    }
    if (cookieOf(req) !== session) {
      return send(res, 403, '<!doctype html><meta charset="utf-8"><body style="font:16px system-ui;padding:40px"><h2>StaffPay license console</h2><p>Open the link printed in the terminal where you started the console (it contains a one-time secret).</p>');
    }
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, html());
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
    if (req.method !== 'GET' && req.headers['x-console'] !== '1') return send(res, 403, { error: 'Forbidden' });
    const origin = req.headers.origin;
    if (origin && origin !== `http://${host}`) return send(res, 403, { error: 'Forbidden' });
    try {
      let body = {};
      if (req.method === 'POST') {
        const chunks = [];
        for await (const c of req) { chunks.push(c); if (chunks.reduce((n, b) => n + b.length, 0) > 100000) throw fail(413, 'Too large'); }
        try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { throw fail(400, 'Invalid request'); }
      }
      send(res, 200, await api(req, url, body));
    } catch (e) {
      if (!e.status || e.status >= 500) { if (!e.status) console.error(e); }
      send(res, e.status || 500, { error: e.message || 'Internal error' });
    }
  }
  const server = http.createServer((req, res) => { handler(req, res).catch(e => { console.error(e); try { send(res, 500, { error: 'Internal error' }); } catch { /* closed */ } }); });
  return { server, session, buildState, listen: (p = port) => new Promise(resolve => server.listen(p, '127.0.0.1', () => resolve(server.address().port))) };
}

module.exports = { createConsole };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const opt = n => { const i = argv.indexOf(`--${n}`); return i >= 0 ? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true) : undefined; };
  const keysDir = opt('keys') && opt('keys') !== true ? path.resolve(opt('keys')) : DEFAULT_KEYS_DIR;
  const c = createConsole({ keysDir });
  const want = Number(opt('port') || 8790);
  const start = async port => {
    try { return await c.listen(port); } catch (e) { if (e.code === 'EADDRINUSE' && port < want + 20) return start(port + 1); throw e; }
  };
  start(want).then(port => {
    const link = `http://127.0.0.1:${port}/?t=${c.session}`;
    console.log(`StaffPay license console\n  keys folder: ${keysDir}\n\n  Open: ${link}\n\n(Keep this window open; press Ctrl+C to stop. The link works only on this computer.)`);
    if (!argv.includes('--no-open')) exec(process.platform === 'win32' ? `start "" "${link}"` : process.platform === 'darwin' ? `open "${link}"` : `xdg-open "${link}"`, () => {});
  });
}
