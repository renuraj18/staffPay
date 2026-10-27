// Licensing — entirely on this computer, no internet needed.
//
// - License key: `base64url(JSON).base64url(Ed25519 signature)`, signed offline by the vendor
//   (tools/make-license.js) for ONE computer (`machine`). The app holds only the PUBLIC key (lib/license-keys.js),
//   so it can check a key but never make one. Employee/company limits and the expiry are inside the signed payload.
// - Free trial: 14 days from the first run. With no server to remember it, the start date is written, sealed against
//   editing, to three independent places (config.json, the database, and the Windows registry); the EARLIEST valid
//   one always wins and a missing one is repaired. Starting over needs all three wiped and the data deleted too.
//   A vendor can also issue a short license key as a trial extension.
// - Time never goes backwards: "now" is never earlier than the last time the app ran or the newest timestamp in the
//   data (activity log, uploads), so winding the clock back does not extend anything.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const defaultKeys = require('./license-keys');

const DAY = 24 * 60 * 60 * 1000;
const TRIAL_DAYS = 14;
const GRACE_DAYS = 14;    // after a license expires the app keeps working (with a warning) this long

const b64 = {
  enc: v => Buffer.from(v).toString('base64url'),
  dec: v => Buffer.from(String(v), 'base64url'),
};

// ---------- This computer ----------

// Something stable and unique to the OS install; never shown as is (see machineCode).
function rawMachineId() {
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  try {
    if (process.platform === 'win32') {
      const m = run('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid']).match(/MachineGuid\s+REG_SZ\s+(\S+)/i);
      if (m) return m[1];
    } else if (process.platform === 'darwin') {
      const m = run('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']).match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      if (m) return m[1];
    } else {
      for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try { const s = fs.readFileSync(f, 'utf8').trim(); if (s) return s; } catch { /* next */ }
      }
    }
  } catch { /* fall through */ }
  return null;
}

