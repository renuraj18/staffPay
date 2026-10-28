// StaffPay's data lives in one SQLite file, <data folder>/staffpay.db (Node's built-in node:sqlite):
//   meta        key/value (active_month, …)
//   settings    key/value JSON for the rules and any other top-level setting
//   shifts, companies, staff, advances   one row per item (known fields as columns, anything else in `extra`)
//   months      one row per uploaded month: the parsed sheet, its edits and, once locked, the frozen report
//   audit_log   who changed what and when
// Every write runs in a transaction, so a crash never leaves half-saved data.
// The rest of the app still works with the same plain objects as before: readSettings() returns the settings
// object, saveMonth() takes {month, file, uploaded_at, parsed, edits, locked}, and so on.
//
// Older versions kept JSON files (settings.json, meta.json, months/YYYY-MM.json, current_upload.json):
// migrateFromJson() imports them once, checks the result against the originals, then moves them aside.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { reportMonth } = require('./payroll');

// node:sqlite prints an "experimental" notice when it loads; hide that one message.
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  if (/SQLite/i.test(String(warning?.message ?? warning))) return undefined;
  return emitWarning.call(process, warning, ...rest);
};
const { DatabaseSync } = require('node:sqlite');
process.emitWarning = emitWarning;

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const DB_NAME = 'staffpay.db';
const SCHEMA_VERSION = 1;
const ACTOR = 'local user';

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS shifts (id TEXT PRIMARY KEY, position INTEGER NOT NULL, name, login_time, logout_time, grace_minutes, extra TEXT);
CREATE TABLE IF NOT EXISTS companies (id TEXT PRIMARY KEY, name, bank_name, account_name, account_number, ifsc, rules TEXT, extra TEXT);
CREATE TABLE IF NOT EXISTS staff (id TEXT PRIMARY KEY, name, shift_id, salary, company_id, bank_account_name, bank_account_number, bank_ifsc, left_on, device_id, extra TEXT);
CREATE TABLE IF NOT EXISTS holidays (id TEXT PRIMARY KEY, name, type, companies TEXT, extra TEXT);
CREATE TABLE IF NOT EXISTS advances (id TEXT PRIMARY KEY, emp_id, date, amount, installment, start_month, note, overrides TEXT, extra TEXT);
CREATE TABLE IF NOT EXISTS months (month TEXT PRIMARY KEY, file, uploaded_at, parsed TEXT NOT NULL, edits TEXT NOT NULL, locked_at TEXT, locked_report TEXT);
CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, entity TEXT, entity_id TEXT, summary TEXT, detail TEXT, hash TEXT);
CREATE INDEX IF NOT EXISTS audit_at ON audit_log(at);
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL, perms TEXT, password_salt TEXT NOT NULL, password_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, must_change INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_login TEXT);
`;
// Columns have no declared type on purpose: SQLite then stores each value exactly as given (no text↔number conversion).

// The activity log is a hash chain: each entry's hash covers its own content and the previous entry's hash, so
// changing or deleting an entry afterwards (e.g. by editing the database file) no longer adds up.
const rowHash = (prev, r) => crypto.createHash('sha256')
  .update(JSON.stringify([prev, r.at, r.actor, r.action, r.entity ?? null, r.entity_id ?? null, r.summary ?? null, r.detail ?? null])).digest('hex');

// Settings collections: known fields become columns, JSON-valued fields are stored as text, the rest goes to `extra`.
const SPEC = {
  staff: { table: 'staff', cols: ['name', 'shift_id', 'salary', 'company_id', 'bank_account_name', 'bank_account_number', 'bank_ifsc', 'left_on', 'device_id'], json: [] },
  companies: { table: 'companies', cols: ['name', 'bank_name', 'account_name', 'account_number', 'ifsc'], json: ['rules'] },
  advances: { table: 'advances', cols: ['emp_id', 'date', 'amount', 'installment', 'start_month', 'note'], json: ['overrides'] },
  holidays: { table: 'holidays', cols: ['name', 'type'], json: ['companies'] },
  shifts: { table: 'shifts', cols: ['name', 'login_time', 'logout_time', 'grace_minutes'], json: [], ordered: true },
};
const COLLECTIONS = Object.keys(SPEC);
const SENSITIVE = new Set(['bank_account_number', 'account_number']);

const isScalar = v => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));

// Same value with keys sorted and null/undefined dropped: for comparing objects regardless of key order.
function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).filter(k => v[k] !== null && v[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

function toRow(spec, obj) {
  const row = {};
  const extra = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (k === 'id' && spec.ordered) continue;
    if (spec.json.includes(k)) { if (v !== null && v !== undefined) row[k] = JSON.stringify(v); continue; }
    if (spec.cols.includes(k) && isScalar(v)) { row[k] = v; continue; }
    if (v !== null && v !== undefined) extra[k] = v;
  }
  row.extra = Object.keys(extra).length ? JSON.stringify(extra) : null;
  return row;
}
function fromRow(spec, row) {
  const o = row.extra ? JSON.parse(row.extra) : {};
  for (const c of spec.cols) if (row[c] !== null && row[c] !== undefined) o[c] = row[c];
  for (const c of spec.json) if (row[c] !== null && row[c] !== undefined) o[c] = JSON.parse(row[c]);
  return spec.ordered ? { id: row.id, ...o } : o;
}

// What a change to an item looks like in the activity log. Account numbers are never written out in full.
const mask = (k, v) => k === 'photo' ? (v ? '[photo]' : null) : (SENSITIVE.has(k) && typeof v === 'string' && v.length > 4 ? `••••${v.slice(-4)}` : v);
function fieldChanges(before, after) {
  const changes = {};
  for (const k of new Set([...Object.keys(before || {}), ...Object.keys(after || {})])) {
    const a = before?.[k];
    const b = after?.[k];
    if (canon(a) === canon(b)) continue;
    if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
      for (const [sk, [x, y]] of Object.entries(fieldChanges(a, b))) changes[`${k}.${sk}`] = [x, y];
    } else changes[k] = [mask(k, a ?? null), mask(k, b ?? null)];
  }
  return changes;
}

const LABEL = { staff: 'staff', companies: 'company', advances: 'advance', shifts: 'shift', holidays: 'holiday' };
const itemName = (coll, o, id) => (coll === 'advances' ? `${o?.emp_id ?? ''} ₹${o?.amount ?? ''}`.trim() : coll === 'holidays' ? `${o?.name || ''} (${id})` : o?.name || id);

function diffCollection(coll, before, after) {
  const out = [];
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[id];
    const b = after[id];
    if (a && b && canon(a) === canon(b)) continue;
    if (!a) out.push({ action: `${LABEL[coll]}.add`, entity: coll, id, summary: `Added ${LABEL[coll]} ${itemName(coll, b, id)}`, detail: null });
    else if (!b) out.push({ action: `${LABEL[coll]}.remove`, entity: coll, id, summary: `Removed ${LABEL[coll]} ${itemName(coll, a, id)}`, detail: null });
    else {
      const changes = fieldChanges(a, b);
      out.push({ action: `${LABEL[coll]}.update`, entity: coll, id, summary: `Changed ${LABEL[coll]} ${itemName(coll, b, id)}: ${Object.keys(changes).join(', ')}`, detail: { changes } });
    }
  }
  return out;
}

// actor: who to record in the activity log (the signed-in user); users are in the same database.
// Every store opened by this process, so tests (and shutdown) can release the database files; Windows can't delete an open file.
const OPEN_STORES = new Set();
const closeAll = () => { for (const close of [...OPEN_STORES]) close(); };

function createStore(dataDir, { fileName = DB_NAME, actor = () => ACTOR, onAuditHead = null } = {}) {
  let db = null;
  let dbPath = null;

  const dbFile = () => path.join(dataDir(), fileName);
  function open() {
    const file = dbFile();
    if (db && dbPath === file) return db;
    if (db) close();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const d = new DatabaseSync(file);
    try {
      // One file, rolled back by the journal if the app stops mid-write; FULL makes each commit reach the disk.
      d.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
      d.exec(SCHEMA);
      upgradeAuditChain(d);
      if (d.prepare('PRAGMA user_version').get().user_version < SCHEMA_VERSION) d.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    } catch (e) {
      try { d.close(); } catch { /* ignore */ } // never keep a half-opened (damaged) database around
      throw e;
    }
    db = d;
    dbPath = file;
    return db;
  }
  // Databases from before the chain: add the column and hash the existing entries (the chain starts there).
  function upgradeAuditChain(d) {
    if (!d.prepare('PRAGMA table_info(audit_log)').all().some(c => c.name === 'hash')) d.exec('ALTER TABLE audit_log ADD COLUMN hash TEXT');
    if (!d.prepare('SELECT 1 FROM audit_log WHERE hash IS NULL LIMIT 1').get()) return;
    d.exec('BEGIN IMMEDIATE');
    try {
      let prev = '';
      for (const r of d.prepare('SELECT * FROM audit_log ORDER BY id').all()) {
        const h = r.hash ?? rowHash(prev, r);
        if (r.hash === null) d.prepare('UPDATE audit_log SET hash = ? WHERE id = ?').run(h, r.id);
        prev = h;
      }
      d.exec('COMMIT');
    } catch (e) { try { d.exec('ROLLBACK'); } catch { /* none */ } throw e; }
  }
  function close() {
    if (db) { try { db.close(); } catch { /* already closed */ } }
    db = null;
    dbPath = null;
  }
  OPEN_STORES.add(close);

  let depth = 0;
  function tx(fn) {
    const d = open();
    if (depth) return fn(d);
    d.exec('BEGIN IMMEDIATE');
    depth++;
    try {
      const result = fn(d);
      d.exec('COMMIT');
      return result;
    } catch (e) {
      try { d.exec('ROLLBACK'); } catch { /* nothing open */ }
      throw e;
    } finally { depth--; }
  }

  // SQLite's own check of the whole file: ['ok'] when healthy, otherwise a list of problems.
  const integrityCheck = () => open().prepare('PRAGMA integrity_check').all().map(r => String(Object.values(r)[0]));

  // The newest timestamp in the data (activity log, uploads), in ms: the clock is never trusted to be earlier than this.
  function latestActivity() {
    const at = open().prepare('SELECT MAX(at) AS m FROM audit_log').get().m;
    const up = open().prepare('SELECT MAX(uploaded_at) AS m FROM months').get().m;
    return Math.max(Date.parse(at) || 0, Date.parse(up) || 0);
  }

  const getMeta = key => open().prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
  const setMeta = (key, value) => tx(d => d.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value));

  // ---------- Activity log ----------
  function logAudit({ action, entity = null, id = null, summary = '', detail = null, at = new Date(), by = null }) {
    const head = tx(d => {
      const row = {
        at: at.toISOString(), actor: by || actor() || ACTOR, action, entity, entity_id: id === null ? null : String(id),
        summary, detail: detail ? JSON.stringify(detail) : null,
      };
      const prev = d.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get()?.hash ?? '';
      const hash = rowHash(prev, row);
      const r = d.prepare('INSERT INTO audit_log (at, actor, action, entity, entity_id, summary, detail, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(row.at, row.actor, row.action, row.entity, row.entity_id, row.summary, row.detail, hash);
      return { id: Number(r.lastInsertRowid), hash };
    });
    if (onAuditHead) { try { onAuditHead(head); } catch { /* the anchor is a bonus, never a reason to fail */ } }
  }
  const auditHead = () => { const r = open().prepare('SELECT id, hash FROM audit_log ORDER BY id DESC LIMIT 1').get(); return r ? { id: r.id, hash: r.hash } : null; };

  // Walks the whole chain. `anchor` ({id, hash}) is a copy of the newest entry kept outside the database, which
  // also catches entries cut off the end. -> {ok, checked, issues: [text]}
  function verifyAuditChain(anchor = null) {
    const issues = [];
    let prev = '';
    let checked = 0;
    let broken = null;
    for (const r of open().prepare('SELECT * FROM audit_log ORDER BY id').all()) {
      if (broken === null && r.hash !== rowHash(prev, r)) broken = r.id;
      prev = r.hash;
      checked++;
    }
    if (broken !== null) issues.push(`Activity log entry #${broken} was changed, or an entry before it was removed — the log from there on can't be trusted`);
    if (anchor?.id) {
      const row = open().prepare('SELECT hash FROM audit_log WHERE id = ?').get(anchor.id);
      if (!row) issues.push(`Activity log entries from #${anchor.id} on are missing — the log was cut short`);
      else if (row.hash !== anchor.hash) issues.push(`Activity log entry #${anchor.id} doesn't match the copy StaffPay kept — it was altered`);
    }
    return { ok: !issues.length, checked, issues };
  }
  // The admin has looked at it and accepts the log as it is: hash everything again from the start.
  function resealAudit() {
    tx(d => {
      let prev = '';
      for (const r of d.prepare('SELECT * FROM audit_log ORDER BY id').all()) {
        const h = rowHash(prev, r);
        d.prepare('UPDATE audit_log SET hash = ? WHERE id = ?').run(h, r.id);
        prev = h;
      }
    });
    return auditHead();
  }
  // Staff in the database that the app never added: not there when the trail started (`baseline`: ids at that point)
  // and with no "staff added" entry in the activity log — i.e. rows put in the file directly.
  function unexplainedStaff(baseline = []) {
    const known = new Set(baseline.map(String));
    for (const r of open().prepare("SELECT entity_id FROM audit_log WHERE action = 'staff.add'").all()) known.add(String(r.entity_id));
    return open().prepare('SELECT id, name FROM staff').all().filter(r => !known.has(String(r.id))).map(r => ({ id: r.id, name: r.name || r.id }));
  }

  // Newest first; pass the last id you got as `before` for the next page.
  function listAudit({ limit = 100, before = null } = {}) {
    const n = Math.min(500, Math.max(1, Number(limit) || 100));
    const rows = before
      ? open().prepare('SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT ?').all(Number(before), n)
      : open().prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(n);
    return rows.map(r => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
  }

  // ---------- Users ----------
  // The database always keeps at least one active admin once accounts exist (changes that would remove the last
  // one are refused).
  const userRow = r => r && ({ ...r, perms: r.perms ? JSON.parse(r.perms) : [], active: Boolean(r.active), must_change: Boolean(r.must_change) });
  const countUsers = () => open().prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const listUsers = () => open().prepare('SELECT * FROM users ORDER BY role, username').all().map(userRow);
  const getUser = id => userRow(open().prepare('SELECT * FROM users WHERE id = ?').get(String(id)));
  const getUserByName = username => userRow(open().prepare('SELECT * FROM users WHERE username = ?').get(String(username).toLowerCase()));
  const activeAdmins = (d, exceptId = '') => d.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND id <> ?").get(exceptId).n;
  const refuse = msg => { throw Object.assign(new Error(msg), { status: 400 }); };

  function createUser({ id, username, name, role, perms = [], password_salt, password_hash, must_change = false }) {
    return tx(d => {
      if (d.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) refuse('That username is already taken');
      d.prepare('INSERT INTO users (id, username, name, role, perms, password_salt, password_hash, active, must_change, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)')
        .run(id, username, name, role, JSON.stringify(perms), password_salt, password_hash, must_change ? 1 : 0, new Date().toISOString());
      return getUser(id);
    });
  }
  // patch: any of name, username, role, perms, active, must_change, password_salt, password_hash, last_login.
  function updateUser(id, patch) {
    return tx(d => {
      const cur = getUser(id);
      if (!cur) refuse('Unknown user');
      const next = { ...cur, ...patch };
      if (patch.username !== undefined && patch.username !== cur.username && d.prepare('SELECT 1 FROM users WHERE username = ?').get(patch.username)) refuse('That username is already taken');
      if (cur.role === 'admin' && cur.active && (next.role !== 'admin' || !next.active) && activeAdmins(d, cur.id) === 0) refuse('There must be at least one active admin');
      d.prepare('UPDATE users SET username = ?, name = ?, role = ?, perms = ?, password_salt = ?, password_hash = ?, active = ?, must_change = ?, last_login = ? WHERE id = ?')
        .run(next.username, next.name, next.role, JSON.stringify(next.perms || []), next.password_salt, next.password_hash, next.active ? 1 : 0, next.must_change ? 1 : 0, next.last_login ?? null, cur.id);
      return getUser(id);
    });
  }
  function deleteUser(id) {
    tx(d => {
      const cur = getUser(id);
      if (!cur) refuse('Unknown user');
      if (cur.role === 'admin' && cur.active && activeAdmins(d, cur.id) === 0) refuse('There must be at least one active admin');
      d.prepare('DELETE FROM users WHERE id = ?').run(cur.id);
    });
  }

  // ---------- Settings ----------
  function readCollection(coll) {
    const spec = SPEC[coll];
    const rows = open().prepare(`SELECT * FROM ${spec.table}${spec.ordered ? ' ORDER BY position' : ''}`).all();
    if (spec.ordered) return rows.map(r => fromRow(spec, r));
    return Object.fromEntries(rows.map(r => [r.id, fromRow(spec, r)]));
  }

  // The settings object as the app has always used it ({} when nothing is saved yet).
  function readSettings() {
    const d = open();
    const out = {};
    for (const r of d.prepare('SELECT key, json FROM settings').all()) out[r.key] = JSON.parse(r.json);
    const shifts = readCollection('shifts');
    const staff = readCollection('staff');
    const companies = readCollection('companies');
    const advances = readCollection('advances');
    const holidays = readCollection('holidays');
    const empty = !Object.keys(out).length && !shifts.length && !Object.keys(staff).length && !Object.keys(companies).length && !Object.keys(advances).length && !Object.keys(holidays).length;
    if (empty) return {};
    if (shifts.length) out.shifts = shifts;
    return { ...out, staff, companies, advances, holidays };
  }

  function upsert(coll, id, obj, position) {
    const spec = SPEC[coll];
    const row = toRow(spec, obj);
    const cols = ['id', ...(spec.ordered ? ['position'] : []), ...spec.cols, ...spec.json, 'extra'];
    const values = cols.map(c => (c === 'id' ? id : c === 'position' ? position : row[c] ?? null));
    open().prepare(`INSERT OR REPLACE INTO ${spec.table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...values);
  }

  // Saves the whole settings object, writing only what changed, and logs each change (audit: false to skip,
  // e.g. when undoing). `label` is the app's own description of the edit.
  function writeSettings(settings, { audit = true, label = '' } = {}) {
    const next = settings || {};
    tx(d => {
      const before = readSettings();
      const events = [];

      const kvKeys = Object.keys(next).filter(k => !COLLECTIONS.includes(k));
      for (const k of kvKeys) {
        if (canon(before[k]) === canon(next[k]) && k in before) continue;
        d.prepare('INSERT INTO settings (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json').run(k, JSON.stringify(next[k]));
        if (k === 'rules') {
          const changes = fieldChanges(before.rules, next.rules);
          if (Object.keys(changes).length) events.push({ action: 'rules.update', entity: 'rules', id: 'default', summary: `Changed default salary rules: ${Object.keys(changes).join(', ')}`, detail: { changes } });
        }
      }
      for (const k of Object.keys(before)) {
        if (!COLLECTIONS.includes(k) && !(k in next)) d.prepare('DELETE FROM settings WHERE key = ?').run(k);
      }

      for (const coll of COLLECTIONS) {
        const spec = SPEC[coll];
        if (spec.ordered) {
          const oldList = before.shifts || [];
          const newList = Array.isArray(next.shifts) ? next.shifts : [];
          if (canon(oldList) === canon(newList)) continue;
          const keep = new Set(newList.map(s => String(s.id)));
          for (const s of oldList) if (!keep.has(String(s.id))) d.prepare('DELETE FROM shifts WHERE id = ?').run(String(s.id));
          newList.forEach((s, i) => upsert('shifts', String(s.id), s, i));
          const byId = list => Object.fromEntries(list.map(s => [String(s.id), s]));
          events.push(...diffCollection('shifts', byId(oldList), byId(newList)));
          continue;
        }
        const oldMap = before[coll] || {};
        const newMap = next[coll] || {};
        for (const id of Object.keys(oldMap)) if (!(id in newMap)) d.prepare(`DELETE FROM ${spec.table} WHERE id = ?`).run(id);
        for (const [id, obj] of Object.entries(newMap)) if (!oldMap[id] || canon(oldMap[id]) !== canon(obj)) upsert(coll, id, obj);
        events.push(...diffCollection(coll, oldMap, newMap));
      }

      if (audit) for (const e of events) logAudit({ action: e.action, entity: e.entity, id: e.id, summary: e.summary, detail: { ...(label && { label }), ...e.detail } });
    });
  }

  // ---------- Months ----------
  const checkMonth = m => {
    if (!MONTH.test(String(m))) throw Object.assign(new Error('Invalid month'), { status: 400 });
    return String(m);
  };

  // Newest first.
  const listMonths = () => open().prepare('SELECT month FROM months ORDER BY month DESC').all().map(r => r.month);

  function loadMonth(m) {
    if (!m) return null;
    const row = open().prepare('SELECT * FROM months WHERE month = ?').get(checkMonth(m));
    if (!row) return null;
    return {
      month: row.month, file: row.file ?? undefined, uploaded_at: row.uploaded_at ?? undefined,
      parsed: JSON.parse(row.parsed),
      edits: { days: {}, adjustments: {}, paid: {}, ...JSON.parse(row.edits) },
      locked: row.locked_at ? { at: row.locked_at, report: JSON.parse(row.locked_report) } : null,
    };
  }
  function saveMonth(rec) {
    checkMonth(rec.month);
    tx(d => d.prepare(`INSERT OR REPLACE INTO months (month, file, uploaded_at, parsed, edits, locked_at, locked_report) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(rec.month, rec.file ?? null, rec.uploaded_at ?? null, JSON.stringify(rec.parsed), JSON.stringify(rec.edits || {}),
        rec.locked?.at ?? null, rec.locked ? JSON.stringify(rec.locked.report) : null));
  }
  const deleteMonth = m => tx(d => d.prepare('DELETE FROM months WHERE month = ?').run(checkMonth(m)));

  // The open month: the one chosen last, else the newest.
  function activeMonth() {
    const months = listMonths();
    const chosen = getMeta('active_month');
    return months.includes(chosen) ? chosen : months[0] || null;
  }
  const setActive = m => setMeta('active_month', m);

  // ---------- Import from the old JSON files ----------
  const legacyFiles = () => {
    const dir = dataDir();
    const files = ['settings.json', 'meta.json', 'current_upload.json'].filter(f => fs.existsSync(path.join(dir, f)));
    let months = [];
    try { months = fs.readdirSync(path.join(dir, 'months')).filter(n => /^\d{4}-(0[1-9]|1[0-2])\.json$/.test(n)); } catch { /* none */ }
    return [...files, ...months.map(n => `months/${n}`)];
  };
  const hasData = () => Boolean(Object.keys(readSettings()).length) || listMonths().length > 0;

  // Imports the JSON files into an empty database, checks every value came across, then moves the files to
  // <data folder>/legacy-json/<timestamp>/. -> null (nothing to import), {skipped} or {staff, months, moved_to}.
  function migrateFromJson({ now = new Date() } = {}) {
    const files = legacyFiles();
    if (!files.length) return null;
    if (hasData()) return { skipped: true };
    const dir = dataDir();
    const rawSettings = readJson(path.join(dir, 'settings.json'), null);
    const rawMeta = readJson(path.join(dir, 'meta.json'), {});
    const months = files.filter(f => f.startsWith('months/')).map(f => readJson(path.join(dir, f), null)).filter(r => r?.month && r.parsed);
    // Before month history, the single sheet lived in current_upload.json.
    const legacyUpload = readJson(path.join(dir, 'current_upload.json'), null);
    if (legacyUpload?.parsed) {
      const month = reportMonth(legacyUpload.parsed);
      if (MONTH.test(month) && !months.some(r => r.month === month)) {
        months.push({ month, file: legacyUpload.file, uploaded_at: legacyUpload.uploaded_at, parsed: legacyUpload.parsed, edits: {}, locked: null });
      }
    }
    if (files.includes('settings.json') && !rawSettings) throw new Error('settings.json could not be read — nothing was migrated');

    tx(() => {
      if (rawSettings) writeSettings(rawSettings, { audit: false });
      for (const rec of months) saveMonth(rec);
      if (rawMeta.active_month) setMeta('active_month', rawMeta.active_month);
      else if (months.length) setMeta('active_month', months.map(r => r.month).sort().at(-1));

      // Everything must read back identical, or nothing is kept.
      if (rawSettings) {
        const back = readSettings();
        for (const k of Object.keys(rawSettings)) {
          const want = k === 'shifts' && !(rawSettings.shifts || []).length ? undefined : rawSettings[k];
          if (canon(back[k]) !== canon(want)) throw new Error(`Migration check failed for "${k}" — nothing was migrated`);
        }
      }
      for (const rec of months) {
        const back = loadMonth(rec.month);
        const want = { ...rec, edits: { days: {}, adjustments: {}, paid: {}, ...rec.edits }, locked: rec.locked || null };
        for (const k of ['parsed', 'edits', 'locked']) {
          if (canon(back[k]) !== canon(want[k])) throw new Error(`Migration check failed for ${rec.month} — nothing was migrated`);
        }
      }
      logAudit({ action: 'system.migrated', summary: `Moved existing data into the database (${Object.keys(rawSettings?.staff || {}).length} staff, ${months.length} month${months.length === 1 ? '' : 's'})`, at: now });
    });

    // Keep the originals, out of the way.
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    const dest = path.join(dir, 'legacy-json', stamp);
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(dest, f)), { recursive: true });
      fs.renameSync(path.join(dir, f), path.join(dest, f));
    }
    try { fs.rmdirSync(path.join(dir, 'months')); } catch { /* not empty or gone */ }
    return { staff: Object.keys(rawSettings?.staff || {}).length, months: months.length, moved_to: dest };
  }

  return {
    dbFile, close, tx, getMeta, setMeta, integrityCheck, latestActivity,
    readSettings, writeSettings, logAudit, listAudit, auditHead, verifyAuditChain, resealAudit, unexplainedStaff,
    listMonths, loadMonth, saveMonth, deleteMonth, activeMonth, setActive,
    legacyFiles, hasData, migrateFromJson,
    countUsers, listUsers, getUser, getUserByName, createUser, updateUser, deleteUser,
  };
}

// Opens `file` read-only and checks it is an intact StaffPay database -> {staff, months} or throws.
function checkDbFile(file) {
  let d;
  try {
    d = new DatabaseSync(file, { readOnly: true });
    const ok = d.prepare('PRAGMA integrity_check').get();
    if (Object.values(ok)[0] !== 'ok') throw new Error('integrity check failed');
    const staff = d.prepare('SELECT COUNT(*) AS n FROM staff').get().n;
    const months = d.prepare('SELECT COUNT(*) AS n FROM months').get().n;
    d.prepare('SELECT key, json FROM settings LIMIT 1').all();
    return { staff, months };
  } catch (e) {
    throw Object.assign(new Error(`The database in this backup is damaged (${e.message}) — nothing was restored`), { status: 400 });
  } finally { try { d?.close(); } catch { /* ignore */ } }
}

module.exports = { createStore, closeAll, checkDbFile, readJson, writeJson, canon, MONTH, DB_NAME };
