const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const L = require('../lib/license');
const { createConsole } = require('../tools/license-console');
const issuer = require('../tools/issuer');

const PC = 'AAAA-BBBB-CCCC-DDDD-EEEE';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sp-console-'));
const der = (key, type) => key.export({ type, format: 'der' }).toString('base64');

// A keys folder, the real Worker code on an in-memory database, and a console wired to both.
async function setup({ connect = false } = {}) {
  const keysDir = tmp();
  const licPair = crypto.generateKeyPairSync('ed25519');
  const cloudPair = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(keysDir, 'license-private.pem'), licPair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const worker = (await import('../licensing-server/worker.mjs')).default;
  const { createD1 } = await import('../licensing-server/d1-shim.mjs');
  const env = { DB: createD1(), ADMIN_TOKEN: 'tok', CLOUD_PRIVATE_KEY: der(cloudPair.privateKey, 'pkcs8'), LICENSE_PUBLIC_KEY: der(licPair.publicKey, 'spki') };
  const workerFetch = async (url, init) => worker.fetch(new Request(url, init), env);
  const c = createConsole({ keysDir, fetchImpl: workerFetch, env: {} }); // never the developer's own STAFFPAY_ADMIN_* variables
  const port = await c.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, route, body, headers = {}) => {
    const res = await fetch(base + route, { method, headers: { Cookie: `console_session=${c.session}`, 'X-Console': '1', 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  if (connect) await call('POST', '/api/connect', { url: 'https://worker.test', token: 'tok' });
  const close = () => { c.server.close(); fs.rmSync(keysDir, { recursive: true, force: true }); };
  return { c, base, port, call, keysDir, env, worker, licPair, cloudPair, close };
}
const form = (extra = {}) => ({ customer: 'Sri Textiles', machine: PC, employees: 50, companies: 3, days: 365, ...extra });

test('the console only answers its own page: secret link, own Host, custom header, own origin', async () => {
  const t = await setup();
  try {
    const raw = (opts, body) => new Promise((resolve, reject) => { const r = http.request({ host: '127.0.0.1', port: t.port, ...opts }, res => { let d = ''; res.on('data', x => (d += x)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d })); }); r.on('error', reject); r.end(body); });
    assert.strictEqual((await raw({ path: '/' })).status, 403, 'no cookie');
    assert.strictEqual((await raw({ path: '/api/state' })).status, 403);
    assert.strictEqual((await raw({ path: '/?t=wrong' })).status, 403);
    const entry = await raw({ path: `/?t=${t.c.session}` });
    assert.strictEqual(entry.status, 302);
    assert.match(entry.headers['set-cookie'][0], /console_session=.+HttpOnly.+SameSite=Strict/);
    const cookie = `console_session=${t.c.session}`;
    assert.strictEqual((await raw({ path: '/', headers: { Cookie: cookie } })).status, 200);
    assert.match((await raw({ path: '/', headers: { Cookie: cookie } })).body, /StaffPay Licenses/);
    // A web page on another site (or a rebinding name) cannot use it, even with the cookie.
    assert.strictEqual((await raw({ path: '/api/state', headers: { Cookie: cookie, Host: 'evil.example' } })).status, 403);
    assert.strictEqual((await raw({ path: '/api/state', headers: { Cookie: cookie, Host: `evil.example:${t.port}` } })).status, 403);
    // Changes need the custom header and our own origin.
    assert.strictEqual((await raw({ method: 'POST', path: '/api/issue', headers: { Cookie: cookie, 'Content-Type': 'application/json' } }, '{}')).status, 403);
    assert.strictEqual((await raw({ method: 'POST', path: '/api/issue', headers: { Cookie: cookie, 'X-Console': '1', Origin: 'https://evil.example' } }, '{}')).status, 403);
    assert.strictEqual((await raw({ path: '/nothing', headers: { Cookie: cookie } })).status, 404);
    assert.strictEqual((await t.call('GET', '/api/state')).status, 200);
  } finally { t.close(); }
});

test('issuing: validates input, signs a key the app accepts, and keeps the history', async () => {
  const t = await setup();
  try {
    assert.deepStrictEqual((await t.call('GET', '/api/state')).body.licenses, []);
    for (const [bad, msg] of [[form({ customer: ' ' }), /customer name/], [form({ machine: 'nope' }), /computer code/], [form({ employees: 0 }), /Employees/], [form({ companies: '' }), /Companies is required/],
      [form({ companies: 0 }), /Companies must be/], [form({ days: 0 }), /Days/], [form({ id: 'has space' }), /license ID/]]) {
      const r = await t.call('POST', '/api/issue', bad);
      assert.strictEqual(r.status, 400);
      assert.match(r.body.error, msg);
    }
    assert.deepStrictEqual(issuer.readIssued(t.keysDir), [], 'nothing is logged for a refused request');

    const r = await t.call('POST', '/api/issue', form({ id: 'LIC-1', features: 'Bank transfer, Reports', note: 'invoice 42' }));
    assert.strictEqual(r.status, 200);
    const check = L.checkLicenseKey(r.body.key, { machine: PC, keys: { license: t.licPair.publicKey } });
    assert.ok(check.ok, 'the key verifies against the public key');
    assert.deepStrictEqual([check.license.max_employees, check.license.max_companies, check.license.features], [50, 3, ['Bank transfer', 'Reports']]);
    assert.strictEqual(r.body.published, false);
    const row = r.body.state.licenses[0];
    assert.deepStrictEqual([row.id, row.customer, row.note, row.local, row.registered, row.days_left > 360], ['LIC-1', 'Sri Textiles', 'invoice 42', true, false, true]);
    assert.strictEqual(r.body.state.can_issue, true);

    // Unlimited companies, and a trial extension (no limits, up to 90 days).
    const unl = (await t.call('POST', '/api/issue', form({ id: 'LIC-2', companies: 'unlimited' }))).body;
    assert.strictEqual(unl.license.max_companies, null);
    const tr = (await t.call('POST', '/api/issue', { customer: 'Prospect', machine: PC, trial: 7 })).body;
    assert.deepStrictEqual([tr.license.max_employees, tr.license.max_companies, tr.license.features], [9999, null, ['Trial extension']]);
    assert.strictEqual((await t.call('POST', '/api/issue', { customer: 'P', machine: PC, trial: 200 })).status, 400);

    // A renewal re-uses the ID: one row, two keys.
    await t.call('POST', '/api/issue', form({ id: 'LIC-1', employees: 80, days: 730 }));
    const st = (await t.call('GET', '/api/state')).body;
    assert.strictEqual(st.licenses.filter(l => l.id === 'LIC-1').length, 1);
    assert.strictEqual(st.licenses.find(l => l.id === 'LIC-1').max_employees, 80);
    const d = (await t.call('GET', '/api/licenses/LIC-1')).body;
    assert.strictEqual(d.history.length, 2);
    assert.strictEqual(d.history[0].max_employees, 80, 'newest first');
    assert.strictEqual(d.key, d.history[0].key);
    assert.strictEqual((await t.call('GET', '/api/licenses/NOPE')).status, 404);
    // Notes live on this computer and can be changed or cleared.
    assert.strictEqual((await t.call('POST', '/api/licenses/LIC-1/note', { note: 'renewed by phone' })).body.licenses.find(l => l.id === 'LIC-1').note, 'renewed by phone');
    assert.strictEqual((await t.call('POST', '/api/licenses/LIC-1/note', { note: '' })).body.licenses.find(l => l.id === 'LIC-1').note, '');
    // Without a Cloudflare connection the control actions are refused.
    assert.strictEqual((await t.call('POST', '/api/licenses/LIC-1/status', { status: 'suspended' })).status, 409);
    assert.strictEqual((await t.call('POST', '/api/sync', {})).status, 409);
  } finally { t.close(); }
});

test('connecting: the address and token are proven before anything is saved', async () => {
  const t = await setup();
  try {
    assert.strictEqual((await t.call('POST', '/api/connect', { url: 'not a url', token: 'x' })).status, 400);
    const wrong = await t.call('POST', '/api/connect', { url: 'https://worker.test', token: 'wrong' });
    assert.strictEqual(wrong.status, 401);
    assert.match(wrong.body.error, /admin token/);
    assert.ok(!fs.existsSync(path.join(t.keysDir, 'console.json')));
    const ok = await t.call('POST', '/api/connect', { url: 'https://worker.test/', token: 'tok' });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.body.connected, true);
    assert.strictEqual(ok.body.connection.url, 'https://worker.test');
    const file = path.join(t.keysDir, 'console.json');
    // Unix permission bits don't exist on Windows (access follows the user's profile folder there).
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o077, 0, 'the token file is readable by you only');
    assert.strictEqual((await t.call('POST', '/api/disconnect', {})).body.connected, false);
    assert.ok(!fs.existsSync(file));
  } finally { t.close(); }
});

