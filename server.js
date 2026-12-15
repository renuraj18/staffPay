const express = require('express');
const multer = require('multer');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { exec } = require('child_process');
const { DEFAULT_RULES, normalizeSettings, cleanWeeks, parseWorkbook, parseSheets, calculatePayroll, advanceSummary, resolveStaffIds, reportMonth,
  renumberDuplicateIds, applyPaid, SETTINGS_VERSION, DAY_FIXES, ADJUST_KINDS } = require('./lib/payroll');
const { pdfToSheets } = require('./lib/pdf');
const { buildWorkbook, buildBankTransfer, monthLabel } = require('./lib/export');
const { buildSlipPdf, buildSlips, buildSlipsPdf, buildSlipsZip, slipName } = require('./lib/slip');
const { monthDir, defaultOutputDir, cleanDir, pickFolder, openFolder } = require('./lib/folders');
const { versionInfo, canSelfUpdate, downloadUpdate, runUpdater } = require('./lib/update');
const { createBackup, runDailyBackup, pruneDailyBackups, listBackups, restoreBackup, dataFiles } = require('./lib/backup');
const { checkHealth } = require('./lib/health');
const { createStore, readJson, writeJson, MONTH: MONTH_RE } = require('./lib/store');
const { buildStaffWorkbook, parseStaffWorkbook } = require('./lib/staffio');
const { buildReports } = require('./lib/reports');
const auth = require('./lib/auth');
const rbac = require('./lib/rbac');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const license = require('./lib/license');
const cloud = require('./lib/cloud');
const licenseKeys = require('./lib/license-keys');
const pkg = require('./package.json');

const PORT = Number(process.env.PORT || 8000);
const URL = `http://127.0.0.1:${PORT}`;
// Packaged Windows app (pkg sets process.pkg): keep data in the user's profile so
// reinstalling or updating never touches it. From source: ./data.
const PACKAGED = Boolean(process.pkg);
const DEFAULT_DATA_DIR = PACKAGED ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'StaffPay', 'data') : path.join(__dirname, 'data');
// App choices live outside the data folder (it can be moved): {data_dir, output_dir, backup_dir, auto_update, pin}.
const CONFIG_FILE = PACKAGED ? path.join(path.dirname(DEFAULT_DATA_DIR), 'config.json') : path.join(DEFAULT_DATA_DIR, 'config.json');
const DATA_DIR_LOCKED = Boolean(process.env.STAFFPAY_DATA_DIR);
let config = readJson(CONFIG_FILE, {});
let DATA_DIR = process.env.STAFFPAY_DATA_DIR || config.data_dir || DEFAULT_DATA_DIR;
const outputDir = () => config.output_dir || defaultOutputDir();
const backupDir = () => config.backup_dir || path.join(defaultOutputDir(), 'Backups');
const autoUpdate = () => config.auto_update !== false;
const autoBackup = () => config.auto_backup !== false;
const DEFAULT_BACKUP_KEEP = 14;
const backupKeep = () => (Number.isInteger(config.backup_keep) && config.backup_keep >= 1 ? Math.min(365, config.backup_keep) : DEFAULT_BACKUP_KEEP);
fs.mkdirSync(DATA_DIR, { recursive: true });
// The signed-in user of the request being handled (for the activity log), kept across awaits.
const requestContext = new AsyncLocalStorage();
// A copy of the newest activity-log entry is kept in config.json (outside the database), so entries cut off the end
// of the log are noticed too. Written at most every half second.
let pendingHead = null;
let headTimer = null;
// A different database is now in use (restore, other data folder): its log gets its own copy.
const resetAuditAnchor = () => { pendingHead = null; delete config.audit_head; };
function keepAuditHead(head) {
  pendingHead = head;
  if (headTimer) return;
  headTimer = setTimeout(() => {
    headTimer = null;
    if (pendingHead) { config.audit_head = pendingHead; try { saveConfig(); } catch { /* read-only config */ } }
  }, 500);
  headTimer.unref();
}
const store = createStore(() => DATA_DIR, { actor: () => requestContext.getStore()?.user?.username || 'local user', onAuditHead: keepAuditHead });
// Activity log entry; a failure to log never blocks the change itself.
function audit(action, summary, extra = {}) {
  try { store.logAudit({ action, summary, ...extra }); } catch (e) { console.error('Activity log failed:', e.message); }
}

// ---------- Licensing: a signed key tied to this computer, or the 14-day trial. All of it works offline. ----------
// The trial start is kept, sealed, in three independent places (config.json, the database, and the Windows registry
// in the packaged app); the earliest genuine one wins and a missing one is repaired. See lib/license.js.
// Installs from before the offline trial kept the start in config.trial_local (and a server token): carry the start
// over, once, so nobody gets a fresh trial or loses days, then drop the old fields.
if (config.trial_local || config.trial_token) {
  const started = Date.parse(config.trial_local?.started);
  if (!config.trial_mark && Number.isFinite(started)) config.trial_mark = license.sealTrial(started);
  delete config.trial_local;
  delete config.trial_token;
  try { saveConfig(); } catch { /* read-only config: tried again next start */ }
}
const trialStores = [
  { name: 'config.json', read: () => config.trial_mark, write: v => { config.trial_mark = v; saveConfig(); } },
  { name: 'database', read: () => store.getMeta('trial_mark'), write: v => store.setMeta('trial_mark', v) },
  ...(PACKAGED || process.env.STAFFPAY_TRIAL_OS === '1' ? [license.osTrialStore()] : []),
];
const licensing = license.createLicensing({
  getConfig: () => config, saveConfig: () => saveConfig(),
  stores: trialStores,
  // The clock can't be wound back past the newest activity-log / upload time, or the last time Cloudflare told us.
  floors: [() => store.latestActivity(), () => config.cloud?.server_time || 0],
  // A signed "suspended / revoked" reply from your Cloudflare Worker, kept in two places (see lib/license.js).
  notices: [
    { name: 'config.json', read: () => config.cloud_notice, write: v => { if (v) config.cloud_notice = v; else delete config.cloud_notice; saveConfig(); } },
    { name: 'database', read: () => store.getMeta('cloud_notice'), write: v => store.setMeta('cloud_notice', v || '') },
  ],
  seen: { read: () => Number(store.getMeta('last_seen')) || 0, write: v => store.setMeta('last_seen', String(v)) },
});
// The optional Cloudflare check (see lib/cloud.js): off unless a Worker address and its public key are built in.
const CLOUD_URL = String(process.env.STAFFPAY_CLOUD_URL || pkg.licenseCloud || '').replace(/\/$/, '');
const cloudEnabled = () => Boolean(CLOUD_URL && licenseKeys.cloud);
const iso = ms => (ms ? new Date(ms).toISOString() : null);
const cloudView = () => ({ configured: cloudEnabled(), last_ok: iso(config.cloud?.last_ok), last_try: iso(config.cloud?.last_try), status: config.cloud?.status || null, message: config.cloud?.message || '', error: config.cloud?.last_error || '' });
const licenseView = settings => ({ ...licensing.status(), cloud: cloudView(), employees_used: license.activeEmployees(settings), companies_used: license.activeCompanies(settings) });
// People actually being paid: active staff, or anyone in the open month's sheet with attendance (present, half day
// or paid leave). Counting the sheet means marking staff as "left" in the database doesn't hide people who are
// still being paid, while genuine leavers still listed by the device (no attendance) don't use up a place.
function seatsInUse(settings = loadSettings()) {
  const report = currentReport(settings);
  const paid = (report?.employees || []).filter(e => (e.present_days || 0) + (e.half_days || 0) + (e.leave_days || 0) > 0).length;
  return Math.max(license.activeEmployees(settings), paid);
}
// Salary exports, slips and freezing a month stop while more people are in use than the license allows.
const SEAT_GATED = req => (req.method === 'GET' && /(export\.xlsx|bank-transfer\.xlsx|slip\.pdf|slips\.zip|slips\.pdf)$/.test(req.path))
  || (req.method === 'POST' && (req.path === '/slips/save' || /^\/months\/[^/]+\/lock$/.test(req.path)));
const LOCK_TEXT = {
  trial_expired: 'Your 14-day trial has ended. Enter a license key to keep using StaffPay.',
  license_expired: 'Your license has expired. Enter a renewed license key to keep using StaffPay.',
  license_revoked: 'This license has been withdrawn by your supplier.',
  license_suspended: 'This license has been suspended by your supplier.',
  trial_tampered: 'StaffPay can\'t tell when your trial started (its record was changed or damaged). Enter a license key, or ask your supplier for one.',
};
// New staff past the licensed employee count are refused; staff who left (left_on) don't count. Editing or
// removing people is always allowed, even when a customer is already over (e.g. after a downgrade).
function assertSeats(before, after) {
  const max = licensing.status().max_employees;
  if (max === null || max === undefined || after <= max || after <= before) return;
  throw Object.assign(new Error(`Your license allows ${max} employees and this would make ${after}. Mark staff who left, or ask for a larger license.`), { status: 402, licenseCode: 'license_limit' });
}

// Same for companies: adding one past the licensed number is refused; removing or editing is always fine.
function assertCompanies(before, after) {
  const max = licensing.status().max_companies;
  if (max === null || max === undefined || after <= max || after <= before) return;
  throw Object.assign(new Error(`Your license allows ${max} compan${max === 1 ? 'y' : 'ies'} and this would make ${after}. Remove a company, or ask for a larger license.`), { status: 402, licenseCode: 'license_limit' });
}

const thisMonth = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const activeRecord = () => store.loadMonth(store.activeMonth());

function loadSettings() {
  const settings = normalizeSettings(store.readSettings());
  const rec = activeRecord();
  return rec ? registerStaff(settings, rec.parsed) : settings;
}

