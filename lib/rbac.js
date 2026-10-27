// Roles and permissions. Two roles:
//   admin    everything, including salary rules, staff, companies, advances, settings, backups and users.
//   payroll  uploads attendance sheets and sees the calculated salaries read-only (no bank details); can print and
//            export salary slips. The admin can also allow, per user, attendance corrections and marking as paid.
// Permissions are checked on the server for every request; the page only hides what a user can't use.
const ALL_PERMS = ['upload', 'corrections', 'payments', 'export', 'bank', 'admin'];
const OPTIONAL_PERMS = ['corrections', 'payments'];       // switched on per payroll user by the admin
const ROLES = ['admin', 'payroll'];

const permissionsOf = user => {
  if (!user) return [];
  if (user.role === 'admin') return ALL_PERMS;
  return ['upload', 'export', ...(user.perms || []).filter(p => OPTIONAL_PERMS.includes(p))];
};
const can = (user, perm) => permissionsOf(user).includes(perm);

// What a request needs: a list of permissions ([] = any signed-in user). Anything not listed that changes data
// needs 'admin', so a new endpoint is closed until it is added here on purpose.
// `path` is relative to /api, e.g. '/months/2026-09/lock'.
function requiredPerms(method, path, body) {
  const m = String(method).toUpperCase();
  if (m === 'GET' || m === 'HEAD') {
    if (/^\/(staff\.xlsx|companies\/[^/]+\/bank-transfer\.xlsx)$/.test(path)) return ['bank'];
    if (/^\/(export\.xlsx|slips\.zip|slips\.pdf|staff\/[^/]+\/slip\.pdf)$/.test(path)) return ['export'];
    if (/^\/(audit|audit\.csv|folders|health|health\.json|users)$/.test(path)) return ['admin'];
    return [];
  }
  if (m === 'POST' && path === '/upload') return ['upload'];
  if (m === 'POST' && path === '/slips/save') return ['export'];
  if (m === 'PUT' && path === '/months/active') return [];
  if (m === 'PUT' && path === '/month/edits') {
    const need = [];
    if (body?.days || body?.adjustments) need.push('corrections');
    if (body?.paid) need.push('payments');
    return need.length ? need : ['admin'];
  }
  if (/^\/auth\//.test(path)) return [];           // sign-in, sign-out, own password: the handlers check themselves
  return ['admin'];
}

const USERNAME = /^[a-z0-9][a-z0-9._-]{2,29}$/;
const normalizeUsername = v => String(v ?? '').trim().toLowerCase();
function checkUsername(v) {
  const u = normalizeUsername(v);
  if (!USERNAME.test(u)) throw Object.assign(new Error('Username must be 3–30 letters, digits, dots, dashes or underscores'), { status: 400 });
  return u;
}
function checkPassword(v) {
  const p = String(v ?? '');
  if (p.length < 8) throw Object.assign(new Error('Password must be at least 8 characters'), { status: 400 });
  if (p.length > 100) throw Object.assign(new Error('Password is too long (100 characters at most)'), { status: 400 });
  return p;
}
const cleanPerms = list => [...new Set((Array.isArray(list) ? list : []).filter(p => OPTIONAL_PERMS.includes(p)))];

// Bank details are only for people with the 'bank' permission; also nobody but an admin gets the undo hint.
const BANK_STAFF = ['bank_account_name', 'bank_account_number', 'bank_ifsc'];
const BANK_COMPANY = ['bank_name', 'account_name', 'account_number', 'ifsc'];
const without = (obj, keys) => { const o = { ...obj }; for (const k of keys) delete o[k]; return o; };
function redact(body, user) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  let out = body;
  if (!can(user, 'bank')) {
    out = { ...out };
    if (out.settings) {
      out.settings = {
        ...out.settings,
        staff: Object.fromEntries(Object.entries(out.settings.staff || {}).map(([id, s]) => [id, without(s, BANK_STAFF)])),
        companies: Object.fromEntries(Object.entries(out.settings.companies || {}).map(([id, c]) => [id, without(c, BANK_COMPANY)])),
      };
    }
    if (out.staff && typeof out.staff === 'object' && !Array.isArray(out.staff)) out.staff = without(out.staff, BANK_STAFF);
  }
  if (!can(user, 'admin') && 'undo' in out) out = { ...out, undo: null };
  return out;
}

// The user as the page needs to know it (never the password hash).
const publicUser = u => u && ({
  id: u.id, username: u.username, name: u.name, role: u.role, perms: u.perms || [], active: u.active !== false && u.active !== 0,
  must_change: Boolean(u.must_change), permissions: permissionsOf(u), created_at: u.created_at, last_login: u.last_login || null,
});

module.exports = { ALL_PERMS, OPTIONAL_PERMS, ROLES, permissionsOf, can, requiredPerms, checkUsername, checkPassword, normalizeUsername, cleanPerms, redact, publicUser };
