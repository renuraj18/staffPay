const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { zipSync } = require('fflate');
const { createStore, checkDbFile, canon } = require('../lib/store');
const { createBackup, restoreBackup, dataFiles, listBackups } = require('../lib/backup');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sp-db-'));
const rm = d => fs.rmSync(d, { recursive: true, force: true });
const parsed = (from = '2026-09-01') => ({
  period: { from, to: from.slice(0, 8) + '30' },
  employees: [{ id: '1', name: 'ASHA', days: [{ date: from, status: 'P' }] }],
});
const settings = () => ({
  version: 5,
  rules: { salary_divisor: 30.5, late_mode: 'fine' },
  shifts: [{ id: 'general', name: 'General', login_time: '09:00', logout_time: '18:00', grace_minutes: 10 }, { id: 'night', name: 'Night', login_time: '20:00', logout_time: '06:00', grace_minutes: 5 }],
  staff: {
    1: { name: 'ASHA', shift_id: 'general', salary: 12000, company_id: 'c1', bank_account_number: '123456789012', bank_ifsc: 'SBIN0001234' },
    '2_1': { name: 'RAVI', shift_id: 'night', device_id: '2', left_on: '2026-08-31', custom_flag: true },
  },
  companies: { c1: { name: 'GKRS', bank_name: 'SBI', rules: { late_mode: 'hourly', overtime_pay: 1 } } },
  holidays: { '2026-10-02': { name: 'Gandhi Jayanti', type: 'public' }, '2026-10-20': { name: 'Local fair', type: 'local', companies: ['c1'] } },
  advances: { a1: { emp_id: '1', date: '2026-09-02', amount: 5000, installment: 1000, start_month: '2026-09', note: '', overrides: { '2026-10': 0 } } },
});

test('settings round trip exactly, including shift order, unknown fields and nested values', () => {
  const dir = tmp();
  try {
    const store = createStore(() => dir);
    assert.deepStrictEqual(store.readSettings(), {}); // nothing saved yet
    store.writeSettings(settings());
    assert.strictEqual(canon(store.readSettings()), canon(settings()));
    assert.deepStrictEqual(store.readSettings().shifts.map(s => s.id), ['general', 'night']);
    assert.strictEqual(store.readSettings().staff['2_1'].custom_flag, true);
    assert.strictEqual(typeof store.readSettings().staff[1].salary, 'number');
    assert.strictEqual(store.readSettings().staff[1].bank_account_number, '123456789012'); // text stays text
    // Survives closing and reopening.
    store.close();
    assert.strictEqual(canon(createStore(() => dir).readSettings()), canon(settings()));
  } finally { rm(dir); }
});

test('saving writes only the changes, removes deleted items and keeps shift order', () => {
  const dir = tmp();
  try {
    const store = createStore(() => dir);
    store.writeSettings(settings());
    const s = store.readSettings();
    delete s.staff['2_1'];
    s.staff[1].salary = 15000;
    s.shifts.reverse();
    delete s.advances.a1;
    store.writeSettings(s);
    const back = store.readSettings();
    assert.deepStrictEqual(Object.keys(back.staff), ['1']);
    assert.strictEqual(back.staff[1].salary, 15000);
    assert.deepStrictEqual(back.shifts.map(x => x.id), ['night', 'general']);
    assert.deepStrictEqual(back.advances, {});
  } finally { rm(dir); }
});

