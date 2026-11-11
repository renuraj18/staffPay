const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const L = require('../lib/license');
const C = require('../lib/cloud');

const pair = () => crypto.generateKeyPairSync('ed25519');
const licPair = pair();
const cloudPair = pair();
const keys = { license: licPair.publicKey, cloud: cloudPair.publicKey };
const PC = 'AAAA-BBBB-CCCC-DDDD-EEEE';
const T0 = Date.parse('2026-10-01T10:00:00Z');
const DAY = 86400000;

const makeKey = (extra = {}) => L.signToken({
  t: 'license', id: 'LIC-1', customer: 'Sri Textiles', machine: PC, max_employees: 50, max_companies: 2, issued: '2026-10-01', expires: '2027-10-01', features: [], ...extra,
}, licPair.privateKey);
const der = (key, type) => key.export({ type, format: 'der' }).toString('base64');

async function setup() {
  const worker = (await import('../licensing-server/worker.mjs')).default;
  const { createD1 } = await import('../licensing-server/d1-shim.mjs');
  const env = {
    DB: createD1(), ADMIN_TOKEN: 'admin-secret',
    CLOUD_PRIVATE_KEY: der(cloudPair.privateKey, 'pkcs8'),
    LICENSE_PUBLIC_KEY: der(licPair.publicKey, 'spki'),
  };
  const call = (method, path, body, token = 'admin-secret') => worker.fetch(new Request(`https://x${path}`, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), 'CF-Connecting-IP': '1.2.3.4' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  const admin = async (method, path, body) => { const r = await call(method, path, body); return { status: r.status, body: await r.json() }; };
  // What the app's cloud client sends, answered by the real Worker code (no network).
  const fetchImpl = async (url, init) => worker.fetch(new Request(url, init), env);
  return { worker, env, call, admin, fetchImpl };
}
const checkBody = (extra = {}) => ({ v: 1, license_id: 'LIC-1', machine: PC, version: '1.3.0', employees: 12, companies: 1, nonce: crypto.randomBytes(16).toString('base64url'), key_hash: C.keyHash(makeKey()), ...extra });

test('the Worker admin API needs the token, and only accepts keys made with your signing key', async () => {
  const { admin, call, env } = await setup();
  assert.strictEqual((await call('GET', '/admin/licenses', undefined, null)).status, 401);
  assert.strictEqual((await call('GET', '/admin/licenses', undefined, 'wrong')).status, 401);
  assert.strictEqual((await admin('POST', '/admin/licenses', { key: 'garbage' })).status, 400);
  const foreign = L.signToken({ t: 'license', id: 'LIC-9', machine: PC }, pair().privateKey);
  assert.strictEqual((await admin('POST', '/admin/licenses', { key: foreign })).status, 400);
  const ok = await admin('POST', '/admin/licenses', { key: makeKey() });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.body.license.customer, 'Sri Textiles');
  assert.strictEqual(ok.body.license.max_companies, 2);
  assert.strictEqual(ok.body.license.status, 'active');
  assert.ok(!('key' in ok.body.license), 'the key itself is not echoed back in listings');
  assert.strictEqual((await admin('GET', '/admin/licenses')).body.licenses.length, 1);
  // With no ADMIN_TOKEN configured nothing gets in.
  env.ADMIN_TOKEN = '';
  assert.strictEqual((await call('GET', '/admin/licenses', undefined, '')).status, 401);
});

test('check-in: unknown, active, suspended and revoked licenses get signed answers the app accepts', async () => {
  const { admin, call } = await setup();
  const ask = async body => { const r = await call('POST', '/check', body, null); return { status: r.status, body: await r.json() }; };

  let b = checkBody();
  let r = await ask(b);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(C.verifyReply(r.body.reply, { nonce: b.nonce, licenseId: 'LIC-1', keys }).status, 'unknown');

  await admin('POST', '/admin/licenses', { key: makeKey() });
  b = checkBody();
  let p = C.verifyReply((await ask(b)).body.reply, { nonce: b.nonce, licenseId: 'LIC-1', keys });
  assert.strictEqual(p.status, 'active');
  assert.strictEqual(p.key, undefined, 'the app already holds the latest key');
  assert.ok(Math.abs(Date.parse(p.at) - Date.now()) < 5000);

  await admin('POST', '/admin/licenses/LIC-1/status', { status: 'suspended', message: 'Payment overdue' });
  b = checkBody();
  p = C.verifyReply((await ask(b)).body.reply, { nonce: b.nonce, licenseId: 'LIC-1', keys });
  assert.deepStrictEqual([p.status, p.message, p.key], ['suspended', 'Payment overdue', undefined]);

  await admin('POST', '/admin/licenses/LIC-1/status', { status: 'revoked' });
  b = checkBody();
  assert.strictEqual(C.verifyReply((await ask(b)).body.reply, { nonce: b.nonce, licenseId: 'LIC-1', keys }).status, 'revoked');

  assert.strictEqual((await admin('POST', '/admin/licenses/LIC-1/status', { status: 'banana' })).status, 400);
  await admin('POST', '/admin/licenses/LIC-1/status', { status: 'active' });
  b = checkBody();
  p = C.verifyReply((await ask(b)).body.reply, { nonce: b.nonce, licenseId: 'LIC-1', keys });
  assert.deepStrictEqual([p.status, p.message], ['active', undefined]);
});

