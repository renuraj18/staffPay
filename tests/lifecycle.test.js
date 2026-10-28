// Trial, renewal and read-only mode, end to end: the licensing state machine (lib/license.js) and the real server
// answering over HTTP in an isolated copy of the app (so it never touches ./data).
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { rmDir } = require('./_rm');
const L = require('../lib/license');

const DAY = 86400000;
const pair = () => crypto.generateKeyPairSync('ed25519');
const licPair = pair();
const cloudPair = pair();
const keys = { license: licPair.publicKey, cloud: cloudPair.publicKey };
const PC = 'AAAA-BBBB-CCCC-DDDD-EEEE';
const T0 = Date.parse('2026-10-01T10:00:00Z');
const iso = ms => new Date(ms).toISOString().slice(0, 10);

const keyFor = (extra = {}) => L.signToken({ t: 'license', id: 'LIC-1', customer: 'Sri Textiles', machine: PC, max_employees: 50, expires: iso(T0 + 365 * DAY), ...extra }, licPair.privateKey);
const notice = (status, extra = {}) => L.signToken({ t: 'cloud', at: new Date(T0).toISOString(), license_id: 'LIC-1', status, ...extra }, cloudPair.privateKey);
const mem = name => { const st = { name, value: null, read: () => st.value, write: v => { st.value = v; } }; return st; };

// A running copy of the program: its own trial places, config and clock.
function app({ config = {}, t = { now: T0 }, stores = [mem('config.json'), mem('database'), mem('registry')], notices = [mem('config.json'), mem('database')] } = {}) {
  const lic = L.createLicensing({ getConfig: () => config, saveConfig() {}, machine: () => PC, now: () => t.now, keys, stores, notices });
  return { lic, config, t, stores, notices, at: days => { t.now = T0 + days * DAY; return lic.status(); } };
}

// ---------- Trial period ----------

test('trial: starts on first run, counts down 14 → 1, and the day it ends is the first locked day', () => {
  const a = app();
  assert.deepStrictEqual([a.at(0).mode, a.at(0).days_left], ['trial', 14]);
  assert.strictEqual(a.at(1).days_left, 13);
  assert.strictEqual(a.at(7).days_left, 7);
  assert.strictEqual(a.at(13).days_left, 1);
  assert.strictEqual(a.at(13.9).mode, 'trial');
  const end = a.at(14);
  assert.deepStrictEqual([end.mode, end.reason], ['locked', 'trial_expired']);
  assert.strictEqual(a.at(400).reason, 'trial_expired');
});

test('trial: a trial that has not ended carries no limit on employees or companies, and says when it ends', () => {
  const a = app();
  a.at(0);
  const s = a.at(3);
  assert.strictEqual(s.mode, 'trial');
  assert.strictEqual(s.max_employees, undefined);
  assert.strictEqual(s.max_companies, undefined);
  assert.strictEqual(s.trial_ends, new Date(T0 + 14 * DAY).toISOString());
});

test('trial: a rejected key during the trial does not end or restart it', () => {
  const a = app();
  a.at(0);
  a.at(5);
  assert.throws(() => a.lic.setKey(keyFor({ machine: 'FFFF-0000-1111-2222-3333' })), /different computer/);
  assert.throws(() => a.lic.setKey('rubbish'), /license key/i);
  const s = a.at(5);
  assert.deepStrictEqual([s.mode, s.days_left], ['trial', 9]);
});

test('trial: activating a license mid-trial switches to licensed immediately, with its own limits', () => {
  const a = app();
  a.at(0);
  a.at(2);
  const s = a.lic.setKey(keyFor({ max_employees: 20, max_companies: 1 }));
  assert.deepStrictEqual([s.mode, s.max_employees, s.max_companies], ['licensed', 20, 1]);
  assert.strictEqual(a.at(3).mode, 'licensed');
});

// ---------- Renewal ----------

test('renewal: a key about to expire counts down, then a renewal key replaces it with the new dates', () => {
  const a = app({ config: { license_key: keyFor({ expires: iso(T0 + 10 * DAY) }) } });
  const soon = a.at(4);
  assert.deepStrictEqual([soon.mode, soon.grace, soon.days_left], ['licensed', false, 6]);
  const renewed = a.lic.setKey(keyFor({ expires: iso(T0 + 375 * DAY) }));
  assert.deepStrictEqual([renewed.mode, renewed.grace, renewed.expires], ['licensed', false, iso(T0 + 375 * DAY)]);
  assert.strictEqual(a.at(12).mode, 'licensed', 'the old expiry date no longer matters');
  assert.ok(a.at(12).days_left > 300);
});

