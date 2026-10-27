const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const L = require('../lib/license');

const DAY = 86400000;
const pair = () => crypto.generateKeyPairSync('ed25519');
const licPair = pair();
const keys = { license: licPair.publicKey };
const PC = 'AAAA-BBBB-CCCC-DDDD-EEEE';
const OTHER = 'FFFF-0000-1111-2222-3333';
const T0 = Date.parse('2026-10-01T10:00:00Z');

const licenseKey = (extra = {}) => L.signToken({
  t: 'license', id: 'LIC-1', customer: 'Sri Textiles', machine: PC, max_employees: 50, expires: '2027-10-01', ...extra,
}, licPair.privateKey);
const licStatus = (over = {}) => ({ mode: 'licensed', license_id: 'LIC-1', customer: 'Sri Textiles', max_employees: 50, issued: '2026-10-01', expires: '2027-10-01', ...over });

// A place the trial record can live, in memory.
const mem = (name, initial = null) => { const st = { name, value: initial, reads: 0, writes: 0, read() { st.reads++; return st.value; }, write(v) { st.writes++; st.value = v; } }; return st; };

test('machine code is stable, grouped and hides the raw ID', () => {
  const a = L.machineCodeFrom('uuid-1');
  assert.match(a, /^[0-9A-F]{4}(-[0-9A-F]{4}){4}$/);
  assert.strictEqual(a, L.machineCodeFrom('uuid-1'));
  assert.notStrictEqual(a, L.machineCodeFrom('uuid-2'));
  assert.ok(!a.includes('uuid'));
});

test('a license key works on the computer it was made for and nowhere else', () => {
  const key = licenseKey();
  const ok = L.checkLicenseKey(key, { machine: PC, now: T0, keys });
  assert.ok(ok.ok);
  assert.strictEqual(ok.license.max_employees, 50);
  assert.ok(L.checkLicenseKey(key, { machine: PC.toLowerCase().replace(/-/g, ''), now: T0, keys }).ok);
  const wrong = L.checkLicenseKey(key, { machine: OTHER, now: T0, keys });
  assert.strictEqual(wrong.ok, false);
  assert.strictEqual(wrong.reason, 'wrong_machine');
});

test('keys survive copy & paste whitespace but not tampering or a foreign signature', () => {
  const key = licenseKey();
  assert.ok(L.checkLicenseKey(`  ${key.slice(0, 40)}\n${key.slice(40)} \n`, { machine: PC, now: T0, keys }).ok);
  const [body, sig] = key.split('.');
  const edited = JSON.parse(Buffer.from(body, 'base64url'));
  edited.max_employees = 5000;
  const forged = `${Buffer.from(JSON.stringify(edited)).toString('base64url')}.${sig}`;
  assert.strictEqual(L.checkLicenseKey(forged, { machine: PC, now: T0, keys }).reason, 'bad_signature');
  const rogue = L.signToken({ t: 'license', machine: PC, max_employees: 99 }, pair().privateKey);
  assert.strictEqual(L.checkLicenseKey(rogue, { machine: PC, now: T0, keys }).reason, 'bad_signature');
  assert.strictEqual(L.checkLicenseKey('hello', { machine: PC, now: T0, keys }).reason, 'invalid');
  assert.strictEqual(L.checkLicenseKey('', { machine: PC, now: T0, keys }).reason, 'invalid');
  // Only a license payload counts as a license.
  assert.strictEqual(L.checkLicenseKey(L.signToken({ t: 'other', machine: PC }, licPair.privateKey), { machine: PC, now: T0, keys }).ok, false);
});

test('licensed: limits, expiry and the grace period', () => {
  const cfg = { license_key: licenseKey({ expires: '2026-10-10' }) };
  const at = d => L.evaluate(cfg, { machine: PC, now: Date.parse(d), keys });
  const live = at('2026-10-05');
  assert.strictEqual(live.mode, 'licensed');
  assert.strictEqual(live.max_employees, 50);
  assert.strictEqual(live.license_id, 'LIC-1');
  assert.strictEqual(live.customer, 'Sri Textiles');
  assert.strictEqual(live.grace, false);
  const grace = at('2026-10-15');
  assert.strictEqual(grace.mode, 'licensed');
  assert.strictEqual(grace.grace, true);
  const after = at('2026-11-01');
  assert.strictEqual(after.mode, 'locked');
  assert.strictEqual(after.reason, 'license_expired');
});

test('a license copied to another computer does not unlock it', () => {
  const s = L.evaluate({ license_key: licenseKey() }, { machine: OTHER, now: T0, keys, trial: { start: T0 - 30 * DAY } });
  assert.strictEqual(s.mode, 'locked');
  assert.strictEqual(s.license_problem.reason, 'wrong_machine');
});