test('activity log records who changed what, without full account numbers', () => {
  const dir = tmp();
  try {
    const store = createStore(() => dir);
    store.writeSettings(settings(), { audit: false });
    assert.strictEqual(store.listAudit().length, 0);
    const s = store.readSettings();
    s.staff[1].salary = 15000;
    s.staff[1].bank_account_number = '999988887777';
    s.rules.late_mode = 'hourly';
    s.staff['3'] = { name: 'MEERA' };
    delete s.staff['2_1'];
    store.writeSettings(s, { label: 'quarterly review' });
    const log = store.listAudit();
    const byAction = a => log.filter(e => e.action === a);
    const upd = byAction('staff.update')[0];
    assert.deepStrictEqual(upd.detail.changes.salary, [12000, 15000]);
    assert.deepStrictEqual(upd.detail.changes.bank_account_number, ['••••9012', '••••7777']);
    assert.strictEqual(upd.detail.label, 'quarterly review');
    assert.match(upd.summary, /ASHA/);
    assert.strictEqual(byAction('staff.add').length, 1);
    assert.strictEqual(byAction('staff.remove').length, 1);
    assert.deepStrictEqual(byAction('rules.update')[0].detail.changes.late_mode, ['fine', 'hourly']);
    assert.ok(!JSON.stringify(log).includes('123456789012') && !JSON.stringify(log).includes('999988887777'));
    // Newest first, paged.
    assert.ok(log[0].id > log.at(-1).id);
    assert.strictEqual(store.listAudit({ limit: 2 }).length, 2);
    assert.strictEqual(store.listAudit({ before: log[0].id }).length, log.length - 1);
  } finally { rm(dir); }
});

test('months: save, list newest first, active month, lock, delete', () => {
  const dir = tmp();
  try {
    const store = createStore(() => dir);
    assert.strictEqual(store.activeMonth(), null);
    store.saveMonth({ month: '2026-09', file: 'a.xlsx', uploaded_at: 'x', parsed: parsed(), edits: {} });
    store.saveMonth({ month: '2026-10', parsed: parsed('2026-10-01'), edits: { paid: { 1: { date: '2026-10-05' } } } });
    assert.deepStrictEqual(store.listMonths(), ['2026-10', '2026-09']);
    assert.strictEqual(store.activeMonth(), '2026-10');
    store.setActive('2026-09');
    assert.strictEqual(store.activeMonth(), '2026-09');
    assert.deepStrictEqual(store.loadMonth('2026-09').edits, { days: {}, adjustments: {}, paid: {} });
    assert.strictEqual(store.loadMonth('2026-09').locked, null);
    const rec = store.loadMonth('2026-10');
    rec.locked = { at: '2026-11-01T00:00:00Z', report: { totals: { net_salary: 1 } } };
    store.saveMonth(rec);
    assert.deepStrictEqual(store.loadMonth('2026-10').locked.report, { totals: { net_salary: 1 } });
    store.deleteMonth('2026-09');
    assert.strictEqual(store.activeMonth(), '2026-10'); // chosen month gone: newest
    assert.strictEqual(store.loadMonth('2026-09'), null);
    assert.throws(() => store.loadMonth('../x'), /Invalid month/);
  } finally { rm(dir); }
});

test('a failed change leaves nothing half-saved', () => {
  const dir = tmp();
  try {
    const store = createStore(() => dir);
    store.writeSettings(settings(), { audit: false });
    assert.throws(() => store.tx(() => {
      store.writeSettings({ ...settings(), staff: {} });
      store.saveMonth({ month: '2026-09', parsed: parsed(), edits: {} });
      throw new Error('boom');
    }), /boom/);
    assert.strictEqual(Object.keys(store.readSettings().staff).length, 2);
    assert.deepStrictEqual(store.listMonths(), []);
    // And the store still works afterwards.
    store.saveMonth({ month: '2026-09', parsed: parsed(), edits: {} });
    assert.deepStrictEqual(store.listMonths(), ['2026-09']);
  } finally { rm(dir); }
});

function writeLegacy(dir, { upload = false } = {}) {
  fs.mkdirSync(path.join(dir, 'months'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings()));
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ active_month: '2026-09' }));
  fs.writeFileSync(path.join(dir, 'months', '2026-09.json'), JSON.stringify({ month: '2026-09', file: 'a.xlsx', uploaded_at: 'x', parsed: parsed(), edits: { days: { 1: { '2026-09-01': { status: 'half', note: 'n' } } } }, locked: null }));
  fs.writeFileSync(path.join(dir, 'months', '2026-10.json'), JSON.stringify({ month: '2026-10', parsed: parsed('2026-10-01'), edits: {}, locked: { at: 't', report: { totals: { net_salary: 5 } } } }));
  if (upload) fs.writeFileSync(path.join(dir, 'current_upload.json'), JSON.stringify({ file: 'old.xlsx', uploaded_at: 'y', parsed: parsed('2026-08-01') }));
}

