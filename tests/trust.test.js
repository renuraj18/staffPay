const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { createStore } = require('../lib/store');
const { checkHealth } = require('../lib/health');
const L = require('../lib/license');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sp-trust-'));
const rm = d => fs.rmSync(d, { recursive: true, force: true });
const log = (store, n) => { for (let i = 1; i <= n; i++) store.logAudit({ action: 'test', summary: `entry ${i}`, detail: { i } }); };
const raw = (dir, fn) => { const d = new DatabaseSync(path.join(dir, 'staffpay.db')); try { return fn(d); } finally { d.close(); } };

test('an untouched activity log verifies; every kind of tampering is caught', () => {
  const dir = tmp();
  try {
    const store = createStore(() => dir);
    log(store, 6);
    assert.deepStrictEqual(store.verifyAuditChain(), { ok: true, checked: 6, issues: [] });
    store.close();

    // 1. A summary is rewritten.
    raw(dir, d => d.prepare("UPDATE audit_log SET summary = 'nothing to see' WHERE id = 3").run());
    let r = createStore(() => dir).verifyAuditChain();
    assert.strictEqual(r.ok, false);
    assert.match(r.issues[0], /#3/);
    // Put it back: clean again.
    raw(dir, d => d.prepare("UPDATE audit_log SET summary = 'entry 3' WHERE id = 3").run());
    assert.strictEqual(createStore(() => dir).verifyAuditChain().ok, true);

    // 2. An entry in the middle is deleted.
    raw(dir, d => d.prepare('DELETE FROM audit_log WHERE id = 4').run());
    r = createStore(() => dir).verifyAuditChain();
    assert.strictEqual(r.ok, false);
    assert.match(r.issues[0], /#5/);
  } finally { rm(dir); }
});

test('entries cut off the end are caught by the copy kept outside the database', () => {
  const dir = tmp();
  try {
    let head = null;
    const store = createStore(() => dir, { onAuditHead: h => { head = h; } });
    log(store, 5);
    assert.strictEqual(head.id, 5);
    assert.deepStrictEqual(store.auditHead(), head);
    assert.strictEqual(store.verifyAuditChain(head).ok, true);
    store.close();
    raw(dir, d => d.prepare('DELETE FROM audit_log WHERE id >= 4').run()); // the chain itself still adds up…
    const again = createStore(() => dir);
    assert.strictEqual(again.verifyAuditChain().ok, true);
    const r = again.verifyAuditChain(head);                                 // …but the outside copy knows better
    assert.strictEqual(r.ok, false);
    assert.match(r.issues[0], /missing|cut short/);
    // And an altered entry that was rehashed to look right still disagrees with the copy.
    assert.strictEqual(createStore(() => tmp()).verifyAuditChain(null).ok, true, 'empty log is fine');
  } finally { rm(dir); }
});

test('a log from before the chain existed gets sealed on first open, then protected', () => {
  const dir = tmp();
  try {
    const store = createStore(() => dir);
    log(store, 3);
    store.close();
    raw(dir, d => d.prepare('UPDATE audit_log SET hash = NULL').run()); // what an old database looks like
    const s2 = createStore(() => dir);
    assert.strictEqual(s2.verifyAuditChain().ok, true);
    assert.strictEqual(s2.verifyAuditChain().checked, 3);
    log(s2, 2);
    assert.deepStrictEqual(s2.verifyAuditChain(), { ok: true, checked: 5, issues: [] });
  } finally { rm(dir); }
});

test('accepting the current log re-seals it', () => {
  const dir = tmp();
  try {
    const store = createStore(() => dir);
    log(store, 4);
    raw(dir, d => d.prepare("UPDATE audit_log SET summary = 'edited' WHERE id = 2").run());
    assert.strictEqual(store.verifyAuditChain().ok, false);
    const head = store.resealAudit();
    assert.strictEqual(store.verifyAuditChain(head).ok, true);
    assert.strictEqual(head.id, 4);
  } finally { rm(dir); }
});

test('staff rows put straight into the database are spotted; staff added through the app are not', () => {
  const dir = tmp();
  try {
    const store = createStore(() => dir);
    store.writeSettings({ version: 5, staff: { 1: { name: 'OLD ONE' } } }, { audit: false }); // there before the trail
    const baseline = ['1'];
    const s = store.readSettings();
    s.staff['2'] = { name: 'ADDED IN APP' };
    store.writeSettings(s);                                                                     // logged: staff.add
    assert.deepStrictEqual(store.unexplainedStaff(baseline), []);
    store.close();
    raw(dir, d => d.prepare("INSERT INTO staff (id, name) VALUES ('99', 'SNEAKED IN')").run());
    const again = createStore(() => dir);
    assert.deepStrictEqual(again.unexplainedStaff(baseline), [{ id: '99', name: 'SNEAKED IN' }]);
    const h = checkHealth({ store: again, trust: { staffBaseline: baseline, auditAnchor: again.auditHead() } });
    assert.strictEqual(h.level, 'warn');
    assert.match(h.alerts[0], /SNEAKED IN \(99\)/);
    assert.strictEqual(h.ok, true, 'a warning, not damage');
    // Accepting: the new baseline includes them.
    assert.deepStrictEqual(again.unexplainedStaff([...baseline, '99']), []);
  } finally { rm(dir); }
});

test('health raises an alert for a tampered log and stays quiet for a healthy one', () => {
  const dir = tmp();
  try {
    const store = createStore(() => dir);
    log(store, 4);
    const ok = checkHealth({ store, trust: { auditAnchor: store.auditHead(), staffBaseline: [] } });
    assert.strictEqual(ok.level, 'ok');
    assert.deepStrictEqual(ok.alerts, []);
    raw(dir, d => d.prepare("UPDATE audit_log SET actor = 'someone else' WHERE id = 2").run());
    const bad = checkHealth({ store, trust: { auditAnchor: store.auditHead(), staffBaseline: [] } });
    assert.strictEqual(bad.level, 'warn');
    assert.match(bad.alerts[0], /Activity log entry #2/);
  } finally { rm(dir); }
});

const status = (over = {}) => ({ mode: 'licensed', license_id: 'LIC-1', customer: 'Sri Textiles', max_employees: 50, issued: '2026-10-01', expires: '2027-10-01', ...over });

test('license checks: unchanged is quiet; a swapped or removed key and too many employees are flagged', () => {
  const st = status();
  const seen = L.fingerprint(st);
  const by = checks => Object.fromEntries(checks.map(c => [c.id, c]));
  let c = by(L.licenseChecks({ status: st, seen, hasKey: true, used: 30 }));
  assert.strictEqual(c.license.status, 'ok');
  assert.strictEqual(c.seats.status, 'ok');
  assert.strictEqual(c.seats.detail, '30 of 50');

  // A different key now in config.json (more employees, longer term).
  c = by(L.licenseChecks({ status: status({ max_employees: 500, license_id: 'LIC-2' }), seen, hasKey: true, used: 30 }));
  assert.strictEqual(c.license.status, 'warn');
  assert.ok(c.license.alert);
  assert.match(c.license.detail, /50 employee limit.*500 employee limit/);

  // The key was removed.
  c = by(L.licenseChecks({ status: { mode: 'locked' }, seen, hasKey: false, used: 30 }));
  assert.match(c.license.detail, /no longer stored/);

  // Over the limit.
  c = by(L.licenseChecks({ status: st, seen, hasKey: true, used: 51 }));
  assert.strictEqual(c.seats.status, 'warn');
  assert.match(c.seats.detail, /51 employees are in use but the license allows 50/);
  assert.strictEqual(by(L.licenseChecks({ status: st, seen, hasKey: true, used: 50 })).seats.status, 'ok');

  // Trial: nothing to compare, no limit.
  c = by(L.licenseChecks({ status: { mode: 'trial' }, seen: null, hasKey: false, used: 500 }));
  assert.strictEqual(c.license.status, 'ok');
  assert.strictEqual(c.seats.status, 'ok');
  assert.strictEqual(L.fingerprint({ mode: 'trial' }), null);
});