test('a key can carry a company limit; keys without one mean unlimited, and the limit is part of the signature', () => {
  assert.strictEqual(L.evaluate({ license_key: licenseKey({ max_companies: 3 }) }, { machine: PC, now: T0, keys }).max_companies, 3);
  assert.strictEqual(L.evaluate({ license_key: licenseKey() }, { machine: PC, now: T0, keys }).max_companies, null);
  const key = licenseKey({ max_companies: 1 });
  const [body, sig] = key.split('.');
  const edited = JSON.parse(Buffer.from(body, 'base64url'));
  edited.max_companies = 99;
  const forged = `${Buffer.from(JSON.stringify(edited)).toString('base64url')}.${sig}`;
  assert.strictEqual(L.checkLicenseKey(forged, { machine: PC, now: T0, keys }).reason, 'bad_signature');
});

// ---------- The offline trial ----------

test('the trial record is sealed: editing the date, or making one up, is detected', () => {
  const mark = L.sealTrial(T0, keys);
  assert.strictEqual(L.openTrialMark(mark, keys), T0);
  assert.strictEqual(L.openTrialMark(`  ${mark}\n`, keys), T0);
  // Move the start date forward to get more days.
  const [body, mac] = mark.split('.');
  const later = Buffer.from(JSON.stringify({ s: T0 + 30 * DAY })).toString('base64url');
  assert.strictEqual(L.openTrialMark(`${later}.${mac}`, keys), null);
  assert.strictEqual(L.openTrialMark(`${body}.${'0'.repeat(64)}`, keys), null);
  assert.strictEqual(L.openTrialMark('rubbish', keys), null);
  assert.strictEqual(L.openTrialMark('', keys), null);
  assert.strictEqual(L.openTrialMark(null, keys), null);
  // A record made with another build's secret does not open here.
  assert.strictEqual(L.openTrialMark(L.sealTrial(T0, { license: 'another key' }), keys), null);
});

test('first run writes the start to every place; later runs keep it', () => {
  const stores = [mem('config.json'), mem('database'), mem('registry')];
  const first = L.resolveTrial(stores, { now: T0, keys });
  assert.strictEqual(first.start, T0);
  assert.strictEqual(first.fresh, true);
  assert.ok(stores.every(s => L.openTrialMark(s.value, keys) === T0));
  const later = L.resolveTrial(stores, { now: T0 + 5 * DAY, keys });
  assert.strictEqual(later.start, T0);
  assert.strictEqual(later.fresh, false);
  assert.deepStrictEqual(later.repaired, []);
});

test('deleting the record from some places does not restart the trial: the others restore it', () => {
  const stores = [mem('config.json'), mem('database'), mem('registry')];
  L.resolveTrial(stores, { now: T0, keys });
  // Delete config.json (a "clean reinstall" that keeps the data and registry).
  stores[0].value = null;
  let r = L.resolveTrial(stores, { now: T0 + 9 * DAY, keys });
  assert.strictEqual(r.start, T0);
  assert.deepStrictEqual(r.repaired, ['config.json']);
  assert.strictEqual(L.openTrialMark(stores[0].value, keys), T0);
  // Delete two of the three.
  stores[0].value = null; stores[2].value = null;
  r = L.resolveTrial(stores, { now: T0 + 9 * DAY, keys });
  assert.strictEqual(r.start, T0);
  assert.deepStrictEqual(r.repaired.sort(), ['config.json', 'registry']);
});

test('the earliest genuine record wins; an edited one is overwritten', () => {
  const stores = [mem('config.json', L.sealTrial(T0 + 10 * DAY, keys)), mem('database', L.sealTrial(T0, keys)), mem('registry', 'edited-by-hand.abc')];
  const r = L.resolveTrial(stores, { now: T0 + 12 * DAY, keys });
  assert.strictEqual(r.start, T0);
  assert.strictEqual(r.tampered, false);
  assert.ok(stores.every(s => L.openTrialMark(s.value, keys) === T0));
});

test('when no record is genuine the trial start is unknown (tampered), not restarted', () => {
  const stores = [mem('config.json', 'junk.1'), mem('database'), mem('registry', 'other.2')];
  const r = L.resolveTrial(stores, { now: T0, keys });
  assert.strictEqual(r.tampered, true);
  assert.strictEqual(r.start, null);
  assert.strictEqual(stores[1].value, null, 'nothing was written over the evidence');
});

test('a place that cannot be read or written is skipped', () => {
  const broken = { name: 'registry', read() { throw new Error('denied'); }, write() { throw new Error('denied'); } };
  const stores = [mem('config.json'), mem('database'), broken];
  const r = L.resolveTrial(stores, { now: T0, keys });
  assert.strictEqual(r.start, T0);
  assert.ok(L.openTrialMark(stores[0].value, keys) === T0);
  assert.strictEqual(L.resolveTrial([], { now: T0, keys }).start, T0, 'with no places at all it still works for this run');
});