test('with Cloudflare connected: register, see check-ins, suspend, reinstate, sync, remove', async () => {
  const t = await setup({ connect: true });
  try {
    const r = await t.call('POST', '/api/issue', form({ id: 'LIC-1', publish: true }));
    assert.strictEqual(r.body.published, true);
    let row = r.body.state.licenses[0];
    assert.deepStrictEqual([row.registered, row.status, row.unsynced], [true, 'active', false]);

    // The customer's app checks in (through the real Worker); the console shows who and how much.
    const nonce = crypto.randomBytes(16).toString('base64url');
    await t.worker.fetch(new Request('https://x/check', { method: 'POST', body: JSON.stringify({ v: 1, license_id: 'LIC-1', machine: '1111-2222-3333-4444-5555', version: '1.3.0', employees: 3, companies: 1, nonce }) }), t.env);
    await t.worker.fetch(new Request('https://x/check', { method: 'POST', body: JSON.stringify({ v: 1, license_id: 'LIC-1', machine: PC, version: '1.3.0', employees: 55, companies: 1, nonce }) }), t.env);
    row = (await t.call('GET', '/api/state')).body.licenses[0];
    assert.strictEqual(row.last_version, '1.3.0');
    assert.strictEqual(row.over_limit, true, '55 employees reported against a limit of 50');
    assert.strictEqual(row.other_computer, true, 'still flagged although the latest check-in came from the right computer');
    const d = (await t.call('GET', '/api/licenses/LIC-1')).body;
    assert.strictEqual(d.machines.length, 2);
    assert.strictEqual(d.recent.length, 2);

    // Suspend with a message, reinstate.
    const sus = await t.call('POST', '/api/licenses/LIC-1/status', { status: 'suspended', message: 'Payment overdue' });
    assert.deepStrictEqual([sus.body.licenses[0].status, sus.body.licenses[0].message, sus.body.summary.withdrawn], ['suspended', 'Payment overdue', 1]);
    assert.strictEqual((await t.call('POST', '/api/licenses/LIC-1/status', { status: 'banana' })).status, 400);
    const back = await t.call('POST', '/api/licenses/LIC-1/status', { status: 'active', message: 'ignored' });
    assert.deepStrictEqual([back.body.licenses[0].status, back.body.licenses[0].message], ['active', '']);

    // A newer key issued without registering is flagged until it is registered.
    const renewed = (await t.call('POST', '/api/issue', form({ id: 'LIC-1', employees: 80, days: 730, publish: false }))).body.state.licenses[0];
    assert.strictEqual(renewed.unsynced, true);
    assert.strictEqual((await t.call('POST', '/api/licenses/LIC-1/register', {})).body.licenses[0].unsynced, false);
    assert.strictEqual((await t.call('POST', '/api/licenses/NOPE/register', {})).status, 404);

    // Sync registers everything issued so far; removing from Cloudflare keeps the local history.
    await t.call('POST', '/api/issue', form({ id: 'LIC-2', customer: 'Second Co', publish: false }));
    assert.strictEqual((await t.call('GET', '/api/state')).body.summary.unregistered, 1);
    const sync = (await t.call('POST', '/api/sync', {})).body;
    assert.deepStrictEqual(sync.results.map(x => x.ok), [true, true]);
    assert.strictEqual(sync.state.summary.unregistered, 0);
    const del = (await t.call('DELETE', '/api/licenses/LIC-2')).body;
    const gone = del.licenses.find(l => l.id === 'LIC-2');
    assert.deepStrictEqual([gone.registered, gone.local], [false, true]);
  } finally { t.close(); }
});

