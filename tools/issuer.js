// Vendor-side license issuing, shared by tools/make-license.js (command line) and tools/license-console.js (web UI).
// Not shipped in the app. Reads the private signing key from the keys folder (default ~/.staffpay-keys).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { signToken, normalizeMachine } = require('../lib/license');

const DEFAULT_KEYS_DIR = path.join(os.homedir(), '.staffpay-keys');
const ID = /^[A-Za-z0-9._-]{1,64}$/;   // the same rule the Cloudflare Worker applies
const bad = msg => Object.assign(new Error(msg), { status: 400 });

// Checks what you typed (strings from the command line or values from a form) -> clean values, or throws.
function validate(input = {}) {
  const customer = String(input.customer ?? '').trim();
  if (!customer) throw bad('The customer name is required');
  const machine = normalizeMachine(input.machine);
  if (!machine) throw bad('The computer code is required (the customer copies it from Settings → License)');
  if (!/^[0-9A-F]{20}$/.test(machine)) throw bad('The computer code should be 20 letters/digits, like ABCD-EF01-2345-6789-ABCD');

  const trialRaw = input.trial === undefined || input.trial === '' || input.trial === null || input.trial === false ? null : Number(input.trial);
  if (trialRaw !== null && (!Number.isInteger(trialRaw) || trialRaw < 1 || trialRaw > 90)) throw bad('A trial extension is a whole number of days, 1 to 90');
  const employeesRaw = input.employees ?? (trialRaw !== null ? 9999 : undefined);
  const employees = Number(employeesRaw);
  if (employeesRaw === undefined || employeesRaw === '' || !Number.isInteger(employees) || employees < 1) throw bad('Employees must be a whole number of 1 or more');

  // Companies: a number, or "unlimited". Required, so "unlimited" is never issued by accident.
  const companiesRaw = input.companies ?? (trialRaw !== null ? 'unlimited' : undefined);
  const companiesText = companiesRaw === undefined || companiesRaw === null ? '' : String(companiesRaw).trim().toLowerCase();
  if (!companiesText) throw bad('Companies is required: a number (1 or more), or "unlimited"');
  const companies = companiesText === 'unlimited' ? null : Number(companiesText);
  if (companies !== null && (!Number.isInteger(companies) || companies < 1)) throw bad('Companies must be a whole number of 1 or more, or "unlimited"');

  const days = trialRaw ?? Number(input.days === undefined || input.days === '' ? 365 : input.days);
  if (!Number.isFinite(days) || days < 1 || days > 3650) throw bad('Days must be a number from 1 to 3650');
  const features = Array.isArray(input.features) ? input.features : String(input.features ?? '').split(',');
  const id = input.id === undefined || input.id === null || input.id === '' || input.id === true ? '' : String(input.id).trim();
  if (id && !ID.test(id)) throw bad('The license ID can only use letters, digits, dots, dashes and underscores (up to 64 characters)');
  return {
    customer, machine, employees, companies, days, trial: trialRaw, id,
    features: features.map(s => String(s).trim()).filter(Boolean).slice(0, 12).concat(trialRaw !== null && !features.some(s => String(s).trim()) ? ['Trial extension'] : []),
    note: String(input.note ?? '').trim().slice(0, 300),
  };
}

// Signs a license and appends it to issued.log. -> {payload, key, entry}
function issueLicense(input, { keysDir = DEFAULT_KEYS_DIR, now = new Date() } = {}) {
  const v = validate(input);
  const keyFile = path.join(keysDir, 'license-private.pem');
  if (!fs.existsSync(keyFile)) throw Object.assign(new Error(`No signing key at ${keyFile}. Run: node tools/make-license.js --init`), { status: 500 });
  const issued = now.toISOString().slice(0, 10);
  const payload = {
    t: 'license',
    id: v.id || `LIC-${issued.replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
    customer: v.customer,
    machine: v.machine.match(/.{4}/g).join('-'),
    max_employees: v.employees,
    max_companies: v.companies,
    issued,
    expires: new Date(now.getTime() + v.days * 86400000).toISOString().slice(0, 10),
    features: v.features,
  };
  const key = signToken(payload, crypto.createPrivateKey(fs.readFileSync(keyFile)));
  const entry = { ...payload, key, ...(v.note ? { note: v.note } : {}), logged_at: now.toISOString() };
  fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(path.join(keysDir, 'issued.log'), `${JSON.stringify(entry)}\n`);
  return { payload, key, entry };
}

// Every key ever issued (oldest first). Lines that can't be read are skipped.
function readIssued(keysDir = DEFAULT_KEYS_DIR) {
  let text = '';
  try { text = fs.readFileSync(path.join(keysDir, 'issued.log'), 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(e => e && e.id);
}

// -> Map id → {latest (the newest key for that license), history: [older entries, newest first]}
function byLicense(entries) {
  const map = new Map();
  for (const e of entries) {
    const cur = map.get(e.id) || { latest: null, history: [] };
    if (cur.latest) cur.history.unshift(cur.latest);
    cur.latest = e;
    map.set(e.id, cur);
  }
  return map;
}

module.exports = { DEFAULT_KEYS_DIR, ID, validate, issueLicense, readIssued, byLicense };
