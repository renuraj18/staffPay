const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore } = require('../lib/store');
const { checkHealth } = require('../lib/health');
const { createBackup, runDailyBackup, pruneDailyBackups, listBackups } = require('../lib/backup');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sp-health-'));
const rm = d => fs.rmSync(d, { recursive: true, force: true });
const parsed = () => ({ period: { from: '2026-09-01', to: '2026-09-30' }, employees: [{ id: '1', name: 'ASHA', days: [] }] });
const settings = () => ({
  version: 5, rules: {},
  shifts: [{ id: 'general', name: 'General', login_time: '09:00', logout_time: '18:00', grace_minutes: 10 }],
  staff: { 1: { name: 'ASHA', shift_id: 'general', company_id: 'c1' } },
  companies: { c1: { name: 'GKRS' } },
  advances: {},
});
const status = (h, id) => h.checks.find(c => c.id === id)?.status;
const recentBackup = () => [{ name: 'x.zip', size: 1, created_at: new Date().toISOString() }];

function seeded(dir) {
  const store = createStore(() => dir);
  store.writeSettings(settings(), { audit: false });
  store.saveMonth({ month: '2026-09', parsed: parsed(), edits: {} });
  return store;
}

test('healthy data passes every check', () => {
  const dir = tmp();
  try {
    const h = checkHealth({ store: seeded(dir), listBackups: recentBackup });
    assert.strictEqual(h.level, 'ok');
    assert.strictEqual(h.ok, true);
    assert.deepStrictEqual(h.checks.map(c => c.status), ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok']);
    assert.deepStrictEqual(h.alerts, []);
    assert.deepStrictEqual(h.counts, { staff: 1, months: 1 });
  } finally { rm(dir); }
});

test('records pointing at things that no longer exist are warned about, not failed', () => {
  const dir = tmp();
  try {
    const store = seeded(dir);
    const s = store.readSettings();
    s.staff[1].shift_id = 'gone';
    s.staff[1].company_id = 'deleted';
    s.advances.a1 = { emp_id: '99', date: '2026-09-02', amount: 5000, installment: 1000, start_month: '2026-09' };
    store.writeSettings(s, { audit: false });
    const h = checkHealth({ store, listBackups: recentBackup });
    assert.strictEqual(h.level, 'warn');
    assert.strictEqual(h.ok, true);
    const d = h.checks.find(c => c.id === 'links').detail;
    assert.match(d, /missing shift: ASHA/);
    assert.match(d, /missing company: ASHA/);
    assert.match(d, /advances for people who are not in the staff list/);
  } finally { rm(dir); }
});

test('a saved month that no longer reads is an error', () => {
  const dir = tmp();
  try {
    const store = seeded(dir);
    store.tx(d => d.prepare("UPDATE months SET parsed = '{ broken' WHERE month = '2026-09'").run());
    const h = checkHealth({ store, listBackups: recentBackup });
    assert.strictEqual(h.level, 'error');
    assert.strictEqual(h.ok, false);
    assert.match(h.checks.find(c => c.id === 'months').detail, /2026-09/);
  } finally { rm(dir); }
});

test('a damaged database file is reported, and the check itself does not crash', () => {
  const dir = tmp();
  try {
    const store = seeded(dir);
    store.close();
    const file = path.join(dir, 'staffpay.db');
    const bytes = fs.readFileSync(file);
    bytes.fill(0x41, 0, 200); // wreck the header
    fs.writeFileSync(file, bytes);
    const h = checkHealth({ store: createStore(() => dir), listBackups: recentBackup });
    assert.strictEqual(h.level, 'error');
    assert.strictEqual(status(h, 'integrity'), 'error');
  } finally { rm(dir); }
});

test('backup check: none yet and stale backups warn, fresh ones pass, empty installs are fine', () => {
  const dir = tmp();
  try {
    const store = seeded(dir);
    const now = new Date('2026-10-20T10:00:00Z');
    assert.strictEqual(status(checkHealth({ store, listBackups: () => [], now }), 'backups'), 'warn');
    const old = [{ created_at: '2026-10-10T10:00:00Z' }];
    const stale = checkHealth({ store, listBackups: () => old, now });
    assert.strictEqual(status(stale, 'backups'), 'warn');
    assert.match(stale.checks.find(c => c.id === 'backups').detail, /10 days ago/);
    assert.strictEqual(status(checkHealth({ store, listBackups: () => [{ created_at: '2026-10-20T08:00:00Z' }], now }), 'backups'), 'ok');
    const empty = createStore(() => tmp());
    assert.strictEqual(status(checkHealth({ store: empty, listBackups: () => [], now }), 'backups'), 'ok');
  } finally { rm(dir); }
});

test('daily backup: once a day, keeps the newest 14, never deletes other backups', () => {
  const root = tmp();
  try {
    const dataDir = path.join(root, 'data');
    seeded(dataDir);
    const opts = { configFile: path.join(root, 'none.json'), dataDir, backupDir: path.join(root, 'b') };
    const manual = createBackup({ ...opts, now: new Date(2026, 0, 1, 9, 0, 0) });
    const day = n => new Date(2026, 5, n, 9, 0, 0);
    const first = runDailyBackup({ ...opts, now: day(1) });
    assert.match(path.basename(first.file), /^StaffPay backup 2026-06-01 090000 \(daily\)\.zip$/);
    // Same day again, even later: nothing new.
    assert.strictEqual(runDailyBackup({ ...opts, now: new Date(2026, 5, 1, 21, 0, 0) }).file, null);
    for (let n = 2; n <= 20; n++) runDailyBackup({ ...opts, now: day(n) });
    const names = fs.readdirSync(opts.backupDir);
    const daily = names.filter(n => n.endsWith('(daily).zip')).sort();
    assert.strictEqual(daily.length, 14);
    assert.match(daily[0], /2026-06-07/); // days 1–6 pruned
    assert.match(daily.at(-1), /2026-06-20/);
    assert.ok(names.includes(path.basename(manual)), 'manual backup kept');
    assert.ok(listBackups(opts.backupDir, 100).length === 15);
  } finally { rm(root); }
});

test('the number of daily backups kept is configurable and applies at once when lowered', () => {
  const root = tmp();
  try {
    const dataDir = path.join(root, 'data');
    seeded(dataDir);
    const opts = { configFile: path.join(root, 'none.json'), dataDir, backupDir: path.join(root, 'b') };
    const manual = createBackup({ ...opts, reason: 'before v2', now: new Date(2026, 0, 1, 9, 0, 0) });
    for (let n = 1; n <= 10; n++) runDailyBackup({ ...opts, keep: 30, now: new Date(2026, 5, n, 9, 0, 0) });
    const count = () => fs.readdirSync(opts.backupDir).filter(n => n.endsWith('(daily).zip')).length;
    assert.strictEqual(count(), 10);
    // Same day again with a smaller setting: nothing new, but the extras go.
    const r = runDailyBackup({ ...opts, keep: 3, now: new Date(2026, 5, 10, 20, 0, 0) });
    assert.strictEqual(r.file, null);
    assert.strictEqual(r.pruned.length, 7);
    assert.strictEqual(count(), 3);
    assert.deepStrictEqual(pruneDailyBackups(opts.backupDir, 1).length, 2);
    assert.strictEqual(pruneDailyBackups(opts.backupDir, 0).length, 0); // always at least one is kept
    assert.strictEqual(count(), 1);
    assert.ok(fs.existsSync(manual), 'other backups are never deleted');
    assert.deepStrictEqual(pruneDailyBackups(path.join(root, 'missing'), 5), []);
  } finally { rm(root); }
});