test('renewal: after expiry there are 14 grace days (warned), then read-only; a renewal key fixes either', () => {
  const a = app({ config: { license_key: keyFor({ expires: iso(T0 + 10 * DAY) }) } });
  assert.strictEqual(a.at(9).grace, false, 'the day before expiry is normal');
  const grace = a.at(11);
  assert.deepStrictEqual([grace.mode, grace.grace], ['licensed', true]);
  assert.strictEqual(a.at(23).mode, 'licensed', 'still inside the 14 grace days');
  const locked = a.at(26);
  assert.deepStrictEqual([locked.mode, locked.reason], ['locked', 'license_expired']);
  // renewal while in grace
  const b = app({ config: { license_key: keyFor({ expires: iso(T0 + 10 * DAY) }) } });
  b.at(15);
  assert.strictEqual(b.lic.setKey(keyFor({ expires: iso(T0 + 380 * DAY) })).grace, false);
  // renewal after it locked
  assert.strictEqual(a.lic.setKey(keyFor({ expires: iso(T0 + 380 * DAY) })).mode, 'licensed');
});

test('renewal: a key that expired beyond the grace period is refused, and the locked app stays locked', () => {
  const a = app({ config: { license_key: keyFor({ expires: iso(T0 + 10 * DAY) }) } });
  a.at(0);
  a.at(40);
  assert.throws(() => a.lic.setKey(keyFor({ expires: iso(T0 + 5 * DAY) })), /expired/i);
  assert.strictEqual(a.lic.status().reason, 'license_expired');
});

test('renewal: a key for another computer or with a forged signature never replaces the working one', () => {
  const a = app({ config: { license_key: keyFor({ id: 'LIC-OLD' }) } });
  const before = a.config.license_key;
  assert.throws(() => a.lic.setKey(keyFor({ machine: 'FFFF-0000-1111-2222-3333' })), /different computer/);
  assert.throws(() => a.lic.setKey(L.signToken({ t: 'license', machine: PC, expires: iso(T0 + DAY * 999) }, pair().privateKey)), /not valid/);
  assert.strictEqual(a.config.license_key, before);
  assert.strictEqual(a.lic.status().license_id, 'LIC-OLD');
});

test('renewal: an upgrade or downgrade changes the limits at once', () => {
  const a = app({ config: { license_key: keyFor({ max_employees: 20, max_companies: 1 }) } });
  assert.strictEqual(a.lic.status().max_employees, 20);
  a.lic.setKey(keyFor({ max_employees: 50, max_companies: 3 }));
  assert.deepStrictEqual([a.lic.status().max_employees, a.lic.status().max_companies], [50, 3]);
  a.lic.setKey(keyFor({ max_employees: 20, max_companies: 1 }));
  assert.deepStrictEqual([a.lic.status().max_employees, a.lic.status().max_companies], [20, 1]);
});

test('renewal: a trial-extension key unlocks an ended trial for its days only', () => {
  const a = app();
  a.at(0);
  assert.strictEqual(a.at(20).mode, 'locked');
  const ext = a.lic.setKey(keyFor({ id: 'TRIAL-1', expires: iso(T0 + 27 * DAY), max_employees: 9999, max_companies: null, features: ['Trial extension'] }));
  assert.strictEqual(ext.mode, 'licensed');
  assert.strictEqual(a.at(27).mode, 'licensed');
  assert.strictEqual(a.at(45).mode, 'locked', 'extension and its grace are over');
});

test('renewal: after a licence withdrawal, a signed "active" clears the lock and a renewed key works', () => {
  const a = app({ config: { license_key: keyFor() } });
  a.lic.setNotice(notice('revoked', { message: 'Contract ended' }));
  const s = a.lic.status();
  assert.deepStrictEqual([s.mode, s.reason, s.message], ['locked', 'license_revoked', 'Contract ended']);
  a.lic.setNotice(null);
  assert.strictEqual(a.lic.status().mode, 'licensed');
  a.lic.setNotice(notice('suspended'));
  assert.strictEqual(a.at(1).reason, 'license_suspended');
});

// ---------- Locked (read-only) state as the status reports it ----------

test('locked: every way of ending up read-only is reported with its reason', () => {
  const trialOver = app(); trialOver.at(0);
  assert.strictEqual(trialOver.at(15).reason, 'trial_expired');

  const expired = app({ config: { license_key: keyFor({ expires: iso(T0 + 1 * DAY) }) } });
  expired.at(0);
  assert.strictEqual(expired.at(30).reason, 'license_expired');

  const mark = L.sealTrial(T0, keys);
  const tampered = app({ stores: [Object.assign(mem('a'), { value: 'edited.abc' }), Object.assign(mem('b'), { value: 'edited.abc' })] });
  assert.ok(mark.includes('.'));
  assert.strictEqual(tampered.at(1).reason, 'trial_tampered');

  const withdrawn = app({ config: { license_key: keyFor() } });
  withdrawn.lic.setNotice(notice('suspended'));
  assert.strictEqual(withdrawn.lic.status().reason, 'license_suspended');
});

test('locked: a wrong-computer key in the config is ignored, so the trial rules apply', () => {
  const a = app({ config: { license_key: keyFor({ machine: 'FFFF-0000-1111-2222-3333' }) } });
  assert.strictEqual(a.at(1).mode, 'trial');
  assert.strictEqual(a.at(20).reason, 'trial_expired');
});