test('trial: 14 days, then locked; license problems and tampering are reported as such', () => {
  const at = (days, extra = {}) => L.evaluate(extra.cfg || {}, { machine: PC, now: T0 + days * DAY, keys, trial: { start: T0, tampered: false, ...extra.trial } });
  assert.strictEqual(at(0).mode, 'trial');
  assert.strictEqual(at(0).days_left, 14);
  assert.strictEqual(at(13).days_left, 1);
  assert.strictEqual(at(14).mode, 'locked');
  assert.strictEqual(at(14).reason, 'trial_expired');
  assert.strictEqual(at(40).mode, 'locked');
  assert.strictEqual(at(3, { trial: { tampered: true, start: null } }).reason, 'trial_tampered');
  // A valid license ends the lock, even after the trial is over.
  assert.strictEqual(at(40, { cfg: { license_key: licenseKey() } }).mode, 'licensed');
  // An expired license with the trial long over: say the license expired.
  const expired = L.evaluate({ license_key: licenseKey({ expires: '2026-10-05' }) }, { machine: PC, now: T0 + 60 * DAY, keys, trial: { start: T0 } });
  assert.strictEqual(expired.reason, 'license_expired');
});

function app({ stores = [mem('config.json'), mem('database'), mem('registry')], floors = [], seen = null, config = {}, t = { now: T0 } } = {}) {
  const lic = L.createLicensing({ getConfig: () => config, saveConfig() {}, machine: () => PC, now: () => t.now, keys, stores, floors, seen });
  return { lic, stores, config, t };
}

test('app: first run starts a 14-day trial, and a "clean reinstall" does not give another', () => {
  const a = app();
  assert.strictEqual(a.lic.status().mode, 'trial');
  assert.strictEqual(a.lic.status().days_left, 14);
  a.t.now = T0 + 20 * DAY;
  assert.strictEqual(a.lic.status().mode, 'locked');
  // Reinstall: fresh config and a new program, but the database and registry still hold the record.
  const again = app({ stores: [mem('config.json'), a.stores[1], a.stores[2]], t: { now: T0 + 21 * DAY } });
  assert.strictEqual(again.lic.status().mode, 'locked');
  assert.strictEqual(again.lic.status().reason, 'trial_expired');
});

test('app: winding the clock back does not bring days back', () => {
  const a = app({ config: {} });
  a.lic.status();
  a.t.now = T0 + 15 * DAY;
  assert.strictEqual(a.lic.status().mode, 'locked');
  a.t.now = T0 + 1 * DAY; // clock set back; the config remembers the last date
  assert.strictEqual(a.lic.status().mode, 'locked');
  // Even with config.json wiped, the newest timestamp in the data (activity log / uploads) is the floor.
  const wiped = app({ stores: a.stores, floors: [() => T0 + 15 * DAY], t: { now: T0 + 2 * DAY } });
  assert.strictEqual(wiped.lic.status().mode, 'locked');
  // And the last-run time kept in the database does the same.
  const viaDb = app({ stores: a.stores, seen: { read: () => T0 + 16 * DAY, write() {} }, t: { now: T0 + 2 * DAY } });
  assert.strictEqual(viaDb.lic.status().mode, 'locked');
});

test('app: the last-run time is saved to config and to the extra place', () => {
  let saved = null;
  const a = app({ seen: { read: () => 0, write: v => { saved = v; } } });
  a.lic.status();
  assert.strictEqual(a.config.last_seen, T0);
  assert.strictEqual(saved, T0);
  a.t.now = T0 + 60 * 1000;
  a.lic.status();
  assert.strictEqual(a.config.last_seen, T0, 'not rewritten on every request');
});

test('app: the places are not re-read on every request', () => {
  const a = app();
  a.lic.status();
  const reads = a.stores.map(s => s.reads);
  for (let i = 0; i < 50; i++) a.lic.status();
  assert.deepStrictEqual(a.stores.map(s => s.reads), reads);
  a.t.now = T0 + 6 * 60 * 1000;
  a.lic.status();
  assert.ok(a.stores.every((s, i) => s.reads > reads[i]), 're-read (and repaired) after a few minutes');
});

test('app: a record edited while the program runs is found at the next re-read', () => {
  const a = app();
  a.lic.status();
  a.stores.forEach(s => { s.value = 'edited.abc'; });
  a.t.now = T0 + 6 * 60 * 1000;
  assert.strictEqual(a.lic.status().reason, 'trial_tampered');
  assert.strictEqual(a.lic.refreshTrial().tampered, true);
});