test('a renewed key is delivered to an app that holds an older one, and only then', async () => {
  const { admin, call } = await setup();
  await admin('POST', '/admin/licenses', { key: makeKey() });
  // You issue a bigger key under the same ID and register it.
  const renewed = makeKey({ max_employees: 80, expires: '2028-10-01', issued: '2026-11-01' });
  await admin('POST', '/admin/licenses', { key: renewed });
  const old = checkBody();
  const r = await (await call('POST', '/check', old, null)).json();
  const p = C.verifyReply(r.reply, { nonce: old.nonce, licenseId: 'LIC-1', keys });
  assert.strictEqual(p.key, renewed);
  // An app that already has it is not sent it again.
  const current = checkBody({ key_hash: C.keyHash(renewed) });
  const r2 = await (await call('POST', '/check', current, null)).json();
  assert.strictEqual(C.verifyReply(r2.reply, { nonce: current.nonce, licenseId: 'LIC-1', keys }).key, undefined);
  // Registering the renewal did not un-suspend a suspended license.
  await admin('POST', '/admin/licenses/LIC-1/status', { status: 'suspended' });
  await admin('POST', '/admin/licenses', { key: makeKey({ issued: '2026-12-01' }) });
  assert.strictEqual((await admin('GET', '/admin/licenses/LIC-1')).body.license.status, 'suspended');
  // A suspended license gets no key at all.
  const b = checkBody({ key_hash: 'a'.repeat(64) });
  assert.strictEqual(C.verifyReply((await (await call('POST', '/check', b, null)).json()).reply, { nonce: b.nonce, licenseId: 'LIC-1', keys }).key, undefined);
});

test('the Worker records who checks in, flags a different computer, and rejects malformed requests', async () => {
  const { admin, call, env } = await setup();
  await admin('POST', '/admin/licenses', { key: makeKey() });
  await call('POST', '/check', checkBody(), null);
  await call('POST', '/check', checkBody({ machine: '1111-2222-3333-4444-5555', employees: 30 }), null);
  const d = (await admin('GET', '/admin/licenses/LIC-1')).body;
  assert.strictEqual(d.machines.length, 2);
  assert.strictEqual(d.machines.find(m => m.machine === PC).is_licensed_machine, true);
  assert.strictEqual(d.machines.find(m => m.machine === '1111-2222-3333-4444-5555').is_licensed_machine, false);
  assert.strictEqual(d.license.last_employees, 30);
  assert.strictEqual(d.recent.length, 2);
  assert.strictEqual(d.recent[0].ip, '1.2.3.4');
  for (const bad of [{ v: 2 }, { ...checkBody(), license_id: 'a b' }, { ...checkBody(), nonce: 'short' }, { ...checkBody(), machine: 'nope' }, {}]) {
    assert.strictEqual((await call('POST', '/check', bad, null)).status, 400, JSON.stringify(bad).slice(0, 50));
  }
  assert.strictEqual((await call('POST', '/check', undefined, null)).status, 400);
  assert.strictEqual((await call('GET', '/nothing', undefined, null)).status, 404);
  assert.strictEqual((await (await call('GET', '/', undefined, null)).json()).ok, true);
  // Old check-ins are cleaned up; the licenses stay.
  await env.DB.prepare('UPDATE checkins SET at = ?').bind(Date.now() - 400 * DAY).run();
  await (await import('../licensing-server/worker.mjs')).default.scheduled({}, env);
  assert.strictEqual((await admin('GET', '/admin/licenses/LIC-1')).body.recent.length, 0);
  assert.strictEqual((await admin('DELETE', '/admin/licenses/LIC-1')).status, 200);
  assert.strictEqual((await admin('GET', '/admin/licenses/LIC-1')).status, 404);
});