// The code a customer sends to get a key: 20 hex characters from a salted hash, like ABCD-EF01-2345-6789-ABCD.
function machineCodeFrom(raw) {
  const hex = crypto.createHash('sha256').update(`staffpay|${raw}`).digest('hex').slice(0, 20).toUpperCase();
  return hex.match(/.{4}/g).join('-');
}
const normalizeMachine = s => String(s || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();

let cachedMachine;
function machineCode() {
  if (cachedMachine) return cachedMachine;
  const raw = rawMachineId();
  if (!raw) throw new Error('Could not read this computer\'s ID, so a license can\'t be tied to it');
  return (cachedMachine = machineCodeFrom(raw));
}

// ---------- Signed tokens ----------

function signToken(payload, privateKey) {
  const body = b64.enc(JSON.stringify(payload));
  const sig = crypto.sign(null, Buffer.from(body), privateKey);
  return `${body}.${b64.enc(sig)}`;
}

// -> {payload} or {error}. Whitespace and line breaks (from copy & paste) are ignored.
function openToken(token, publicKey) {
  const parts = String(token || '').replace(/\s+/g, '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { error: 'invalid' };
  try {
    if (!crypto.verify(null, Buffer.from(parts[0]), publicKey, b64.dec(parts[1]))) return { error: 'bad_signature' };
    const payload = JSON.parse(b64.dec(parts[0]).toString('utf8'));
    return payload && typeof payload === 'object' ? { payload } : { error: 'invalid' };
  } catch { return { error: 'invalid' }; }
}

const MESSAGES = {
  invalid: 'That doesn\'t look like a StaffPay license key — copy the whole key, with nothing missing',
  bad_signature: 'This license key is not valid',
  wrong_machine: 'This key was issued for a different computer, so it can\'t be used here',
  expired: 'This license has expired',
};

// A license key for this computer. -> {ok, license} | {ok: false, reason, message}
function checkLicenseKey(key, { machine, now = Date.now(), keys = defaultKeys } = {}) {
  const { payload, error } = openToken(key, keys.license);
  if (error) return { ok: false, reason: error, message: MESSAGES[error] };
  if (payload.t !== 'license') return { ok: false, reason: 'invalid', message: MESSAGES.invalid };
  if (normalizeMachine(payload.machine) !== normalizeMachine(machine)) {
    return { ok: false, reason: 'wrong_machine', message: MESSAGES.wrong_machine, license: payload };
  }
  const expires = payload.expires ? Date.parse(payload.expires) : null;
  if (expires !== null && !Number.isFinite(expires)) return { ok: false, reason: 'invalid', message: MESSAGES.invalid };
  if (expires !== null && now > expires + GRACE_DAYS * DAY) return { ok: false, reason: 'expired', message: MESSAGES.expired, license: payload };
  return { ok: true, license: payload };
}

// ---------- The trial record ----------

// "<base64url {s: start ms}>.<hmac>": editing the date breaks the seal. The secret is in the app, so this stops
// casual editing (and mixing up files), not someone who takes the program apart — that is true of any offline scheme.
const trialSecret = keys => crypto.createHash('sha256').update(`staffpay|trial|${keys.license}`).digest();
function sealTrial(startedMs, keys = defaultKeys) {
  const body = b64.enc(JSON.stringify({ s: startedMs }));
  return `${body}.${crypto.createHmac('sha256', trialSecret(keys)).update(body).digest('hex')}`;
}
// -> the start (ms) or null when the text is not a genuine record.
function openTrialMark(text, keys = defaultKeys) {
  const [body, mac] = String(text || '').trim().split('.');
  if (!body || !mac) return null;
  const want = crypto.createHmac('sha256', trialSecret(keys)).update(body).digest();
  const got = Buffer.from(mac, 'hex');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try { const s = Number(JSON.parse(b64.dec(body).toString('utf8')).s); return Number.isFinite(s) && s > 0 ? s : null; } catch { return null; }
}

// Reads the record from every place, keeps the earliest genuine one and repairs the places that lack it.
// stores: [{name, read(), write(text)}]. -> {start, tampered, repaired: [names]}
//   tampered: a record exists but none of them is genuine (edited or damaged) — the trial start can't be known.
function resolveTrial(stores, { now, keys = defaultKeys } = {}) {
  const reads = stores.map(st => { let raw = null; try { raw = st.read(); } catch { /* unreadable = missing */ } return { st, raw: raw || null }; });
  const good = reads.map(r => ({ ...r, start: r.raw ? openTrialMark(r.raw, keys) : null }));
  const starts = good.map(r => r.start).filter(Boolean);
  const start = starts.length ? Math.min(...starts) : null;
  if (start === null && good.some(r => r.raw)) return { start: null, tampered: true, repaired: [] };
  const first = start ?? now;
  const text = sealTrial(first, keys);
  const repaired = [];
  for (const r of good) {
    if (r.start === first) continue;
    try { r.st.write(text); repaired.push(r.st.name); } catch { /* a place that can't be written is skipped */ }
  }
  return { start: first, tampered: false, repaired, fresh: start === null };
}

// ---------- Withdrawn licenses (from the Cloudflare check) ----------

// The signed "suspended" / "revoked" reply is kept in two places (config.json and the database). Any genuine copy for
// this license applies; the newest wins; a missing copy is rewritten. A later signed "active" reply removes them.
// stores: [{name, read(), write(text|null)}]. -> the reply payload or null.
function resolveNotice(stores, licenseId, { keys = defaultKeys } = {}) {
  if (!keys.cloud) return null;
  let best = null;
  const reads = stores.map(st => {
    let raw = null;
    try { raw = st.read() || null; } catch { /* unreadable = missing */ }
    const { payload } = raw ? openToken(raw, keys.cloud) : {};
    const ok = payload && payload.t === 'cloud' && payload.license_id === licenseId && ['suspended', 'revoked'].includes(payload.status) && Number.isFinite(Date.parse(payload.at));
    if (ok && (!best || Date.parse(payload.at) > Date.parse(best.payload.at))) best = { payload, raw };
    return { st, raw };
  });
  if (!best) return null;
  for (const r of reads) { if (r.raw !== best.raw) { try { r.st.write(best.raw); } catch { /* skipped */ } } }
  return best.payload;
}

// The Windows registry (a file elsewhere on other systems): the one place that survives deleting the app's folders.
function osTrialStore() {
  if (process.platform === 'win32') {
    const key = 'HKCU\\Software\\StaffPay';
    const run = args => execFileSync('reg', args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    return {
      name: 'registry',
      read: () => run(['query', key, '/v', 'Install']).match(/Install\s+REG_SZ\s+(\S+)/)?.[1] || null,
      write: text => run(['add', key, '/v', 'Install', '/t', 'REG_SZ', '/d', text, '/f']),
    };
  }
  const file = process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support', 'StaffPay', '.install')
    : path.join(os.homedir(), '.config', 'staffpay', '.install');
  return {
    name: 'system file',
    read: () => fs.readFileSync(file, 'utf8').trim(),
    write: text => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); },
  };
}

// ---------- Status ----------

// config: the app's config.json object (license_key). trial: {start (ms) | null, tampered} from resolveTrial.
// -> {mode: 'licensed' | 'trial' | 'locked', reason, days_left, ...}. Does not write anything.
function evaluate(config, { machine, now = Date.now(), keys = defaultKeys, trial = { start: null, tampered: false }, noticeFor = () => null } = {}) {
  const base = { machine_code: machine, trial_days: TRIAL_DAYS };
  const daysLeft = until => Math.max(0, Math.ceil((until - now) / DAY));
  let licenseProblem = null;

  if (config.license_key) {
    const r = checkLicenseKey(config.license_key, { machine, now, keys });
    if (r.ok) {
      const l = r.license;
      const expires = l.expires ? Date.parse(l.expires) : null;
      // Your Cloudflare Worker withdrew this license (and the app heard about it): locked, however valid the key is.
      const notice = noticeFor(l.id);
      if (notice) {
        return {
          ...base, mode: 'locked', reason: `license_${notice.status}`, customer: l.customer || '', license_id: l.id || '', message: notice.message || '',
          max_employees: l.max_employees ?? null, max_companies: l.max_companies ?? null, issued: l.issued || null, expires: l.expires || null, license_problem: null,
        };
      }
      return {
        ...base, mode: 'licensed', customer: l.customer || '', license_id: l.id || '', max_employees: l.max_employees ?? null, max_companies: l.max_companies ?? null,
        features: l.features || [], issued: l.issued || null, expires: l.expires || null,
        grace: expires !== null && now > expires, days_left: expires === null ? null : daysLeft(expires),
      };
    }
    licenseProblem = r;
  }

  const expired = licenseProblem?.reason === 'expired';
  if (trial.tampered) return { ...base, mode: 'locked', reason: expired ? 'license_expired' : 'trial_tampered', license_problem: licenseProblem };
  if (trial.start === null || trial.start === undefined) {
    // No record yet (only the pure function sees this; the app always writes one first).
    if (licenseProblem) return { ...base, mode: 'locked', reason: expired ? 'license_expired' : 'trial_expired', license_problem: licenseProblem };
    return { ...base, mode: 'trial', days_left: TRIAL_DAYS, license_problem: null };
  }
  const ends = trial.start + TRIAL_DAYS * DAY;
  if (now < ends) return { ...base, mode: 'trial', days_left: daysLeft(ends), trial_ends: new Date(ends).toISOString(), license_problem: licenseProblem };
  return { ...base, mode: 'locked', reason: expired ? 'license_expired' : 'trial_expired', trial_ends: new Date(ends).toISOString(), license_problem: licenseProblem };
}

// ---------- Stateful wrapper used by the server ----------

// getConfig/saveConfig: the app's config object. stores: the places the trial record lives (see resolveTrial);
// floors: functions returning the newest time seen in the data (ms), so the clock can't be wound back;
// seen: {read(), write(ms)} an extra place that remembers the last time the app ran.
function createLicensing({ getConfig, saveConfig, machine = machineCode, now = Date.now, keys = defaultKeys, stores = [], floors = [], seen = null, notices = [] }) {
  const SAVE_EVERY = 10 * 60 * 1000;
  const TRIAL_TTL = 5 * 60 * 1000;   // the trial record is re-read (and repaired) this often
  const FLOOR_TTL = 60 * 1000;
  const NOTICE_TTL = 60 * 1000;
  let trial = null, trialAt = 0, floor = 0, floorAt = 0, noticeCache = null;

  // Time never goes backwards: the latest of the clock, the last time the app ran (config and database) and the
  // newest timestamp in the data.
  function clock() {
    const config = getConfig();
    const wall = now();
    if (wall - floorAt > FLOOR_TTL) {
      floorAt = wall;
      floor = Math.max(0, ...floors.map(f => { try { return Number(f()) || 0; } catch { return 0; } }));
      try { floor = Math.max(floor, Number(seen?.read()) || 0); } catch { /* ignore */ }
    }
    const last = Number(config.last_seen) || 0;
    const t = Math.max(wall, last, floor);
    if (t - last > SAVE_EVERY) {
      config.last_seen = t;
      try { saveConfig(); } catch { /* read-only config: ignore */ }
      try { seen?.write(t); } catch { /* ignore */ }
    }
    return t;
  }

  function trialRecord(t, force = false) {
    if (!trial || force || t - trialAt > TRIAL_TTL || t < trialAt) {
      trial = resolveTrial(stores, { now: t, keys });
      trialAt = t;
    }
    return trial;
  }

  // The withdrawal notice for a license, cached for a minute (it is read on every request).
  function noticeFor(id, t) {
    if (!notices.length) return null;
    if (!noticeCache || noticeCache.id !== id || t - noticeCache.at > NOTICE_TTL || t < noticeCache.at) {
      noticeCache = { id, at: t, payload: resolveNotice(notices, id, { keys }) };
    }
    return noticeCache.payload;
  }

  const status = () => {
    const t = clock();
    return evaluate(getConfig(), { machine: machine(), now: t, keys, trial: trialRecord(t), noticeFor: id => noticeFor(id, t) });
  };

  // The stored key, checked as a key (ignoring any withdrawal notice): the cloud check needs its ID.
  const currentLicense = () => {
    const config = getConfig();
    if (!config.license_key) return null;
    const r = checkLicenseKey(config.license_key, { machine: machine(), now: clock(), keys });
    return r.ok ? r.license : null;
  };

  // Stores (token) or clears (null) the signed withdrawal reply in every place.
  function setNotice(token) {
    for (const st of notices) { try { st.write(token || null); } catch { /* skipped */ } }
    noticeCache = null;
  }

  function setKey(key) {
    const config = getConfig();
    const r = checkLicenseKey(key, { machine: machine(), now: clock(), keys });
    if (!r.ok) throw Object.assign(new Error(r.message), { status: 400, reason: r.reason });
    config.license_key = String(key).replace(/\s+/g, '');
    saveConfig();
    return status();
  }

  return { status, setKey, currentLicense, setNotice, machine: () => machine(), refreshTrial: () => trialRecord(clock(), true) };
}

// What identifies the license in use; kept when a key is activated so later changes outside the app can be noticed.
// (max_companies is always present, null = unlimited, so keys and saved copies from before it existed still match.)
const fingerprint = st => (st?.mode === 'licensed'
  ? { id: st.license_id || '', customer: st.customer || '', max_employees: st.max_employees ?? null, max_companies: st.max_companies ?? null, issued: st.issued || null, expires: st.expires || null }
  : null);
const fingerprintOf = f => (f ? fingerprint({ mode: 'licensed', license_id: f.id, customer: f.customer, max_employees: f.max_employees, max_companies: f.max_companies, issued: f.issued, expires: f.expires }) : null);

const describe = f => `${f.customer || 'unnamed'} (${f.max_employees ?? 'no'} employee limit, ${f.max_companies ?? 'no'} company limit, until ${f.expires || 'no expiry'}${f.id ? `, ${f.id}` : ''})`;

// Compares the license in use with the one activated through StaffPay, and the people and companies in use with
// its limits. status: evaluate() result; seen: the stored fingerprint; hasKey: a key is stored; used: employees in
// use; companiesUsed: companies set up. -> health checks [{id, label, status, detail, alert: true}]
function licenseChecks({ status, seen, hasKey, used, companiesUsed = 0 }) {
  const out = [];
  const now = fingerprint(status);
  if (seen && !hasKey) {
    out.push({ id: 'license', label: 'License key is in place', status: 'warn', alert: true, detail: `The license key that was activated for ${describe(fingerprintOf(seen))} is no longer stored` });
  } else if (seen && now && JSON.stringify(fingerprintOf(seen)) !== JSON.stringify(now)) {
    out.push({ id: 'license', label: 'License is the one that was activated', status: 'warn', alert: true, detail: `Activated here: ${describe(fingerprintOf(seen))}. Now in use: ${describe(now)} — changed outside StaffPay` });
  } else {
    out.push({ id: 'license', label: 'License is the one that was activated', status: 'ok', detail: now ? describe(now) : status?.mode === 'trial' ? 'On the free trial' : '' });
  }
  const limit = key => (status?.mode === 'licensed' && status[key] !== null && status[key] !== undefined ? status[key] : null);
  const maxE = limit('max_employees');
  if (maxE !== null && used > maxE) {
    out.push({ id: 'seats', label: 'Employees are within the license', status: 'warn', alert: true, detail: `${used} employees are in use but the license allows ${maxE}. Salary exports and slips are paused until this is fixed (mark staff who left, or get a larger license)` });
  } else {
    out.push({ id: 'seats', label: 'Employees are within the license', status: 'ok', detail: maxE !== null ? `${used} of ${maxE}` : '' });
  }
  const maxC = limit('max_companies');
  if (maxC !== null && companiesUsed > maxC) {
    out.push({ id: 'companies', label: 'Companies are within the license', status: 'warn', alert: true, detail: `${companiesUsed} companies are set up but the license allows ${maxC}. Salary exports and slips are paused until this is fixed (remove a company, or get a larger license)` });
  } else {
    out.push({ id: 'companies', label: 'Companies are within the license', status: 'ok', detail: maxC !== null ? `${companiesUsed} of ${maxC}` : '' });
  }
  return out;
}

// Employees who count against the license: everyone without a "left" date.
const activeEmployees = settings => Object.values(settings?.staff || {}).filter(s => !s.left_on).length;
// Companies set up (the firms whose accounts pay the staff).
const activeCompanies = settings => Object.keys(settings?.companies || {}).length;

module.exports = {
  TRIAL_DAYS, GRACE_DAYS, rawMachineId, machineCode, machineCodeFrom, normalizeMachine,
  signToken, openToken, checkLicenseKey, sealTrial, openTrialMark, resolveTrial, resolveNotice, osTrialStore, evaluate, createLicensing, activeEmployees, activeCompanies, fingerprint, fingerprintOf, licenseChecks,
};