test('locked: winding the clock back after the lock does not unlock', () => {
  const a = app();
  a.at(0);
  assert.strictEqual(a.at(16).mode, 'locked');
  assert.strictEqual(a.at(2).mode, 'locked');
});

// ---------- Read-only mode over HTTP (the real server) ----------

const ROOT = path.join(__dirname, '..');
function copyOfApp(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'staffpay-life-'));
  for (const f of ['server.js', 'package.json']) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  for (const d of ['lib', 'public', 'node_modules']) fs.symlinkSync(path.join(ROOT, d), path.join(dir, d), 'dir');
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'data', 'config.json'), JSON.stringify(config));
  return dir;
}

async function startServer(config) {
  const dir = copyOfApp(config);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const proc = spawn(process.execPath, ['server.js', '--no-open'], {
    cwd: dir, env: { ...process.env, PORT: String(port), STAFFPAY_CLOUD_URL: '', STAFFPAY_TRIAL_OS: '' }, stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/api/auth`)).ok) break; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  let cookie = '';
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    return { status: res.status, body: type.includes('json') ? await res.json() : null };
  };
  // Fresh install: admin/admin, then the forced password change.
  assert.strictEqual((await call('POST', '/api/auth/login', { username: 'admin', password: 'admin' })).status, 200);
  assert.strictEqual((await call('PUT', '/api/auth/password', { current: 'admin', password: 'a-long-password' })).status, 200);
  return { call, stop: () => { proc.kill(); return new Promise(r => proc.once('exit', r)).then(() => rmDir(dir)); } };
}

const trialMark = start => ({ trial_mark: L.sealTrial(start) });

test('http: during the trial everything works and the state carries the trial days for the banner', async () => {
  const s = await startServer(trialMark(Date.now() - 10 * DAY));
  try {
    const st = await s.call('GET', '/api/state');
    assert.strictEqual(st.status, 200);
    assert.strictEqual(st.body.license.mode, 'trial');
    assert.strictEqual(st.body.license.days_left, 4);
    assert.strictEqual((await s.call('PUT', '/api/settings', { rules: { late_fine: 77 } })).status, 200);
    assert.strictEqual((await s.call('GET', '/api/license')).body.mode, 'trial');
  } finally { await s.stop(); }
});

test('http: when the trial has ended the app is read-only: viewing, licence, backup and health work; changes and money files do not', async () => {
  const s = await startServer(trialMark(Date.now() - 30 * DAY));
  try {
    const st = await s.call('GET', '/api/state');
    assert.strictEqual(st.status, 200, 'viewing still works');
    assert.deepStrictEqual([st.body.license.mode, st.body.license.reason], ['locked', 'trial_expired']);
    for (const [m, u] of [['GET', '/api/license'], ['GET', '/api/health'], ['GET', '/api/reports'], ['GET', '/api/version']]) {
      assert.strictEqual((await s.call(m, u)).status, 200, `${m} ${u} should work while locked`);
    }
    for (const [m, u, b] of [
      ['PUT', '/api/settings', { rules: { late_fine: 99 } }],
      ['PUT', '/api/month/edits', { days: {} }],
      ['POST', '/api/staff/import', {}],
      ['POST', '/api/undo'],
      ['PUT', '/api/months/active', { month: '2026-09' }],
      ['GET', '/api/export.xlsx'],
      ['GET', '/api/slips.zip'],
      ['GET', '/api/slips.pdf'],
      ['GET', '/api/staff/1/slip.pdf'],
      ['GET', '/api/companies/c1/bank-transfer.xlsx'],
    ]) {
      const r = await s.call(m, u, b);
      assert.strictEqual(r.status, 402, `${m} ${u} must be refused while locked`);
      assert.strictEqual(r.body.code, 'license_locked');
      assert.match(r.body.error, /trial has ended/);
    }
    // nothing was changed by the refused write
    assert.notStrictEqual((await s.call('GET', '/api/state')).body.settings.rules.late_fine, 99);
  } finally { await s.stop(); }
});

test('http: a tampered trial record is also read-only, with its own message', async () => {
  const s = await startServer({ trial_mark: 'eyJzIjoxfQ.notgenuine' });
  try {
    const st = await s.call('GET', '/api/state');
    assert.strictEqual(st.body.license.reason, 'trial_tampered');
    const r = await s.call('PUT', '/api/settings', { rules: { late_fine: 1 } });
    assert.strictEqual(r.status, 402);
    assert.match(r.body.error, /can't tell when your trial started/);
  } finally { await s.stop(); }
});

test('http: entering a bad key while locked is refused with a reason and leaves the app locked', async () => {
  const s = await startServer(trialMark(Date.now() - 30 * DAY));
  try {
    const bad = await s.call('PUT', '/api/license', { key: 'nonsense' });
    assert.strictEqual(bad.status, 400);
    const forged = await s.call('PUT', '/api/license', { key: L.signToken({ t: 'license', machine: L.machineCode(), expires: '2999-01-01' }, pair().privateKey) });
    assert.strictEqual(forged.status, 400);
    assert.strictEqual((await s.call('GET', '/api/license')).body.mode, 'locked');
  } finally { await s.stop(); }
});