test('the app rejects replies that are forged, replayed, for another license, or not from your Worker', async () => {
  const { call, admin } = await setup();
  await admin('POST', '/admin/licenses', { key: makeKey() });
  const b = checkBody();
  const real = (await (await call('POST', '/check', b, null)).json()).reply;
  assert.strictEqual(C.verifyReply(real, { nonce: b.nonce, licenseId: 'LIC-1', keys }).status, 'active');
  assert.throws(() => C.verifyReply(real, { nonce: 'a-different-nonce-value', licenseId: 'LIC-1', keys }), /does not answer this request/); // replay
  assert.throws(() => C.verifyReply(real, { nonce: b.nonce, licenseId: 'LIC-2', keys }), /another license/);
  const [body, sig] = real.split('.');
  const edited = JSON.parse(Buffer.from(body, 'base64url'));
  edited.status = 'revoked';
  assert.throws(() => C.verifyReply(`${Buffer.from(JSON.stringify(edited)).toString('base64url')}.${sig}`, { nonce: b.nonce, licenseId: 'LIC-1', keys }), /not signed/);
  const fake = L.signToken({ t: 'cloud', nonce: b.nonce, at: new Date().toISOString(), license_id: 'LIC-1', status: 'revoked' }, pair().privateKey);
  assert.throws(() => C.verifyReply(fake, { nonce: b.nonce, licenseId: 'LIC-1', keys }), /not signed/);
  const weird = L.signToken({ t: 'cloud', nonce: b.nonce, at: new Date().toISOString(), license_id: 'LIC-1', status: 'banana' }, cloudPair.privateKey);
  assert.throws(() => C.verifyReply(weird, { nonce: b.nonce, licenseId: 'LIC-1', keys }), /unknown status/);
  const notCloud = L.signToken({ t: 'license', nonce: b.nonce, license_id: 'LIC-1' }, cloudPair.privateKey);
  assert.throws(() => C.verifyReply(notCloud, { nonce: b.nonce, licenseId: 'LIC-1', keys }), /Unexpected reply/);
  // A build without the Worker's key never trusts a reply.
  assert.throws(() => C.verifyReply(real, { nonce: b.nonce, licenseId: 'LIC-1', keys: { license: licPair.publicKey, cloud: '' } }), /not set up/);
});

test('checkIn: works against the Worker, treats no connection as normal, and rejects bad answers', async () => {
  const { fetchImpl, admin } = await setup();
  await admin('POST', '/admin/licenses', { key: makeKey() });
  const base = { url: 'https://license.example', license: { id: 'LIC-1' }, key: makeKey(), machine: PC, version: '1.3.0', employees: 5, companies: 1, keys, fetchImpl };
  const ok = await C.checkIn(base);
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.reply.status, 'active');
  assert.ok(ok.token);
  const offline = await C.checkIn({ ...base, fetchImpl: async () => { throw new Error('ENOTFOUND'); } });
  assert.deepStrictEqual([offline.ok, offline.offline], [false, true]);
  const html = await C.checkIn({ ...base, fetchImpl: async () => new Response('<html>captive portal</html>', { status: 200 }) });
  assert.strictEqual(html.ok, false);
  assert.strictEqual((await C.checkIn({ ...base, fetchImpl: async () => new Response(JSON.stringify({ error: 'down' }), { status: 503 }) })).message, 'down');
  // A server (or a machine in the middle) that answers with a reply for some earlier request.
  const stale = (await (await fetchImpl('https://x/check', { method: 'POST', body: JSON.stringify(checkBody()) })).json());
  const replay = await C.checkIn({ ...base, fetchImpl: async () => new Response(JSON.stringify(stale), { status: 200 }) });
  assert.strictEqual(replay.ok, false);
  assert.match(replay.message, /does not answer this request/);
  assert.strictEqual(C.keyHash(' abc \n'), C.keyHash('abc'));
});

const mem = name => { const st = { name, value: null, read: () => st.value, write: v => { st.value = v; } }; return st; };
const notice = (status, extra = {}) => L.signToken({ t: 'cloud', nonce: 'n'.repeat(16), at: new Date(T0).toISOString(), license_id: 'LIC-1', status, ...extra }, cloudPair.privateKey);

test('a withdrawal notice locks the license, survives deleting one copy, and a later "active" clears it', () => {
  const places = [mem('config.json'), mem('database')];
  let now = T0;
  const config = { license_key: makeKey() };
  const lic = L.createLicensing({ getConfig: () => config, saveConfig() {}, machine: () => PC, now: () => now, keys, stores: [mem('a'), mem('b')], notices: places });
  assert.strictEqual(lic.status().mode, 'licensed');
  assert.strictEqual(lic.currentLicense().id, 'LIC-1');

  lic.setNotice(notice('suspended', { message: 'Payment overdue' }));
  let s = lic.status();
  assert.deepStrictEqual([s.mode, s.reason, s.message], ['locked', 'license_suspended', 'Payment overdue']);
  assert.strictEqual(s.customer, 'Sri Textiles', 'still shows whose license it is');
  assert.strictEqual(lic.currentLicense().id, 'LIC-1', 'the cloud check can still find the license to ask about it');

  // Someone deletes the config.json copy: the database copy still applies and the other place is repaired.
  places[0].value = null;
  now += 2 * 60 * 1000;
  assert.strictEqual(lic.status().reason, 'license_suspended');
  assert.ok(places[0].value, 'repaired');

  lic.setNotice(notice('revoked'));
  now += 2 * 60 * 1000;
  assert.strictEqual(lic.status().reason, 'license_revoked');

  lic.setNotice(null);
  assert.strictEqual(lic.status().mode, 'licensed');
  assert.deepStrictEqual(places.map(p => p.value), [null, null]);
});