// A month's report: the frozen copy when the month is locked, else recalculated from today's settings
// (so changes apply to open months). Payment status always comes from edits.paid.
function monthReport(rec, settings) {
  if (!rec) return null;
  const meta = { file: rec.file, uploaded_at: rec.uploaded_at, locked: rec.locked?.at || null };
  if (rec.locked?.report) return { ...applyPaid(rec.locked.report, rec.edits.paid), ...meta };
  return { ...calculatePayroll(rec.parsed, settings, rec.edits), ...meta };
}
const currentReport = (settings = loadSettings()) => monthReport(activeRecord(), settings);

function monthsSummary(settings) {
  return store.listMonths().map(m => {
    const rec = store.loadMonth(m);
    const r = monthReport(rec, settings);
    return {
      month: m, file: rec.file, uploaded_at: rec.uploaded_at, locked: rec.locked?.at || null,
      employees: r.employees.length, net: r.totals.net_salary, paid_count: r.totals.paid_count || 0,
    };
  });
}

// Advances are listed for the open month (or this month when nothing is uploaded).
function stateResponse(settings) {
  const report = currentReport(settings);
  const month = report?.month || thisMonth();
  return {
    settings, report, month, advances: advanceSummary(settings.advances, month),
    months: monthsSummary(settings), active_month: store.activeMonth(), undo: undoStack.at(-1)?.label || null,
    license: licenseView(settings),
    health: healthState && { level: healthState.level, checked_at: healthState.checked_at, alerts: healthState.alerts || [] },
  };
}

// Make sure every employee in the sheet has a staff entry (keeps the name current). parsed.employees[].id
// is already the staff key (resolveStaffIds), so this never renames a different person's record.
function registerStaff(settings, parsed) {
  for (const e of parsed.employees) {
    const cur = { shift_id: settings.shifts[0].id, ...settings.staff[e.id], name: e.name };
    if (e.device_id && e.device_id !== e.id) cur.device_id = e.device_id;
    settings.staff[e.id] = cur;
  }
  return settings;
}

// ---------- Undo ----------
// Before each change the settings, open month and the months it touches are copied into memory; "Undo" puts them back.
const undoStack = [];
function snapshot(label, months = [store.activeMonth()]) {
  undoStack.push({
    label, dataDir: DATA_DIR, settings: store.readSettings(), active: store.getMeta('active_month'),
    months: Object.fromEntries(months.filter(Boolean).map(m => [m, store.loadMonth(m)])),
  });
  if (undoStack.length > 20) undoStack.shift();
}
// Runs a change with an undo point that is dropped again when the change is refused.
function undoable(label, months, fn) {
  snapshot(label, months);
  try { return fn(); } catch (e) { undoStack.pop(); throw e; }
}

// Async route handlers: Express 4 doesn't catch their rejections.
const handle = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