test('a Cloudflare problem never hides your own records', async () => {
  const t = await setup();
  try {
    await t.call('POST', '/api/issue', form({ id: 'LIC-1' }));
    fs.writeFileSync(path.join(t.keysDir, 'console.json'), JSON.stringify({ url: 'https://worker.test', token: 'wrong-token' }));
    const st = (await t.call('GET', '/api/state')).body;
    assert.strictEqual(st.connected, false);
    assert.match(st.remote_error, /admin token/);
    assert.strictEqual(st.licenses.length, 1);
    // A license that exists only in Cloudflare (issued elsewhere) is listed too.
    fs.writeFileSync(path.join(t.keysDir, 'console.json'), JSON.stringify({ url: 'https://worker.test', token: 'tok' }));
    const other = issuer.issueLicense(form({ id: 'LIC-ELSEWHERE', customer: 'Remote Only' }), { keysDir: t.keysDir });
    fs.writeFileSync(path.join(t.keysDir, 'issued.log'), issuer.readIssued(t.keysDir).filter(e => e.id !== 'LIC-ELSEWHERE').map(e => JSON.stringify(e)).join('\n') + '\n');
    await t.call('POST', '/api/connect', { url: 'https://worker.test', token: 'tok' });
    await t.env.DB.prepare("INSERT INTO licenses (id, customer, machine, key, status) VALUES ('LIC-ELSEWHERE', 'Remote Only', ?, ?, 'active')").bind(PC, other.key).run();
    const row = (await t.call('GET', '/api/state')).body.licenses.find(l => l.id === 'LIC-ELSEWHERE');
    assert.deepStrictEqual([row.local, row.registered, row.customer], [false, true, 'Remote Only']);
    assert.strictEqual((await t.call('POST', '/api/licenses/LIC-ELSEWHERE/register', {})).status, 404, 'no key here to register');
  } finally { t.close(); }
});

test('without a signing key the console says so instead of issuing', async () => {
  const t = await setup();
  try {
    fs.rmSync(path.join(t.keysDir, 'license-private.pem'));
    assert.strictEqual((await t.call('GET', '/api/state')).body.can_issue, false);
    const r = await t.call('POST', '/api/issue', form());
    assert.strictEqual(r.status, 500);
    assert.match(r.body.error, /No signing key/);
  } finally { t.close(); }
});