test('notices that are forged, for another license, or an "active" answer never lock anything', () => {
  const stores = [mem('config.json'), mem('database')];
  const check = token => { stores[0].value = token; stores[1].value = null; return L.resolveNotice(stores, 'LIC-1', { keys }); };
  assert.strictEqual(check(notice('suspended')).status, 'suspended');
  assert.strictEqual(check(notice('active')), null);
  assert.strictEqual(check(L.signToken({ t: 'cloud', at: new Date().toISOString(), license_id: 'LIC-1', status: 'revoked' }, pair().privateKey)), null);
  assert.strictEqual(check('garbage'), null);
  assert.strictEqual(L.resolveNotice([{ name: 'x', read: () => notice('revoked', { license_id: 'LIC-2' }) }], 'LIC-1', { keys }), null);
  assert.strictEqual(L.resolveNotice([{ name: 'x', read() { throw new Error('nope'); } }], 'LIC-1', { keys }), null);
  assert.strictEqual(L.resolveNotice([{ name: 'x', read: () => notice('revoked') }], 'LIC-1', { keys: { license: licPair.publicKey, cloud: '' } }), null);
  // The newest of several wins.
  const newer = L.signToken({ t: 'cloud', at: new Date(T0 + DAY).toISOString(), license_id: 'LIC-1', status: 'revoked', message: 'newer' }, cloudPair.privateKey);
  stores[0].value = notice('suspended'); stores[1].value = newer;
  assert.strictEqual(L.resolveNotice(stores, 'LIC-1', { keys }).message, 'newer');
  assert.strictEqual(stores[0].value, newer, 'the older copy was replaced');
});

test('before its secrets are uploaded the Worker says so plainly instead of failing', async () => {
  const { worker, env } = await setup();
  const noSecret = { ...env, CLOUD_PRIVATE_KEY: undefined };
  const r = await worker.fetch(new Request('https://x/check', { method: 'POST', body: JSON.stringify(checkBody()) }), noSecret);
  assert.strictEqual(r.status, 503);
  assert.match((await r.json()).error, /not configured yet/);
  // The rest of the service still behaves: the root answers and the admin API still refuses strangers.
  assert.strictEqual((await worker.fetch(new Request('https://x/'), noSecret)).status, 200);
  assert.strictEqual((await worker.fetch(new Request('https://x/admin/licenses'), { ...noSecret, ADMIN_TOKEN: undefined })).status, 401);
});

test('the hosted console: page is served, issuing needs the signing secret, a renewal keeps the license id', async () => {
  const { worker, env, call, admin } = await setup();
  const page = await worker.fetch(new Request('https://x/admin'), env);
  assert.strictEqual(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(await page.text(), /StaffPay Licenses/);
  assert.strictEqual((await call('POST', '/admin/issue', {}, null)).status, 401);
  assert.strictEqual((await admin('GET', '/admin/config')).body.can_issue, false);
  assert.strictEqual((await admin('POST', '/admin/issue', { customer: 'A', machine: PC, employees: 5, companies: 1 })).status, 503);

  env.LICENSE_PRIVATE_KEY = der(licPair.privateKey, 'pkcs8');
  assert.strictEqual((await admin('GET', '/admin/config')).body.can_issue, true);
  assert.strictEqual((await admin('POST', '/admin/issue', { customer: 'A', machine: PC, employees: 5 })).status, 400, 'companies is required');
  const made = await admin('POST', '/admin/issue', { customer: 'Sri Textiles', machine: PC, employees: 5, companies: 'unlimited', days: 30 });
  assert.strictEqual(made.status, 200);
  const checked = L.openToken(made.body.key, licPair.publicKey).payload;
  assert.strictEqual(checked.customer, 'Sri Textiles');
  assert.strictEqual(checked.max_companies, null);
  const id = made.body.license.id;
  const detail = await admin('GET', `/admin/licenses/${id}`);
  assert.strictEqual(detail.body.key, made.body.key);
  const renewed = await admin('POST', '/admin/issue', { id, customer: 'Sri Textiles', machine: PC, employees: 9, companies: 2, days: 365 });
  assert.strictEqual(renewed.body.license.id, id);
  assert.strictEqual((await admin('GET', '/admin/licenses')).body.licenses.length, 1);
  assert.strictEqual((await admin('GET', `/admin/licenses/${id}`)).body.license.max_employees, 9);
});