class BadRequest extends Error { constructor(msg) { super(msg); this.status = 400; } }
const TIME = /^([01]?\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const IFSC = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const ACCOUNT = /^[0-9A-Z]{6,20}$/;
// Bank fields: '' clears; IFSC upper-cased, spaces removed from account numbers.
function bankField(v, kind) {
  const raw = String(v ?? '').trim();
  if (kind === 'account_number') {
    const s = raw.replace(/[\s-]/g, '').toUpperCase();
    if (s && !ACCOUNT.test(s)) throw new BadRequest('Account number must be 6–20 digits');
    return s;
  }
  if (kind === 'ifsc') {
    const s = raw.toUpperCase();
    if (s && !IFSC.test(s)) throw new BadRequest('IFSC must be 11 characters, like SBIN0001234');
    return s;
  }
  return raw.slice(0, 100);
}
const BANK_FIELDS = ['account_name', 'account_number', 'ifsc'];
function nonNegative(v, label) {
  const n = Number(v);
  if (v === '' || v === null || !Number.isFinite(n) || n < 0) throw new BadRequest(`${label} must be a number of 0 or more`);
  return n;
}

// Validate a partial rules patch into `target` (the default rules or a company's own rules).
function applyRules(target, patch) {
  for (const [k, v] of Object.entries(patch || {})) {
    if (!(k in DEFAULT_RULES)) continue;
    if (k === 'sunday_logout_time') {
      if (!TIME.test(String(v))) throw new BadRequest('Sunday finish time must be HH:MM');
      target[k] = String(v);
      continue;
    }
    if (k === 'late_mode') {
      if (!['fine', 'hourly'].includes(v)) throw new BadRequest('Late arrival must be a fine or an hourly deduction');
      target[k] = v;
      continue;
    }
    if (k === 'overtime_mode') {
      if (!['hourly', 'fixed'].includes(v)) throw new BadRequest('Overtime must be paid at the hourly rate or a fixed rate');
      target[k] = v;
      continue;
    }
    if (k === 'saturday_off_weeks') {
      // The Saturdays of the month that are weekly offs: a list of 1–5 (the form sends it as 'none', 'all' or "2,4").
      const list = Array.isArray(v) ? v : String(v).split(',').map(x => x.trim()).filter(Boolean);
      if (list.some(n => ![1, 2, 3, 4, 5].includes(Number(n)))) throw new BadRequest('Saturdays are numbered 1 to 5 (1st to 5th of the month)');
      target[k] = cleanWeeks(list);
      continue;
    }
    if (k === 'offday_work_rate') {
      const n = nonNegative(v, 'Extra pay for working a day off');
      if (n > 5) throw new BadRequest('Extra pay for working a day off is at most 5 days');
      target[k] = n;
      continue;
    }
    if (['sunday_off', 'device_weekoffs', 'device_holidays', 'missing_punch_as_leave', 'overtime_pay', 'early_leave'].includes(k)) { target[k] = v === true || Number(v) === 1 ? 1 : 0; continue; }
    target[k] = nonNegative(v, k.replace(/_/g, ' '));
    if (['salary_divisor', 'late_hour_block', 'overtime_block_minutes'].includes(k) && target[k] === 0) throw new BadRequest(`${k.replace(/_/g, ' ')} must be more than 0`);
  }
  return target;
}

function applyPatch(settings, body) {
  applyRules(settings.rules, body.rules);

  if (body.shifts !== undefined) {
    if (!Array.isArray(body.shifts) || !body.shifts.length) throw new BadRequest('Keep at least one shift');
    const seen = new Set();
    settings.shifts = body.shifts.map(s => {
      const name = String(s.name || '').trim();
      if (!name) throw new BadRequest('Every shift needs a name');
      if (!TIME.test(s.login_time || '') || !TIME.test(s.logout_time || '')) throw new BadRequest(`${name}: times must be HH:MM`);
      let id = String(s.id || '').trim() || `shift_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      if (seen.has(id)) throw new BadRequest('Duplicate shift id');
      seen.add(id);
      return { id, name, login_time: s.login_time, logout_time: s.logout_time, grace_minutes: nonNegative(s.grace_minutes ?? 0, `${name} grace`) };
    });
    // Staff in a deleted shift move to the first shift.
    for (const s of Object.values(settings.staff)) if (!seen.has(s.shift_id)) s.shift_id = settings.shifts[0].id;
  }

  // holidays: {'YYYY-MM-DD': {name, type: 'public' | 'local', companies: [ids]} | null}; companies empty = everyone.
  for (const [date, patch] of Object.entries(body.holidays || {})) {
    if (!DATE.test(date)) throw new BadRequest('A holiday needs a valid date');
    if (patch === null) { delete settings.holidays[date]; continue; }
    const name = String(patch.name ?? settings.holidays[date]?.name ?? '').trim().slice(0, 60);
    if (!name) throw new BadRequest('Give the holiday a name, e.g. Diwali');
    const type = patch.type === undefined ? settings.holidays[date]?.type || 'public' : patch.type;
    if (!['public', 'local'].includes(type)) throw new BadRequest('A holiday is public or local');
    const companies = patch.companies === undefined ? settings.holidays[date]?.companies || [] : patch.companies;
    if (!Array.isArray(companies) || companies.some(c => !body.companies?.[c] && !settings.companies[c])) throw new BadRequest('Unknown company for this holiday');
    settings.holidays[date] = { name, type, ...(companies.length ? { companies: companies.map(String) } : {}) };
  }

  // companies: {id: {name, bank_name, account_name, account_number, ifsc} | null}; deleting unassigns its staff.
  for (const [id, patch] of Object.entries(body.companies || {})) {
    if (!/^[\w-]{1,64}$/.test(id)) throw new BadRequest('Invalid company id');
    if (patch === null) {
      delete settings.companies[id];
      for (const s of Object.values(settings.staff)) if (s.company_id === id) delete s.company_id;
      for (const [date, h] of Object.entries(settings.holidays)) {
        if (!h.companies?.includes(id)) continue;
        const left = h.companies.filter(c => c !== id);
        if (left.length) h.companies = left; else delete settings.holidays[date]; // a holiday only for that company goes with it
      }
      continue;
    }
    const cur = { ...settings.companies[id] };
    if (patch.name !== undefined) cur.name = String(patch.name).trim().slice(0, 100);
    if (!cur.name) throw new BadRequest('Give the company a name');
    if (patch.bank_name !== undefined) cur.bank_name = bankField(patch.bank_name, 'bank_name');
    for (const k of BANK_FIELDS) if (patch[k] !== undefined) cur[k] = bankField(patch[k], k);
    // rules: partial patch of the company's own salary rules; true starts them from the defaults; null = use the defaults.
    if (patch.rules === null) delete cur.rules;
    else if (patch.rules !== undefined) {
      const base = cur.rules || { ...settings.rules };
      cur.rules = patch.rules === true ? base : applyRules(base, patch.rules);
    }
    settings.companies[id] = cur;
  }

  const shiftIds = new Set(settings.shifts.map(s => s.id));
  for (const [id, patch] of Object.entries(body.staff || {})) {
    if (patch === null) { delete settings.staff[id]; continue; }
    if (!settings.staff[id]) {
      if (!/^[\w-]{1,64}$/.test(id)) throw new BadRequest('Staff ID can use letters, digits, - and _ only');
      if (!String(patch.name ?? '').trim()) throw new BadRequest('A new staff member needs a name');
    }
    const cur = { shift_id: settings.shifts[0].id, ...settings.staff[id] };
    if (patch.name !== undefined) cur.name = String(patch.name).trim();
    if (patch.shift_id !== undefined) {
      if (!shiftIds.has(patch.shift_id)) throw new BadRequest('Unknown shift');
      cur.shift_id = patch.shift_id;
    }
    if (patch.salary !== undefined) {
      if (patch.salary === null || patch.salary === '') delete cur.salary;
      else cur.salary = nonNegative(patch.salary, 'Monthly salary');
    }
    if (patch.company_id !== undefined) {
      if (!patch.company_id) delete cur.company_id;
      else if (!settings.companies[patch.company_id]) throw new BadRequest('Unknown company');
      else cur.company_id = String(patch.company_id);
    }
    // Left: the date they left (hidden from the Staff page by default, history kept); '' = still working.
    if (patch.left_on !== undefined) {
      if (!patch.left_on) delete cur.left_on;
      else if (!DATE.test(String(patch.left_on))) throw new BadRequest('Left on must be a date');
      else cur.left_on = String(patch.left_on);
    }
    // Date of joining ('' clears) and photo (a small JPEG data URL made by the page; '' removes it).
    if (patch.joined_on !== undefined) {
      if (!patch.joined_on) delete cur.joined_on;
      else if (!DATE.test(String(patch.joined_on))) throw new BadRequest('Date of joining must be a date');
      else cur.joined_on = String(patch.joined_on);
    }
    if (patch.photo !== undefined) {
      if (!patch.photo) delete cur.photo;
      else if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(patch.photo) || patch.photo.length > 120000) throw new BadRequest('Photo must be a small JPEG image');
      else cur.photo = patch.photo;
    }
    // Staff bank account: bank_account_name / bank_account_number / bank_ifsc.
    for (const k of BANK_FIELDS) {
      if (patch[`bank_${k}`] === undefined) continue;
      const v = bankField(patch[`bank_${k}`], k);
      if (v) cur[`bank_${k}`] = v; else delete cur[`bank_${k}`];
    }
    settings.staff[id] = cur;
  }

  // advances: {id: {emp_id, date, amount, installment, start_month, note, overrides: {month: amount|null}} | null}
  for (const [id, patch] of Object.entries(body.advances || {})) {
    if (!/^[\w-]{1,64}$/.test(id)) throw new BadRequest('Invalid advance id');
    if (patch === null) { delete settings.advances[id]; continue; }
    const cur = { note: '', overrides: {}, ...settings.advances[id] };
    if (patch.emp_id !== undefined) {
      if (!settings.staff[patch.emp_id]) throw new BadRequest('Choose a staff member');
      cur.emp_id = String(patch.emp_id);
    }
    if (patch.date !== undefined) {
      if (!DATE.test(String(patch.date))) throw new BadRequest('Advance date must be a valid date');
      cur.date = String(patch.date);
    }
    if (patch.start_month !== undefined) {
      if (!MONTH.test(String(patch.start_month))) throw new BadRequest('Choose the month to start deducting');
      cur.start_month = String(patch.start_month);
    }
    if (patch.amount !== undefined) {
      cur.amount = nonNegative(patch.amount, 'Advance amount');
      if (!cur.amount) throw new BadRequest('Advance amount must be more than 0');
    }
    if (patch.installment !== undefined) {
      cur.installment = nonNegative(patch.installment, 'Monthly deduction');
      if (!cur.installment) throw new BadRequest('Monthly deduction must be more than 0');
    }
    if (patch.note !== undefined) cur.note = String(patch.note).trim().slice(0, 200);
    for (const [m, v] of Object.entries(patch.overrides || {})) {
      if (!MONTH.test(m)) throw new BadRequest('Invalid month');
      if (v === null || v === '') delete cur.overrides[m];
      else cur.overrides[m] = nonNegative(v, 'Deduction for the month');
    }
    for (const k of ['emp_id', 'date', 'amount', 'installment', 'start_month']) {
      if (cur[k] === undefined) throw new BadRequest(`Advance is missing ${k.replace('_', ' ')}`);
    }
    settings.advances[id] = cur;
  }
  return settings;
}

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
app.use(express.json());
// Last time someone used the app (status polls don't count): automatic updates install only when idle.
let lastActivity = Date.now();
app.use('/api', (req, res, next) => {
  if (!/^\/(version|update)\b/.test(req.path)) lastActivity = Date.now();
  next();
});

// Who is making the request. Once an admin account exists everyone signs in with a username and password;
// before that StaffPay works as it always did (optionally behind the old PIN) and acts as an admin.
const sessions = auth.createSessions();
const LOCAL_ADMIN = { id: '', username: 'local user', name: 'Local user', role: 'admin', perms: [], active: true, implicit: true };
const AUTH_OPEN = /^\/(auth|version|update)\b/;
const usersEnabled = () => !dbBroken && store.countUsers() > 0;
app.use('/api', (req, res, next) => {
  let user = LOCAL_ADMIN;
  if (usersEnabled()) {
    const session = sessions.touch(auth.readCookie(req));
    const found = session?.userId ? store.getUser(session.userId) : null;
    user = found?.active ? found : null;
    const open = AUTH_OPEN.test(req.path) && (req.method === 'GET' || /^\/auth/.test(req.path));
    if (!user && !open) return res.status(401).json({ error: 'Sign in to continue', code: 'locked' });
  } else if (config.pin && !dbBroken && !(AUTH_OPEN.test(req.path) && (req.method === 'GET' || /^\/auth/.test(req.path))) && !sessions.touch(auth.readCookie(req))) {
    return res.status(401).json({ error: 'StaffPay is locked — enter your PIN', code: 'locked' });
  }
  req.user = user;
  requestContext.run({ user }, next);
});
// What this user may do (see lib/rbac.js), and bank details removed from what they get back.
app.use('/api', (req, res, next) => {
  if (req.user?.must_change && !req.user.implicit && !/^\/(auth|version|update)\b/.test(req.path)) {
    return res.status(403).json({ error: 'Choose your own password first (Change password, bottom left)', code: 'must_change' });
  }
  const missing = rbac.requiredPerms(req.method, req.path, req.body).filter(p => !rbac.can(req.user, p));
  if (missing.length) {
    return res.status(403).json({ error: missing.includes('admin') ? 'Only an admin can do that' : 'You don\'t have permission to do that', code: 'forbidden' });
  }
  const json = res.json.bind(res);
  res.json = body => json(rbac.redact(body, req.user));
  next();
});

// Trial over / license expired: StaffPay becomes read-only. Everything can still be viewed, and backups, the
// license page, PIN and updates keep working; changing data and exporting salary files or slips need a license.
const LOCKED_OK = /^\/(license|auth|version|update|app|backup$|health|folders\/(open|pick))/;
const LOCKED_EXPORTS = /(export\.xlsx|bank-transfer\.xlsx|slip\.pdf|slips\.zip|slips\.pdf)$/;
app.use('/api', (req, res, next) => {
  const lic = licensing.status();
  if (lic.mode === 'licensed' && lic.max_employees != null && SEAT_GATED(req)) {
    const used = seatsInUse();
    if (used > lic.max_employees) {
      return res.status(402).json({ error: `Your license allows ${lic.max_employees} employees but ${used} are in use, so salary exports and slips are paused. Mark staff who left as left, or get a larger license.`, code: 'license_limit', license: lic });
    }
  }
  if (lic.mode === 'licensed' && lic.max_companies != null && SEAT_GATED(req)) {
    const companies = license.activeCompanies(loadSettings());
    if (companies > lic.max_companies) {
      return res.status(402).json({ error: `Your license allows ${lic.max_companies} compan${lic.max_companies === 1 ? 'y' : 'ies'} but ${companies} are set up, so salary exports and slips are paused. Remove a company, or get a larger license.`, code: 'license_limit', license: lic });
    }
  }
  if (lic.mode !== 'locked' || LOCKED_OK.test(req.path)) return next();
  if ((req.method === 'GET' || req.method === 'HEAD') && !LOCKED_EXPORTS.test(req.path)) return next();
  res.status(402).json({ error: `${LOCK_TEXT[lic.reason] || 'StaffPay is locked — enter a license key'}${lic.message ? ` ${lic.message}` : ''}`, code: 'license_locked', license: lic });
});
// A damaged data file: only what is needed to see the problem and restore a backup keeps working.
app.use('/api', (req, res, next) => {
  if (!dbBroken || /^\/(health|folders|backup|auth|version|update|app)/.test(req.path)) return next();
  res.status(503).json({ error: 'StaffPay cannot read its data file. Restore a backup to continue.', code: 'db_damaged', detail: dbBroken });
});
// no-cache: the browser always checks for a newer app.js/style.css (after an update or restart).
app.use(express.static(path.join(__dirname, 'public'), { setHeaders: res => res.setHeader('Cache-Control', 'no-cache') }));

// What to check after an upload: new staff, renamed duplicate IDs, people marked as left, missing details.
function uploadSummary(parsed, settings, before) {
  const staffOf = e => settings.staff[e.id] || {};
  const names = list => list.map(e => ({ id: e.id, name: e.name }));
  const hasCompanies = Object.keys(settings.companies).length > 0;
  return {
    month: reportMonth(parsed), employees: parsed.employees.length,
    new_staff: names(parsed.employees.filter(e => !before.has(e.id))),
    renamed: names(parsed.employees.filter(e => e.device_id && e.device_id !== e.id && !before.has(e.id))),
    left: names(parsed.employees.filter(e => staffOf(e).left_on)),
    no_salary: names(parsed.employees.filter(e => staffOf(e).salary === undefined || staffOf(e).salary === null)),
    no_company: hasCompanies ? names(parsed.employees.filter(e => !staffOf(e).company_id)) : [],
    no_bank: names(parsed.employees.filter(e => !staffOf(e).bank_account_number || !staffOf(e).bank_ifsc)),
    warnings: parsed.warnings,
  };
}

// Upload a month's sheet. Uploading a month that is already saved needs ?replace=1 (its corrections,
// adjustments and payments are kept); a locked month must be unlocked first.
app.post('/api/upload', upload.single('file'), handle(async (req, res) => {
  if (!req.file) throw new BadRequest('Choose an attendance sheet');
  const pdf = /\.pdf$/i.test(req.file.originalname);
  if (!pdf && !/\.(xlsx|xlsm|xls)$/i.test(req.file.originalname)) throw new BadRequest('Upload an Excel (.xlsx, .xls) or PDF file');
  let parsed;
  try { parsed = pdf ? parseSheets(await pdfToSheets(req.file.buffer)) : parseWorkbook(req.file.buffer); } catch (e) {
    throw new BadRequest(`Could not read ${pdf ? 'PDF' : 'workbook'}: ${e.message || e}`);
  }
  if (!parsed.employees.length) return res.status(400).json({ error: `No employee attendance found in this ${pdf ? 'PDF' : 'workbook'}`, warnings: parsed.warnings });
  const month = reportMonth(parsed);
  if (!MONTH_RE.test(month)) throw new BadRequest('Could not tell which month this sheet is for');
  const existing = store.loadMonth(month);
  if (existing?.locked) return res.status(409).json({ error: `${monthLabel(month)} is locked. Unlock it before uploading its sheet again.`, code: 'locked', month });
  if (existing && req.query.replace !== '1') {
    return res.status(409).json({ error: `${monthLabel(month)} is already uploaded`, code: 'exists', month, file: existing.file });
  }
  // Match sheet employees to saved staff by ID and name before saving, so a new sheet never takes over
  // another person's record (and with it their salary, company and advances).
  const settings = normalizeSettings(store.readSettings());
  const before = new Set(Object.keys(settings.staff));
  const staffBefore = license.activeEmployees(settings);
  resolveStaffIds(settings.staff, parsed);
  registerStaff(settings, parsed);
  assertSeats(staffBefore, license.activeEmployees(settings)); // nothing is saved when the license is too small
  snapshot(`upload of ${monthLabel(month)}`, [month]);
  store.saveMonth({ month, file: req.file.originalname, uploaded_at: new Date().toISOString(), parsed, edits: existing?.edits || {}, locked: null });
  store.setActive(month);
  store.writeSettings(settings, { label: `upload of ${monthLabel(month)}` });
  audit(existing ? 'month.replace' : 'month.upload', `${existing ? 'Replaced' : 'Uploaded'} ${monthLabel(month)} from ${req.file.originalname} (${parsed.employees.length} employees)`, { entity: 'month', id: month });
  res.json({ ...stateResponse(settings), upload_summary: uploadSummary(parsed, settings, before) });
}));

app.get('/api/state', (req, res) => {
  res.json(stateResponse(loadSettings()));
});

app.put('/api/settings', (req, res) => {
  const body = req.body || {};
  const settings = loadSettings();
  const staffBefore = license.activeEmployees(settings);
  const companiesBefore = license.activeCompanies(settings);
  undoable(body.label ? String(body.label).slice(0, 80) : 'change', undefined, () => {
    applyPatch(settings, body);
    assertSeats(staffBefore, license.activeEmployees(settings));
    assertCompanies(companiesBefore, license.activeCompanies(settings));
  });
  store.writeSettings(settings, { label: body.label ? String(body.label).slice(0, 80) : '' });
  res.json(stateResponse(settings));
});

app.post('/api/undo', (req, res) => {
  const last = undoStack.pop();
  if (!last) throw new BadRequest('Nothing to undo');
  if (last.dataDir !== DATA_DIR) { undoStack.length = 0; throw new BadRequest('Nothing to undo'); }
  store.tx(() => {
    store.writeSettings(last.settings, { label: `undo: ${last.label}` });
    store.setMeta('active_month', last.active);
    for (const [m, rec] of Object.entries(last.months)) { if (rec) store.saveMonth(rec); else store.deleteMonth(m); }
  });
  audit('undo', `Undid: ${last.label}`);
  res.json({ ...stateResponse(loadSettings()), undone: last.label });
});

// ---------- Months ----------

app.put('/api/months/active', (req, res) => {
  const m = String(req.body?.month || '');
  if (!store.loadMonth(m)) throw new BadRequest('That month is not saved');
  store.setActive(m);
  res.json(stateResponse(loadSettings()));
});

app.delete('/api/months/:month', (req, res) => {
  const rec = store.loadMonth(req.params.month);
  if (!rec) throw new BadRequest('That month is not saved');
  if (rec.locked) throw new BadRequest(`${monthLabel(rec.month)} is locked — unlock it before deleting`);
  snapshot(`delete ${monthLabel(rec.month)}`, [rec.month]);
  store.deleteMonth(rec.month);
  audit('month.delete', `Deleted ${monthLabel(rec.month)}`, { entity: 'month', id: rec.month });
  res.json(stateResponse(loadSettings()));
});

// Locking freezes the month's salaries (later changes to rules, salaries or advances leave it alone).
app.post('/api/months/:month/lock', (req, res) => {
  const rec = store.loadMonth(req.params.month);
  if (!rec) throw new BadRequest('That month is not saved');
  const lock = req.body?.locked !== false;
  snapshot(`${lock ? 'lock' : 'unlock'} ${monthLabel(rec.month)}`, [rec.month]);
  if (lock) {
    const settings = registerStaff(normalizeSettings(store.readSettings()), rec.parsed);
    rec.locked = { at: new Date().toISOString(), report: calculatePayroll(rec.parsed, settings, rec.edits) };
  } else rec.locked = null;
  store.saveMonth(rec);
  audit(lock ? 'month.lock' : 'month.unlock', `${lock ? 'Locked' : 'Unlocked'} ${monthLabel(rec.month)}`, { entity: 'month', id: rec.month });
  res.json(stateResponse(loadSettings()));
});

// Corrections for the open month: {days: {empId: {date: {status, note} | null}},
// adjustments: {empId: {id: {kind, label, amount} | null}}, paid: {empId: {date, note} | null}}.
app.put('/api/month/edits', (req, res) => {
  const rec = activeRecord();
  if (!rec) throw new BadRequest('Upload an attendance sheet first');
  const body = req.body || {};
  if (rec.locked && (body.days || body.adjustments)) throw new BadRequest(`${monthLabel(rec.month)} is locked — unlock it to change attendance or adjustments`);
  const emps = new Map(rec.parsed.employees.map(e => [e.id, e]));
  const empOf = id => { const e = emps.get(id); if (!e) throw new BadRequest('Employee not in this month\'s sheet'); return e; };
  const ed = rec.edits;
  undoable(body.label ? String(body.label).slice(0, 80) : 'change', [rec.month], () => {

    for (const [id, days] of Object.entries(body.days || {})) {
      const e = empOf(id);
      const dates = new Set(e.days.map(d => d.date));
      const cur = { ...ed.days[id] };
      for (const [date, fix] of Object.entries(days || {})) {
        if (!dates.has(date)) throw new BadRequest('That day is not in the sheet');
        if (fix === null) { delete cur[date]; continue; }
        if (!DAY_FIXES[fix?.status]) throw new BadRequest('Choose present, half day, absent, paid leave or off day');
        cur[date] = { status: fix.status, note: String(fix.note || '').trim().slice(0, 120) };
      }
      if (Object.keys(cur).length) ed.days[id] = cur; else delete ed.days[id];
    }

    for (const [id, items] of Object.entries(body.adjustments || {})) {
      empOf(id);
      const list = [...(ed.adjustments[id] || [])];
      for (const [aid, a] of Object.entries(items || {})) {
        if (!/^[\w-]{1,40}$/.test(aid)) throw new BadRequest('Invalid adjustment id');
        const i = list.findIndex(x => x.id === aid);
        if (a === null) { if (i >= 0) list.splice(i, 1); continue; }
        const label = String(a.label || '').trim().slice(0, 60);
        if (!label) throw new BadRequest('Describe the adjustment, e.g. Diwali bonus');
        if (!ADJUST_KINDS.includes(a.kind)) throw new BadRequest('Adjustment must be an earning or a deduction');
        const amount = nonNegative(a.amount, 'Amount');
        if (!amount) throw new BadRequest('Amount must be more than 0');
        const item = { id: aid, kind: a.kind, label, amount };
        if (i >= 0) list[i] = item; else list.push(item);
      }
      if (list.length) ed.adjustments[id] = list; else delete ed.adjustments[id];
    }

    for (const [id, p] of Object.entries(body.paid || {})) {
      empOf(id);
      if (p === null) { delete ed.paid[id]; continue; }
      if (!DATE.test(String(p?.date))) throw new BadRequest('Payment date must be a valid date');
      ed.paid[id] = { date: String(p.date), note: String(p.note || '').trim().slice(0, 120) };
    }
    store.saveMonth(rec);
  });
  // Activity log: one line per correction, adjustment or payment change.
  const who = id => `${emps.get(id)?.name || id}`;
  for (const [id, days] of Object.entries(body.days || {})) {
    for (const [date, fix] of Object.entries(days || {})) audit('attendance.correct', fix ? `${who(id)}: ${date} marked ${DAY_FIXES[fix.status]?.category || fix.status}${fix.note ? ` (${fix.note})` : ''}` : `${who(id)}: correction for ${date} removed`, { entity: 'employee', id, detail: { month: rec.month, date, fix } });
  }
  for (const [id, items] of Object.entries(body.adjustments || {})) {
    for (const [aid, a] of Object.entries(items || {})) audit('adjustment.change', a ? `${who(id)}: ${a.kind} ${a.label} ₹${a.amount}` : `${who(id)}: adjustment removed`, { entity: 'employee', id, detail: { month: rec.month, adjustment: a } });
  }
  for (const [id, p] of Object.entries(body.paid || {})) {
    audit('payment.change', p ? `${who(id)}: marked paid on ${p.date}` : `${who(id)}: paid status cleared`, { entity: 'employee', id, detail: { month: rec.month, paid: p } });
  }
  res.json(stateResponse(loadSettings()));
});

app.get('/api/export.xlsx', (req, res) => {
  const report = currentReport();
  if (!report) return res.status(404).json({ error: 'Upload an attendance sheet first' });
  const label = report.period.from ? report.period.from.slice(0, 7) : 'report';
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="salary_${label}.xlsx"`);
  res.send(buildWorkbook(report, report.file));
});

// Download header with a UTF-8 file name; inline opens it in the browser (to print).
const disposition = (name, inline) => attachment(name).replace(/^attachment/, inline ? 'inline' : 'attachment');
const attachment = name => `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`;

// Bank bulk-transfer sheet for one company's staff, paid from that company's account.
app.get('/api/companies/:id/bank-transfer.xlsx', (req, res) => {
  const settings = loadSettings();
  const report = currentReport(settings);
  if (!report) return res.status(404).json({ error: 'Upload an attendance sheet first' });
  const company = settings.companies[req.params.id];
  if (!company) return res.status(404).json({ error: 'Unknown company' });
  const name = `Bank transfer - ${company.name.replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').trim()} - ${monthLabel(report.month)}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', attachment(name));
  res.send(buildBankTransfer(report, settings, req.params.id));
});

// Salary & attendance slips to send to staff: one PDF, or a ZIP with every employee's PDF.

app.get('/api/staff/:id/slip.pdf', async (req, res, next) => {
  try {
    const report = currentReport();
    if (!report) return res.status(404).json({ error: 'Upload an attendance sheet first' });
    const emp = report.employees.find(e => e.id === req.params.id);
    if (!emp) return res.status(404).json({ error: 'Employee not in the current sheet' });
    const pdf = await buildSlipPdf(report, emp);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', disposition(`${slipName(emp, report.month)}.pdf`, req.query.inline === '1'));
    res.send(Buffer.from(pdf));
  } catch (e) { next(e); }
});

app.get('/api/slips.zip', async (req, res, next) => {
  try {
    const report = currentReport();
    if (!report) return res.status(404).json({ error: 'Upload an attendance sheet first' });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', attachment(`Salary slips - ${monthLabel(report.month)}.zip`));
    res.send(await buildSlipsZip(report));
  } catch (e) { next(e); }
});

// Every slip in one PDF to print (?company=<id> for one company's staff).
app.get('/api/slips.pdf', handle(async (req, res) => {
  const report = currentReport();
  if (!report) return res.status(404).json({ error: 'Upload an attendance sheet first' });
  const emps = req.query.company ? report.employees.filter(e => e.company_id === req.query.company) : report.employees;
  if (!emps.length) throw new BadRequest('No staff to print');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', disposition(`Salary slips - ${monthLabel(report.month)}.pdf`, true));
  res.send(await buildSlipsPdf(report, emps));
}));

// ---------- Staff: Excel import/export, profile ----------

app.get('/api/staff.xlsx', (req, res) => {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', attachment('StaffPay staff list.xlsx'));
  res.send(buildStaffWorkbook(loadSettings()));
});

// Each row is applied on its own, so one bad row doesn't stop the rest; the reply lists what happened.
app.post('/api/staff/import', upload.single('file'), (req, res) => {
  if (!req.file) throw new BadRequest('Choose the staff Excel file');
  if (!/\.(xlsx|xls)$/i.test(req.file.originalname)) throw new BadRequest('Import an Excel (.xlsx) file');
  const settings = loadSettings();
  let parsed;
  try { parsed = parseStaffWorkbook(req.file.buffer, settings); } catch (e) {
    if (e.status) throw e;
    throw new BadRequest(`Could not read the file: ${e.message}`);
  }
  const staffBefore = license.activeEmployees(settings);
  snapshot('staff import');
  const result = { added: 0, updated: 0, unchanged: 0, errors: [...parsed.errors] };
  for (const { row, id, patch } of parsed.rows) {
    const before = settings.staff[id] ? JSON.stringify(settings.staff[id]) : null;
    try {
      applyPatch(settings, { staff: { [id]: patch } });
      result[before === null ? 'added' : before === JSON.stringify(settings.staff[id]) ? 'unchanged' : 'updated']++;
    } catch (e) {
      result.errors.push({ row, error: `${id}: ${e.message}` });
    }
  }
  try { assertSeats(staffBefore, license.activeEmployees(settings)); } catch (e) { undoStack.pop(); throw e; }
  if (!result.added && !result.updated) undoStack.pop();
  else {
    store.writeSettings(settings, { label: 'staff import' });
    audit('staff.import', `Staff import: ${result.added} added, ${result.updated} updated`);
  }
  res.json({ ...stateResponse(loadSettings()), import: result });
});

// One person across every saved month, plus their advances.
app.get('/api/staff/:id/profile', (req, res) => {
  const settings = loadSettings();
  const staff = settings.staff[req.params.id];
  if (!staff) return res.status(404).json({ error: 'Unknown staff member' });
  const history = [];
  for (const m of store.listMonths()) {
    const e = monthReport(store.loadMonth(m), settings).employees.find(x => x.id === req.params.id);
    if (!e) continue;
    history.push({
      month: m, net: e.net_salary, base: e.base_salary, present: e.present_days, absences: e.absences, half_days: e.half_days,
      late: e.late_arrivals, early: e.early_leaves || 0, overtime_minutes: e.overtime_minutes, leave_days: e.leave_days || 0,
      extra: (e.extra_earnings || 0) - (e.extra_deductions || 0), paid_on: e.paid_on || '',
      locked: Boolean(store.loadMonth(m).locked),
    });
  }
  const advances = advanceSummary(settings.advances, store.activeMonth() || thisMonth()).filter(a => a.emp_id === req.params.id);
  res.json({ id: req.params.id, staff, company: settings.companies[staff.company_id]?.name || '',
    shift: settings.shifts.find(x => x.id === staff.shift_id), history, advances });
});

// ---------- Reports ----------

app.get('/api/reports', (req, res) => {
  const settings = loadSettings();
  const entries = store.listMonths().map(m => { const rec = store.loadMonth(m); return { month: m, locked: rec.locked, report: monthReport(rec, settings) }; });
  res.json(buildReports(entries, store.activeMonth()));
});

// ---------- Folders: data folder (settings + current sheet) and output folder (saved payslips) ----------

function saveConfig() {
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  writeJson(CONFIG_FILE, config);
}
const sameDir = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

function foldersResponse() {
  let month = thisMonth();
  try { month = store.activeMonth() || month; } catch { /* data file unreadable: see dbBroken */ }
  return {
    data_dir: DATA_DIR, data_locked: DATA_DIR_LOCKED, output_dir: outputDir(), month_dir: monthDir(outputDir(), month),
    backup_dir: backupDir(), backups: listBackups(backupDir()),
    pin_set: Boolean(config.pin), auto_backup: autoBackup(), backup_keep: backupKeep(),
  };
}

app.get('/api/folders', (req, res) => res.json(foldersResponse()));

// {data_dir?, output_dir?}. A new, empty data folder gets a copy of the current settings and sheet;
// a folder that already has StaffPay data is used as it is. The old folder is left untouched.
app.put('/api/folders', (req, res) => {
  const body = req.body || {};
  let note = '';
  if (body.output_dir !== undefined) {
    const dir = cleanDir(body.output_dir, 'output folder');
    fs.mkdirSync(dir, { recursive: true });
    if (sameDir(dir, defaultOutputDir())) delete config.output_dir; else config.output_dir = dir;
  }
  if (body.backup_dir !== undefined) {
    const dir = cleanDir(body.backup_dir, 'backup folder');
    fs.mkdirSync(dir, { recursive: true });
    if (sameDir(dir, path.join(defaultOutputDir(), 'Backups'))) delete config.backup_dir; else config.backup_dir = dir;
  }
  if (body.data_dir !== undefined && !sameDir(cleanDir(body.data_dir, 'data folder'), DATA_DIR)) {
    if (DATA_DIR_LOCKED) throw new BadRequest('The data folder is set by STAFFPAY_DATA_DIR');
    const dir = cleanDir(body.data_dir, 'data folder');
    fs.mkdirSync(dir, { recursive: true });
    backupQuietly('before changing data folder');
    if (Object.keys(dataFiles(dir)).length) {
      note = 'That folder already had StaffPay data — now using it.';
    } else {
      for (const [rel, abs] of Object.entries(dataFiles(DATA_DIR))) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.copyFileSync(abs, path.join(dir, rel));
      }
      note = 'Your data was copied to the new folder.';
    }
    undoStack.length = 0;
    DATA_DIR = dir;
    resetAuditAnchor();
    startData();
    if (sameDir(dir, DEFAULT_DATA_DIR)) delete config.data_dir; else config.data_dir = dir;
  }
  saveConfig();
  res.json({ folders: foldersResponse(), note, ...stateResponse(loadSettings()) });
});

app.post('/api/folders/pick', async (req, res, next) => {
  try {
    const which = ['data', 'backup'].includes(req.body?.which) ? req.body.which : 'output';
    const dir = await pickFolder({ data: 'StaffPay data folder', backup: 'Folder for StaffPay backups', output: 'Folder to save payslips in' }[which],
      { data: DATA_DIR, backup: backupDir(), output: outputDir() }[which]);
    res.json({ dir });
  } catch (e) { next(e); }
});

// Opens one of StaffPay's own folders in Explorer/Finder (never an arbitrary path).
app.post('/api/folders/open', (req, res) => {
  const f = foldersResponse();
  const dir = { data: f.data_dir, output: f.output_dir, month: f.month_dir, backup: f.backup_dir }[req.body?.which];
  if (!dir) throw new BadRequest('Unknown folder');
  openFolder(dir);
  res.json({ dir });
});

// Writes every employee's slip into <output>/<YYYY>/<MM - Month>/ (same-name files are replaced).
app.post('/api/slips/save', async (req, res, next) => {
  try {
    const report = currentReport();
    if (!report) return res.status(404).json({ error: 'Upload an attendance sheet first' });
    const dir = monthDir(outputDir(), report.month);
    fs.mkdirSync(dir, { recursive: true });
    const slips = await buildSlips(report);
    for (const { name, pdf } of slips) {
      try { fs.writeFileSync(path.join(dir, name), pdf); } catch (e) {
        throw e.code === 'EBUSY' || e.code === 'EPERM' ? new BadRequest(`Close "${name}" (open in another program) and save again`) : e;
      }
    }
    res.json({ dir, count: slips.length });
  } catch (e) { next(e); }
});

// ---------- Backups ----------

const backupNow = reason => createBackup({ configFile: CONFIG_FILE, dataDir: DATA_DIR, backupDir: backupDir(), reason });
// Safety backup before risky steps; never blocks them.
function backupQuietly(reason) {
  try { backupNow(reason); } catch (e) { if (e.status !== 400) console.error('Backup failed:', e.message); }
}

app.post('/api/backup', (req, res) => {
  const file = backupNow('');
  res.json({ file, folders: foldersResponse() });
});

// Restore: a safety backup of the current data first, then the backup's data files replace the current ones.
app.post('/api/backup/restore', (req, res) => {
  const name = String(req.body?.name || '');
  if (!listBackups(backupDir(), 1000).some(b => b.name === name)) throw new BadRequest('Backup not found');
  backupQuietly('before restore');
  restoreBackup(path.join(backupDir(), name), DATA_DIR, { release: () => store.close() });
  resetAuditAnchor();
  audit('backup.restore', `Restored backup ${name}`);
  undoStack.length = 0;
  startData();
  if (dbBroken) throw new BadRequest(`That backup could not be used: ${dbBroken}`);
  res.json({ ...stateResponse(loadSettings()), folders: foldersResponse() });
});

// ---------- Data health and daily backup ----------
// The check runs at start-up, every day, and on demand; a failed integrity check shows a banner and pauses the
// daily backup (a backup of damaged data would only push out the good ones).
let healthState = null;
// Staff ids present when the trail started (the first run with this check): anyone else needs an "added" entry.
function baselineIds() {
  try { const v = JSON.parse(store.getMeta('staff_baseline') || 'null'); return Array.isArray(v) ? v : null; } catch { return null; }
}
const staffIds = () => Object.keys(store.readSettings().staff || {});
// First run with the checks: take the current state as the starting point (nothing to compare against yet).
function establishTrust() {
  if (baselineIds() === null) store.setMeta('staff_baseline', JSON.stringify(staffIds()));
  if (!config.audit_head) { const head = store.auditHead(); if (head) { config.audit_head = head; saveConfig(); } }
  if (!config.license_seen && config.license_key) { const fp = license.fingerprint(licensing.status()); if (fp) { config.license_seen = fp; saveConfig(); } }
}
function runHealth() {
  try {
    const settings = normalizeSettings(store.readSettings());
    healthState = checkHealth({
      store, listBackups: n => listBackups(backupDir(), n),
      trust: { auditAnchor: config.audit_head || null, staffBaseline: baselineIds() },
      extra: [() => license.licenseChecks({ status: licensing.status(), seen: config.license_seen || null, hasKey: Boolean(config.license_key), used: seatsInUse(settings), companiesUsed: license.activeCompanies(settings) })],
    });
  } catch (e) {
    healthState = { level: 'error', ok: false, checked_at: new Date().toISOString(), counts: {}, checks: [{ id: 'check', label: 'Health check could not run', status: 'error', detail: e.message }] };
  }
  if (healthState.level === 'error') console.error('Data health check found a problem:', healthState.checks.filter(c => c.status === 'error').map(c => `${c.label} — ${c.detail}`).join('; '));
  return healthState;
}

app.get('/api/health', (req, res) => res.json(runHealth())); // always a fresh check, never an old result
app.post('/api/health/check', (req, res) => res.json(runHealth()));
// The admin has looked at the warnings and accepts the current state as the new starting point. The acceptance
// itself goes into the activity log (and so into the chain).
app.post('/api/health/accept', (req, res) => {
  const accepted = (healthState || runHealth()).alerts || [];
  if (!accepted.length) throw new BadRequest('There is nothing to accept');
  store.resealAudit();
  store.setMeta('staff_baseline', JSON.stringify(staffIds()));
  const fp = license.fingerprint(licensing.status());
  if (fp) config.license_seen = fp; else delete config.license_seen;
  audit('security.accepted', `Accepted the current state after ${accepted.length} data check warning${accepted.length === 1 ? '' : 's'}`, { detail: { accepted } });
  config.audit_head = store.auditHead();
  saveConfig();
  res.json(runHealth());
});
app.get('/api/health.json', (req, res) => {
  res.setHeader('Content-Disposition', attachment('StaffPay health report.json'));
  res.json({ app: `StaffPay ${pkg.version}`, data_folder: DATA_DIR, ...(healthState || runHealth()) });
});

function dailyTick() {
  runHealth();
  if (!autoBackup() || healthState.level === 'error') return;
  try {
    if (!store.hasData()) return;
    const r = runDailyBackup({ configFile: CONFIG_FILE, dataDir: DATA_DIR, backupDir: backupDir(), keep: backupKeep() });
    if (r.file) { console.log(`Daily backup saved: ${path.basename(r.file)}`); runHealth(); }
  } catch (e) { console.error('Daily backup failed:', e.message); }
}

// ---------- App version and updates ----------
// The installed Windows app checks GitHub every 30 minutes; with automatic updates on it downloads a new
// release straight away and installs it once nobody has used the app for IDLE_MS (or at once on "Update now").

const IDLE_MS = 5 * 60 * 1000;
let update = { status: 'idle', progress: 0, version: null, error: null, file: null };
const updateStatus = () => ({ status: update.status, progress: update.progress, version: update.version, error: update.error });

async function appInfo(force = false) {
  return { ...(await versionInfo(pkg, { force })), can_self_update: canSelfUpdate(), auto_update: autoUpdate(), update: updateStatus() };
}

function installUpdate() {
  update.status = 'installing';
  backupQuietly(`before v${update.version}`);
  try {
    runUpdater(update.file);
  } catch (e) {
    update = { ...update, status: 'error', error: `Could not start the update: ${e.message}` };
    return;
  }
  console.log(`Updating StaffPay to ${update.version} — StaffPay will restart.`);
  setTimeout(() => process.exit(0), 1500); // let the status response reach the page first
}

async function updateTick({ force = false, installNow = false } = {}) {
  if (!canSelfUpdate() || ['downloading', 'installing'].includes(update.status)) return;
  const info = await versionInfo(pkg, { force });
  if (!info.update_available || !info.portable || (!installNow && !autoUpdate())) return;
  if (update.status !== 'ready' || update.version !== info.latest) {
    update = { status: 'downloading', progress: 0, version: info.latest, error: null, file: null };
    try {
      update.file = await downloadUpdate(info.portable, info.latest, p => (update.progress = p));
      update.status = 'ready';
      update.progress = 1;
    } catch (e) {
      update = { ...update, status: 'error', error: e.message || String(e) };
      return;
    }
  }
  if (installNow || Date.now() - lastActivity >= IDLE_MS) installUpdate();
}

app.get('/api/version', async (req, res) => res.json(await appInfo(req.query.force === '1')));
app.get('/api/update', (req, res) => res.json(updateStatus()));

app.put('/api/app', handle(async (req, res) => {
  const { auto_update, auto_backup, backup_keep } = req.body || {};
  if (typeof auto_update !== 'boolean' && typeof auto_backup !== 'boolean' && backup_keep === undefined) throw new BadRequest('auto_update / auto_backup must be true or false');
  if (backup_keep !== undefined) {
    const n = Number(backup_keep);
    if (!Number.isInteger(n) || n < 1 || n > 365) throw new BadRequest('Keep between 1 and 365 daily backups');
    if (n === DEFAULT_BACKUP_KEEP) delete config.backup_keep; else config.backup_keep = n;
    // A smaller number takes effect now (never while the data is reported damaged: the old backups may be all there is).
    if (healthState?.level !== 'error') pruneDailyBackups(backupDir(), backupKeep());
  }
  if (typeof auto_update === 'boolean') config.auto_update = auto_update;
  if (typeof auto_backup === 'boolean') config.auto_backup = auto_backup;
  saveConfig();
  if (typeof auto_update === 'boolean' && config.auto_update) updateTick().catch(() => {});
  if (typeof auto_backup === 'boolean' && config.auto_backup) dailyTick();
  res.json({ ...(await appInfo()), auto_backup: autoBackup(), backup_keep: backupKeep(), backups: listBackups(backupDir()) });
}));

// "Update now": download (if needed) and install the latest release.
app.post('/api/update', handle(async (req, res) => {
  if (!canSelfUpdate()) throw new BadRequest('This copy of StaffPay can\'t update itself — download the new version instead');
  const info = await versionInfo(pkg, { force: true });
  if (!info.latest) throw new BadRequest('Could not reach GitHub — check the internet connection');
  if (!info.update_available) throw new BadRequest(`StaffPay ${pkg.version} is the latest version`);
  updateTick({ installNow: true }).catch(e => (update = { ...update, status: 'error', error: e.message }));
  res.json(updateStatus());
}));

if (canSelfUpdate()) {
  setTimeout(() => updateTick().catch(() => {}), 15 * 1000);
  setInterval(() => updateTick().catch(() => {}), 5 * 60 * 1000).unref();
}

// ---------- Activity log ----------

app.get('/api/audit', (req, res) => {
  const entries = store.listAudit({ limit: req.query.limit, before: req.query.before });
  res.json({ entries, more: entries.length > 0 && store.listAudit({ limit: 1, before: entries.at(-1).id }).length > 0 });
});

const csvCell = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
app.get('/api/audit.csv', (req, res) => {
  const rows = store.listAudit({ limit: 500 });
  const csv = ['When,Who,What,Details', ...rows.map(r => [r.at, r.actor, r.summary || r.action, r.detail ? JSON.stringify(r.detail) : ''].map(csvCell).join(','))].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', attachment('StaffPay activity log.csv'));
  res.send(`\uFEFF${csv}`);
});

// ---------- License ----------

app.get('/api/license', (req, res) => res.json(licenseView(loadSettings())));

// {key}: a license key made for this computer.
app.put('/api/license', (req, res) => {
  licensing.setKey(req.body?.key);
  const l = licensing.status();
  config.license_seen = license.fingerprint(l);
  saveConfig();
  runHealth();
  audit('license.activate', `License key activated${l.customer ? ` for ${l.customer}` : ''} (${l.license_id || 'no id'})`);
  res.json(licenseView(loadSettings()));
});

// ---------- Cloudflare check (optional, never blocks) ----------
let cloudBusy = false;

// A renewed key sent by the Worker: used only if it is genuinely yours, for this license and this computer, and not older.
function takeRenewedKey(key, current) {
  const r = license.checkLicenseKey(key, { machine: licensing.machine() });
  if (!r.ok || r.license.id !== current.id || String(r.license.issued || '') < String(current.issued || '')) return false;
  licensing.setKey(key);
  config.license_seen = license.fingerprint(licensing.status());
  audit('license.cloud_update', `License renewed from Cloudflare: ${r.license.max_employees ?? 'unlimited'} employees, ${r.license.max_companies ?? 'unlimited'} companies, until ${r.license.expires || 'no expiry'} (${r.license.id})`);
  return true;
}

async function cloudCheck() {
  if (!cloudEnabled()) return { ok: false, reason: 'not_configured', message: 'The Cloudflare check is not set up in this build' };
  const current = licensing.currentLicense();
  if (!current) return { ok: false, reason: 'no_license', message: 'There is no license key to check' };
  if (cloudBusy) return { ok: false, reason: 'busy', message: 'A check is already running' };
  cloudBusy = true;
  try {
    const settings = normalizeSettings(store.readSettings());
    const r = await cloud.checkIn({
      url: CLOUD_URL, license: current, key: config.license_key, machine: licensing.machine(), version: pkg.version,
      employees: license.activeEmployees(settings), companies: license.activeCompanies(settings),
    });
    const now = Date.now();
    if (!r.ok) {
      config.cloud = { ...config.cloud, last_try: now, last_error: r.message };
      saveConfig();
      return { ok: false, offline: Boolean(r.offline), message: r.message };
    }
    const p = r.reply;
    const was = config.cloud?.status;
    config.cloud = { last_try: now, last_ok: now, status: p.status, message: p.message || '', server_time: Date.parse(p.at) };
    if (p.status === 'suspended' || p.status === 'revoked') licensing.setNotice(r.token); else licensing.setNotice(null);
    if (p.status !== was && (p.status === 'suspended' || p.status === 'revoked' || was === 'suspended' || was === 'revoked')) {
      audit('license.cloud', `Cloudflare says the license is ${p.status}${p.message ? `: ${p.message}` : ''}`, { entity: 'license', id: current.id });
    }
    const renewed = p.status === 'active' && p.key ? takeRenewedKey(p.key, current) : false;
    saveConfig();
    runHealth();
    return { ok: true, status: p.status, message: p.message || '', renewed };
  } catch (e) {
    return { ok: false, message: e.message };
  } finally { cloudBusy = false; }
}

// Quietly, about once a day (hourly while the last try failed). Offline is normal.
function cloudTick() {
  if (!cloudEnabled() || !config.license_key) return;
  const c = config.cloud || {};
  const failed = c.last_error && (c.last_try || 0) > (c.last_ok || 0);
  if (Date.now() - (c.last_try || 0) < (failed ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000)) return;
  cloudCheck().catch(() => {});
}
setTimeout(cloudTick, 20 * 1000).unref();
setInterval(cloudTick, 30 * 60 * 1000).unref();

// Admin: "Check now" on the License card.
app.post('/api/license/check', handle(async (req, res) => {
  const result = await cloudCheck();
  res.json({ result, license: licenseView(loadSettings()) });
}));

// ---------- Sign-in and users ----------

const meOf = user => (user ? { ...rbac.publicUser(user), implicit: Boolean(user.implicit) } : null);
const newId = () => `u_${crypto.randomBytes(6).toString('hex')}`;
const secretFields = password => { const { salt, hash } = auth.hashPin(password); return { password_salt: salt, password_hash: hash }; };
const checkSecret = (password, user) => auth.verifyPin(password, { salt: user.password_salt, hash: user.password_hash });
const DUMMY = auth.hashPin('not-a-real-password'); // checked when the username is unknown, so timing doesn't reveal it
// Activity-log entries that name someone other than the signed-in user.
const auditBy = (by, action, summary, extra = {}) => audit(action, summary, { by, ...extra });

app.get('/api/auth', (req, res) => {
  // default_admin: the starting admin/admin account hasn't been signed in to yet (the sign-in screen hints at it until then).
  if (usersEnabled()) return res.json({ users_enabled: true, unlocked: Boolean(req.user), user: meOf(req.user), default_admin: store.listUsers().some(u => u.username === 'admin' && u.must_change && !u.last_login) });
  res.json({ users_enabled: false, pin_set: Boolean(config.pin), unlocked: !config.pin || Boolean(sessions.touch(auth.readCookie(req))), user: meOf(LOCAL_ADMIN) });
});

// Create the first admin (only while no accounts exist). This replaces the PIN.
app.post('/api/auth/setup', (req, res) => {
  if (usersEnabled()) throw new BadRequest('Accounts are already set up');
  const username = rbac.checkUsername(req.body?.username);
  const password = rbac.checkPassword(req.body?.password);
  const name = String(req.body?.name || '').trim().slice(0, 60) || username;
  const user = store.createUser({ id: newId(), username, name, role: 'admin', ...secretFields(password) });
  delete config.pin;
  saveConfig();
  sessions.clear();
  res.setHeader('Set-Cookie', auth.sessionCookie(sessions.create(user.id)));
  auditBy(username, 'user.create', `Created the admin account "${username}" — sign-in with passwords is now required`, { entity: 'user', id: user.id });
  res.json({ user: meOf(user) });
});

app.post('/api/auth/login', (req, res) => {
  if (!usersEnabled()) throw new BadRequest('Accounts are not set up');
  const username = rbac.normalizeUsername(req.body?.username);
  const wait = sessions.waitSeconds(username);
  if (wait) return res.status(429).json({ error: `Too many wrong passwords — try again in ${wait} seconds` });
  const user = store.getUserByName(username);
  const ok = user ? checkSecret(req.body?.password, user) : (checkSecret(req.body?.password, { password_salt: DUMMY.salt, password_hash: DUMMY.hash }), false);
  if (!ok || !user.active) {
    sessions.failed(username);
    auditBy(username || '(none)', 'auth.failed', `Failed sign-in for "${username}"`);
    return res.status(400).json({ error: 'Wrong username or password' });
  }
  sessions.succeeded(username);
  store.updateUser(user.id, { last_login: new Date().toISOString() });
  res.setHeader('Set-Cookie', auth.sessionCookie(sessions.create(user.id)));
  auditBy(user.username, 'auth.login', `${user.username} signed in`, { entity: 'user', id: user.id });
  res.json({ user: meOf(user) });
});

app.post('/api/auth/logout', (req, res) => {
  sessions.remove(auth.readCookie(req));
  res.setHeader('Set-Cookie', auth.clearCookie());
  res.json({ unlocked: false });
});

// {current, password}: change your own password.
app.put('/api/auth/password', (req, res) => {
  if (!req.user || req.user.implicit) throw new BadRequest('Sign in first');
  const user = store.getUser(req.user.id);
  const wait = sessions.waitSeconds(user.username);
  if (wait) return res.status(429).json({ error: `Too many wrong passwords — try again in ${wait} seconds` });
  if (!checkSecret(req.body?.current, user)) { sessions.failed(user.username); throw new BadRequest('Current password is wrong'); }
  sessions.succeeded(user.username);
  const password = rbac.checkPassword(req.body?.password);
  const updated = store.updateUser(user.id, { ...secretFields(password), must_change: false });
  auditBy(user.username, 'user.password', `${user.username} changed their password`, { entity: 'user', id: user.id });
  res.json({ user: meOf(updated) });
});

// Old single-PIN lock: only until accounts exist.
app.post('/api/auth/unlock', (req, res) => {
  if (usersEnabled() || !config.pin) return res.json({ unlocked: !usersEnabled() });
  const wait = sessions.waitSeconds();
  if (wait) return res.status(429).json({ error: `Too many wrong PINs — try again in ${wait} seconds` });
  if (!auth.verifyPin(req.body?.pin, config.pin)) { sessions.failed(); throw new BadRequest('Wrong PIN'); }
  sessions.succeeded();
  res.setHeader('Set-Cookie', auth.sessionCookie(sessions.create()));
  res.json({ unlocked: true });
});
app.post('/api/auth/lock', (req, res) => {
  sessions.remove(auth.readCookie(req));
  res.setHeader('Set-Cookie', auth.clearCookie());
  res.json({ unlocked: false });
});
app.put('/api/auth/pin', (req, res) => {
  if (usersEnabled()) throw new BadRequest('The PIN is replaced by user accounts');
  const { current, pin } = req.body || {};
  if (config.pin) {
    if (!sessions.touch(auth.readCookie(req))) return res.status(401).json({ error: 'StaffPay is locked — enter your PIN', code: 'locked' });
    const wait = sessions.waitSeconds();
    if (wait) return res.status(429).json({ error: `Too many wrong PINs — try again in ${wait} seconds` });
    if (!auth.verifyPin(current, config.pin)) { sessions.failed(); throw new BadRequest('Current PIN is wrong'); }
    sessions.succeeded();
  }
  sessions.clear();
  if (!pin) {
    delete config.pin;
    saveConfig();
    audit('security.pin', 'PIN removed');
    res.setHeader('Set-Cookie', auth.clearCookie());
    return res.json({ pin_set: false });
  }
  if (!auth.PIN.test(String(pin))) throw new BadRequest('PIN must be 4 to 8 digits');
  config.pin = auth.hashPin(pin);
  saveConfig();
  audit('security.pin', 'PIN set or changed');
  res.setHeader('Set-Cookie', auth.sessionCookie(sessions.create()));
  res.json({ pin_set: true });
});

// Admin: manage accounts.
app.get('/api/users', (req, res) => res.json({ users: store.listUsers().map(rbac.publicUser) }));

app.post('/api/users', (req, res) => {
  const role = req.body?.role === 'admin' ? 'admin' : 'payroll';
  const username = rbac.checkUsername(req.body?.username);
  const password = rbac.checkPassword(req.body?.password);
  const name = String(req.body?.name || '').trim().slice(0, 60) || username;
  const user = store.createUser({ id: newId(), username, name, role, perms: role === 'admin' ? [] : rbac.cleanPerms(req.body?.perms), must_change: true, ...secretFields(password) });
  audit('user.create', `Created ${role} user "${username}"${user.perms.length ? ` (can also: ${user.perms.join(', ')})` : ''}`, { entity: 'user', id: user.id });
  res.json({ user: rbac.publicUser(user), users: store.listUsers().map(rbac.publicUser) });
});

// {name, username, role, perms, active}
app.put('/api/users/:id', (req, res) => {
  const cur = store.getUser(req.params.id);
  if (!cur) throw new BadRequest('Unknown user');
  const b = req.body || {};
  const patch = {};
  if (b.name !== undefined) patch.name = String(b.name).trim().slice(0, 60) || cur.username;
  if (b.username !== undefined) patch.username = rbac.checkUsername(b.username);
  if (b.role !== undefined) patch.role = b.role === 'admin' ? 'admin' : 'payroll';
  if (b.perms !== undefined) patch.perms = rbac.cleanPerms(b.perms);
  if (b.active !== undefined) patch.active = Boolean(b.active);
  if (cur.id === req.user.id && (patch.role === 'payroll' || patch.active === false)) throw new BadRequest('You can\'t switch off or demote your own account');
  const user = store.updateUser(cur.id, patch);
  if (patch.active === false || patch.role || patch.username) sessions.removeUser(cur.id);
  const changes = Object.keys(patch).map(k => (k === 'active' ? (patch.active ? 'switched on' : 'switched off') : k)).join(', ');
  audit('user.update', `Changed user "${cur.username}": ${changes}`, { entity: 'user', id: cur.id, detail: { patch } });
  res.json({ user: rbac.publicUser(user), users: store.listUsers().map(rbac.publicUser) });
});

// Admin sets a new password; the user must choose their own at the next sign-in.
app.post('/api/users/:id/password', (req, res) => {
  const cur = store.getUser(req.params.id);
  if (!cur) throw new BadRequest('Unknown user');
  store.updateUser(cur.id, { ...secretFields(rbac.checkPassword(req.body?.password)), must_change: cur.id !== req.user.id });
  sessions.removeUser(cur.id);
  audit('user.password', `Reset the password of "${cur.username}"`, { entity: 'user', id: cur.id });
  res.json({ users: store.listUsers().map(rbac.publicUser) });
});

app.delete('/api/users/:id', (req, res) => {
  const cur = store.getUser(req.params.id);
  if (!cur) throw new BadRequest('Unknown user');
  if (cur.id === req.user.id) throw new BadRequest('You can\'t delete your own account');
  store.deleteUser(cur.id);
  sessions.removeUser(cur.id);
  audit('user.delete', `Deleted user "${cur.username}"`, { entity: 'user', id: cur.id });
  res.json({ users: store.listUsers().map(rbac.publicUser) });
});

// Forgot the admin password: run  StaffPay --reset-admin  on this computer. It prints a temporary password
// (the admin must change it at the next sign-in) and exits.
if (process.argv.includes('--reset-admin')) {
  try {
    const admin = store.listUsers().find(u => u.role === 'admin');
    if (!admin) {
      console.log('There is no admin account to reset. Open StaffPay and create one under Settings → Users.');
    } else {
      const temp = crypto.randomBytes(9).toString('base64url');
      store.updateUser(admin.id, { ...secretFields(temp), active: true, must_change: true });
      store.logAudit({ action: 'user.password', entity: 'user', id: admin.id, summary: `Admin password reset from the computer for "${admin.username}"`, by: 'this computer' });
      console.log(`Admin account: ${admin.username}\nTemporary password: ${temp}\nSign in with it; StaffPay will ask for a new password.`);
    }
  } catch (e) { console.error('Could not reset the admin password:', e.message); }
  process.exit(0);
}

// The data file can't be opened (damaged, or not a database): StaffPay still starts, but every data request
// answers 503 until a backup is restored (the page then shows its recovery screen).
let dbBroken = null;
// A brand-new install (no data, no accounts, no PIN) starts with admin / admin; the first sign-in forces a new password.
// Existing installs keep working as before.
function seedDefaultAdmin() {
  if (store.countUsers() > 0 || config.pin || store.hasData()) return;
  const user = store.createUser({ id: newId(), username: 'admin', name: 'Admin', role: 'admin', must_change: true, ...secretFields('admin') });
  store.logAudit({ action: 'user.create', entity: 'user', id: user.id, summary: 'Created the default admin account "admin"', by: 'this computer' });
}
function startData() {
  try {
    migrateData();
    dbBroken = null;
    seedDefaultAdmin();
  } catch (e) {
    dbBroken = e.message || String(e);
    console.error(`StaffPay cannot read its data file (${dbBroken}). Restore a backup from the page that opens.`);
  }
  if (!dbBroken) { try { establishTrust(); } catch (e) { console.error('Trust set-up failed:', e.message); } }
  runHealth();
}

// ---------- Data migrations ----------
// Database: data written by older versions (settings.json, months/*.json, current_upload.json) is imported into
// staffpay.db once, after a safety backup; the JSON files are kept in data/legacy-json/. Then v5: duplicate-ID
// staff keys "<id>_2"… become "<id>_1"… (in staff, advances and every saved month).
function migrateData() {
  // Back up first, before anything opens (and so creates) the database file: that backup is then the old JSON files.
  if (store.legacyFiles().length && (!fs.existsSync(store.dbFile()) || !store.hasData())) backupQuietly('before database upgrade');
  const moved = store.migrateFromJson();
  if (moved?.moved_to) console.log(`Moved ${moved.staff} staff and ${moved.months} month(s) into the database. The old JSON files are kept in ${moved.moved_to}`);
  else if (moved?.skipped) console.log('Found old JSON files next to a database that already has data — the database is used and the JSON files were left alone.');
  const raw = store.readSettings();
  if (!Object.keys(raw).length) return;
  if (raw.version >= 5) {
    // Save defaults added by newer versions quietly, so the activity log only shows people's own changes.
    store.writeSettings(normalizeSettings(raw), { audit: false });
    return;
  }
  const renames = renumberDuplicateIds(raw);
  store.tx(() => {
    if (Object.keys(renames).length) {
      backupQuietly('before employee ID update');
      for (const m of store.listMonths()) {
        const rec = store.loadMonth(m);
        let changed = false;
        for (const e of rec.parsed.employees) if (renames[e.id]) { e.id = renames[e.id]; changed = true; }
        if (changed) store.saveMonth(rec);
      }
      console.log(`Renamed duplicate employee IDs: ${Object.entries(renames).map(([a, b]) => `${a} → ${b}`).join(', ')}`);
    }
    store.writeSettings({ ...normalizeSettings(raw), version: SETTINGS_VERSION }, { audit: false });
  });
}
startData();
setTimeout(dailyTick, 30 * 1000).unref();
setInterval(dailyTick, 60 * 60 * 1000).unref();

app.use((err, req, res, next) => {
  if (!err.status || err.status >= 500) console.error(err);
  res.status(err.status || 500).json({ error: err.message || 'Internal server error', ...(err.licenseCode && { code: err.licenseCode }) });
});

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}
const shouldOpen = (PACKAGED || process.argv.includes('--open')) && !process.argv.includes('--no-open');

// Is the thing on our port already StaffPay? (e.g. the shortcut was clicked twice)
function isStaffPayRunning() {
  return new Promise(resolve => {
    const req = http.get(`${URL}/api/version`, { timeout: 2000 }, res => {
      let body = '';
      res.on('data', c => (body += c));
      res.on('end', () => { try { resolve(Boolean(JSON.parse(body).version)); } catch { resolve(false); } });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

// No login: only listen on this machine.
const server = app.listen(PORT, '127.0.0.1', () => {
  console.log(`StaffPay ${pkg.version} running at ${URL}`);
  console.log(`Data folder: ${DATA_DIR}`);
  console.log(`Payslips folder: ${outputDir()}`);
  if (PACKAGED) console.log('\nKeep this window open while using StaffPay. Close it to stop the app.');
  if (shouldOpen) openBrowser(URL);
});
server.on('error', async err => {
  if (err.code === 'EADDRINUSE' && await isStaffPayRunning()) {
    console.log(`StaffPay is already running — opening ${URL}`);
    if (shouldOpen) openBrowser(URL);
    setTimeout(() => process.exit(0), 1500);
    return;
  }
  console.error(err.code === 'EADDRINUSE'
    ? `Port ${PORT} is used by another program. Close it, or set the PORT environment variable.`
    : err.message);
  // Give the user time to read the message before the window closes.
  setTimeout(() => process.exit(1), PACKAGED ? 20000 : 0);
});