test('migration imports the JSON files, verifies them, and keeps the originals aside', () => {
  const dir = tmp();
  try {
    writeLegacy(dir);
    const store = createStore(() => dir);
    assert.deepStrictEqual(store.legacyFiles().sort(), ['meta.json', 'months/2026-09.json', 'months/2026-10.json', 'settings.json']);
    const r = store.migrateFromJson();
    assert.strictEqual(r.staff, 2);
    assert.strictEqual(r.months, 2);
    assert.strictEqual(canon(store.readSettings()), canon(settings()));
    assert.deepStrictEqual(store.listMonths(), ['2026-10', '2026-09']);
    assert.strictEqual(store.activeMonth(), '2026-09');
    assert.strictEqual(store.loadMonth('2026-09').edits.days[1]['2026-09-01'].status, 'half');
    assert.strictEqual(store.loadMonth('2026-10').locked.at, 't');
    assert.strictEqual(store.listAudit()[0].action, 'system.migrated');
    // Originals moved, not deleted; running again does nothing.
    assert.deepStrictEqual(store.legacyFiles(), []);
    assert.ok(fs.existsSync(path.join(r.moved_to, 'settings.json')));
    assert.ok(fs.existsSync(path.join(r.moved_to, 'months', '2026-09.json')));
    assert.strictEqual(store.migrateFromJson(), null);
  } finally { rm(dir); }
});

test('migration also takes the pre-history current_upload.json', () => {
  const dir = tmp();
  try {
    writeLegacy(dir, { upload: true });
    const store = createStore(() => dir);
    store.migrateFromJson();
    assert.deepStrictEqual(store.listMonths(), ['2026-10', '2026-09', '2026-08']);
    assert.strictEqual(store.loadMonth('2026-08').file, 'old.xlsx');
  } finally { rm(dir); }
});

test('migration does not touch a database that already has data', () => {
  const dir = tmp();
  try {
    const store = createStore(() => dir);
    store.writeSettings({ ...settings(), staff: { 9: { name: 'KEEP' } } }, { audit: false });
    writeLegacy(dir);
    assert.deepStrictEqual(store.migrateFromJson(), { skipped: true });
    assert.deepStrictEqual(Object.keys(store.readSettings().staff), ['9']);
    assert.ok(fs.existsSync(path.join(dir, 'settings.json')));
  } finally { rm(dir); }
});

test('an unreadable settings.json stops the migration and changes nothing', () => {
  const dir = tmp();
  try {
    writeLegacy(dir);
    fs.writeFileSync(path.join(dir, 'settings.json'), '{ not json');
    const store = createStore(() => dir);
    assert.throws(() => store.migrateFromJson(), /settings\.json could not be read/);
    assert.strictEqual(store.hasData(), false);
    assert.ok(fs.existsSync(path.join(dir, 'months', '2026-09.json')));
  } finally { rm(dir); }
});

test('backup holds the database; restore brings back exactly that state', () => {
  const root = tmp();
  try {
    const dataDir = path.join(root, 'data');
    const store = createStore(() => dataDir);
    store.writeSettings(settings(), { audit: false });
    store.saveMonth({ month: '2026-09', parsed: parsed(), edits: {} });
    const zip = createBackup({ configFile: path.join(root, 'none.json'), dataDir, backupDir: path.join(root, 'b') });
    assert.ok(Object.keys(dataFiles(dataDir)).includes('staffpay.db'));
    // Change things after the backup, then restore.
    store.saveMonth({ month: '2026-10', parsed: parsed('2026-10-01'), edits: {} });
    const s = store.readSettings(); s.staff[1].salary = 1; store.writeSettings(s, { audit: false });
    restoreBackup(zip, dataDir, { release: () => store.close() });
    assert.deepStrictEqual(store.listMonths(), ['2026-09']);
    assert.strictEqual(store.readSettings().staff[1].salary, 12000);
    assert.deepStrictEqual(listBackups(path.join(root, 'b')).length, 1);
  } finally { rm(root); }
});