test('app: entering keys', () => {
  const a = app();
  assert.throws(() => a.lic.setKey('nonsense'), /license key/i);
  assert.throws(() => a.lic.setKey(licenseKey({ machine: OTHER })), /different computer/);
  assert.strictEqual(a.config.license_key, undefined);
  const s = a.lic.setKey(licenseKey());
  assert.strictEqual(s.mode, 'licensed');
  assert.ok(a.config.license_key);
  // A trial-extension style key (short, no limits) keeps a locked trial usable for its days.
  const b = app({ t: { now: T0 + 30 * DAY }, stores: a.stores });
  assert.strictEqual(b.lic.status().mode, 'locked');
  assert.strictEqual(b.lic.setKey(licenseKey({ expires: new Date(T0 + 37 * DAY).toISOString().slice(0, 10), max_employees: 9999, max_companies: null, features: ['Trial extension'] })).mode, 'licensed');
});

test('the system store works for real (a file on macOS/Linux, the registry on Windows)', { skip: process.platform === 'win32' }, () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const realHome = os.homedir;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-home-'));
  os.homedir = () => home;
  try {
    const st = L.osTrialStore();
    assert.throws(() => st.read());
    st.write(L.sealTrial(T0, keys));
    assert.strictEqual(L.openTrialMark(st.read(), keys), T0);
  } finally { os.homedir = realHome; fs.rmSync(home, { recursive: true, force: true }); }
});

// ---------- Limits ----------

test('license checks: unchanged is quiet; a swapped or removed key and too many employees are flagged', () => {
  const st = licStatus();
  const seen = L.fingerprint(st);
  const by = checks => Object.fromEntries(checks.map(c => [c.id, c]));
  let c = by(L.licenseChecks({ status: st, seen, hasKey: true, used: 30 }));
  assert.strictEqual(c.license.status, 'ok');
  assert.strictEqual(c.seats.detail, '30 of 50');
  c = by(L.licenseChecks({ status: licStatus({ max_employees: 500, license_id: 'LIC-2' }), seen, hasKey: true, used: 30 }));
  assert.strictEqual(c.license.status, 'warn');
  assert.match(c.license.detail, /50 employee limit.*500 employee limit/);
  c = by(L.licenseChecks({ status: { mode: 'locked' }, seen, hasKey: false, used: 30 }));
  assert.match(c.license.detail, /no longer stored/);
  c = by(L.licenseChecks({ status: st, seen, hasKey: true, used: 51 }));
  assert.match(c.seats.detail, /51 employees are in use but the license allows 50/);
  assert.strictEqual(by(L.licenseChecks({ status: st, seen, hasKey: true, used: 50 })).seats.status, 'ok');
  c = by(L.licenseChecks({ status: { mode: 'trial' }, seen: null, hasKey: false, used: 500 }));
  assert.strictEqual(c.license.status, 'ok');
  assert.strictEqual(c.seats.status, 'ok');
  assert.strictEqual(L.fingerprint({ mode: 'trial' }), null);
});

test('only staff who have not left count against the license', () => {
  assert.strictEqual(L.activeEmployees({ staff: { 1: {}, 2: { left_on: '2026-09-01' }, 3: {} } }), 2);
  assert.strictEqual(L.activeEmployees({}), 0);
});

test('license checks: companies over the limit are flagged; a copy saved before the limit existed still matches', () => {
  const st = licStatus({ max_companies: 2 });
  const by = checks => Object.fromEntries(checks.map(c => [c.id, c]));
  let c = by(L.licenseChecks({ status: st, seen: L.fingerprint(st), hasKey: true, used: 10, companiesUsed: 2 }));
  assert.strictEqual(c.companies.detail, '2 of 2');
  c = by(L.licenseChecks({ status: st, seen: L.fingerprint(st), hasKey: true, used: 10, companiesUsed: 3 }));
  assert.ok(c.companies.alert);
  assert.match(c.companies.detail, /3 companies are set up but the license allows 2/);
  c = by(L.licenseChecks({ status: licStatus(), seen: L.fingerprint(licStatus()), hasKey: true, used: 10, companiesUsed: 50 }));
  assert.strictEqual(c.companies.status, 'ok');
  c = by(L.licenseChecks({ status: { mode: 'trial' }, seen: null, hasKey: false, used: 1, companiesUsed: 50 }));
  assert.strictEqual(c.companies.status, 'ok');
  const legacySeen = { id: 'LIC-1', customer: 'Sri Textiles', max_employees: 50, issued: '2026-10-01', expires: '2027-10-01' };
  assert.strictEqual(by(L.licenseChecks({ status: licStatus(), seen: legacySeen, hasKey: true, used: 1 })).license.status, 'ok');
  c = by(L.licenseChecks({ status: licStatus({ max_companies: 20 }), seen: legacySeen, hasKey: true, used: 1 }));
  assert.match(c.license.detail, /no company limit.*20 company limit/);
  assert.strictEqual(L.activeCompanies({ companies: { a: {}, b: {} } }), 2);
  assert.strictEqual(L.activeCompanies({}), 0);
});