test('an old JSON backup can still be restored (it is imported into a new database)', () => {
  const root = tmp();
  try {
    const dataDir = path.join(root, 'data');
    const legacy = path.join(root, 'legacy');
    writeLegacy(legacy);
    const zipFile = path.join(root, 'old.zip');
    const files = { 'config.json': Buffer.from('{}') };
    for (const rel of ['settings.json', 'meta.json', 'months/2026-09.json', 'months/2026-10.json']) files[`data/${rel}`] = fs.readFileSync(path.join(legacy, rel));
    fs.writeFileSync(zipFile, zipSync(files));
    const store = createStore(() => dataDir);
    store.writeSettings({ ...settings(), staff: {} }, { audit: false });
    restoreBackup(zipFile, dataDir, { release: () => store.close() });
    assert.strictEqual(canon(store.readSettings()), canon(settings()));
    assert.deepStrictEqual(store.listMonths(), ['2026-10', '2026-09']);
  } finally { rm(root); }
});

test('a damaged backup is refused and the current data stays', () => {
  const root = tmp();
  try {
    const dataDir = path.join(root, 'data');
    const store = createStore(() => dataDir);
    store.writeSettings(settings(), { audit: false });
    const bad = path.join(root, 'bad.zip');
    fs.writeFileSync(bad, zipSync({ 'data/staffpay.db': Buffer.from('this is not a database at all, just text'.repeat(50)) }));
    assert.throws(() => restoreBackup(bad, dataDir, { release: () => store.close() }), /damaged|not a database/i);
    const empty = path.join(root, 'empty.zip');
    fs.writeFileSync(empty, zipSync({ 'config.json': Buffer.from('{}') }));
    assert.throws(() => restoreBackup(empty, dataDir), /no StaffPay data/);
    const badJson = path.join(root, 'badjson.zip');
    fs.writeFileSync(badJson, zipSync({ 'data/settings.json': Buffer.from('{ nope') }));
    assert.throws(() => restoreBackup(badJson, dataDir), /damaged/);
    assert.strictEqual(Object.keys(store.readSettings().staff).length, 2);
    assert.throws(() => checkDbFile(path.join(root, 'missing.db')), /damaged/);
  } finally { rm(root); }
});

test('a backup holding an EMPTY database plus the JSON files restores the JSON data', () => {
  const root = tmp();
  try {
    const dataDir = path.join(root, 'data');
    const legacy = path.join(root, 'legacy');
    writeLegacy(legacy);
    const empty = createStore(() => path.join(root, 'empty'));
    empty.readSettings(); // opening creates the empty database file
    empty.close();
    const files = { 'data/staffpay.db': fs.readFileSync(path.join(root, 'empty', 'staffpay.db')) };
    for (const rel of ['settings.json', 'meta.json', 'months/2026-09.json', 'months/2026-10.json']) files[`data/${rel}`] = fs.readFileSync(path.join(legacy, rel));
    const zipFile = path.join(root, 'upgrade.zip');
    fs.writeFileSync(zipFile, zipSync(files));
    const store = createStore(() => dataDir);
    restoreBackup(zipFile, dataDir, { release: () => store.close() });
    assert.strictEqual(canon(store.readSettings()), canon(settings()));
    assert.deepStrictEqual(store.listMonths(), ['2026-10', '2026-09']);
    // A backup whose database has data still wins over leftover JSON files.
    const real = createStore(() => path.join(root, 'real'));
    real.writeSettings({ ...settings(), staff: { 9: { name: 'FROM DB' } } }, { audit: false });
    real.close();
    const both = { ...files, 'data/staffpay.db': fs.readFileSync(path.join(root, 'real', 'staffpay.db')) };
    fs.writeFileSync(zipFile, zipSync(both));
    restoreBackup(zipFile, dataDir, { release: () => store.close() });
    assert.deepStrictEqual(Object.keys(store.readSettings().staff), ['9']);
  } finally { rm(root); }
});
