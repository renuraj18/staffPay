const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const R = require('../lib/rbac');
const { createStore } = require('../lib/store');
const { createSessions } = require('../lib/auth');

const admin = { role: 'admin', perms: [] };
const payroll = (...perms) => ({ role: 'payroll', perms });
const need = (m, p, body) => R.requiredPerms(m, p, body);
const allowed = (user, m, p, body) => need(m, p, body).every(x => R.can(user, x));

test('admin can do everything; a payroll user gets upload + export, plus only what the admin switched on', () => {
  assert.deepStrictEqual(R.permissionsOf(admin).sort(), [...R.ALL_PERMS].sort());
  assert.deepStrictEqual(R.permissionsOf(payroll()), ['upload', 'export']);
  assert.deepStrictEqual(R.permissionsOf(payroll('payments', 'admin', 'bank')), ['upload', 'export', 'payments']); // can't grant themselves more
  assert.deepStrictEqual(R.permissionsOf(null), []);
  assert.deepStrictEqual(R.cleanPerms(['payments', 'admin', 'payments', 'bank', 'corrections']), ['payments', 'corrections']);
});

test('the payroll user can upload and look, but nothing that changes rules, staff, money or settings', () => {
  const u = payroll();
  for (const [m, p] of [['POST', '/upload'], ['GET', '/state'], ['GET', '/reports'], ['GET', '/export.xlsx'], ['GET', '/slips.zip'], ['GET', '/slips.pdf'],
    ['GET', '/staff/12/slip.pdf'], ['POST', '/slips/save'], ['PUT', '/months/active'], ['GET', '/staff/12/profile'], ['GET', '/license'], ['GET', '/version']]) {
    assert.ok(allowed(u, m, p), `${m} ${p} should be allowed`);
  }
  for (const [m, p] of [['PUT', '/settings'], ['POST', '/undo'], ['DELETE', '/months/2026-09'], ['POST', '/months/2026-09/lock'], ['POST', '/staff/import'],
    ['GET', '/staff.xlsx'], ['GET', '/companies/c1/bank-transfer.xlsx'], ['GET', '/audit'], ['GET', '/audit.csv'], ['GET', '/folders'], ['PUT', '/folders'],
    ['POST', '/backup'], ['POST', '/backup/restore'], ['GET', '/health'], ['POST', '/health/check'], ['PUT', '/license'], ['POST', '/update'], ['PUT', '/app'],
    ['GET', '/users'], ['POST', '/users'], ['PUT', '/users/u1'], ['DELETE', '/users/u1'], ['POST', '/folders/pick'], ['POST', '/license/trial']]) {
    assert.ok(!allowed(u, m, p), `${m} ${p} must be refused`);
  }
});

test('attendance corrections and payments depend on what the admin allowed; both need the right permission', () => {
  const days = { days: { 1: {} } };
  const paid = { paid: { 1: { date: '2026-10-01' } } };
  assert.ok(!allowed(payroll(), 'PUT', '/month/edits', days));
  assert.ok(!allowed(payroll(), 'PUT', '/month/edits', paid));
  assert.ok(allowed(payroll('payments'), 'PUT', '/month/edits', paid));
  assert.ok(!allowed(payroll('payments'), 'PUT', '/month/edits', days));
  assert.ok(allowed(payroll('corrections'), 'PUT', '/month/edits', { adjustments: {} }));
  assert.ok(!allowed(payroll('corrections'), 'PUT', '/month/edits', { ...days, ...paid }), 'a mixed edit needs both');
  assert.ok(allowed(payroll('corrections', 'payments'), 'PUT', '/month/edits', { ...days, ...paid }));
  assert.ok(!allowed(payroll('corrections', 'payments'), 'PUT', '/month/edits', {}), 'an empty edit is not a way in');
});

test('an endpoint nobody listed is admin-only (closed by default)', () => {
  assert.deepStrictEqual(need('POST', '/brand-new-thing'), ['admin']);
  assert.deepStrictEqual(need('DELETE', '/anything'), ['admin']);
  assert.ok(allowed(admin, 'POST', '/brand-new-thing'));
});

test('bank details are removed for anyone without the bank permission; the undo hint is admin-only', () => {
  const body = {
    undo: 'x', month: '2026-09',
    settings: {
      rules: { a: 1 },
      staff: { 1: { name: 'A', salary: 100, bank_account_number: '123', bank_ifsc: 'SBIN0001', bank_account_name: 'A' } },
      companies: { c1: { name: 'Co', bank_name: 'SBI', account_number: '9', ifsc: 'X', account_name: 'Co' } },
    },
  };
  const out = R.redact(body, payroll());
  assert.deepStrictEqual(out.settings.staff[1], { name: 'A', salary: 100 });
  assert.deepStrictEqual(out.settings.companies.c1, { name: 'Co' });
  assert.strictEqual(out.undo, null);
  assert.strictEqual(body.settings.staff[1].bank_account_number, '123', 'the original is not changed');
  assert.deepStrictEqual(R.redact(body, admin), body);
  assert.deepStrictEqual(R.redact({ staff: { name: 'A', bank_ifsc: 'X' } }, payroll()).staff, { name: 'A' }); // staff profile
  assert.strictEqual(R.redact('text', payroll()), 'text');
});

test('usernames and passwords are validated', () => {
  assert.strictEqual(R.checkUsername('  Priya.K '), 'priya.k');
  for (const bad of ['', 'ab', 'has space', 'x'.repeat(31), '-start', 'a@b.com']) assert.throws(() => R.checkUsername(bad), /Username/);
  assert.strictEqual(R.checkPassword('longenough'), 'longenough');
  assert.throws(() => R.checkPassword('short'), /8 characters/);
  assert.throws(() => R.checkPassword('x'.repeat(101)), /too long/);
  assert.ok(!('password_hash' in R.publicUser({ id: '1', username: 'a', name: 'A', role: 'admin', password_hash: 'secret', password_salt: 's' })));
});

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sp-users-'));
const mk = (store, username, role = 'payroll', extra = {}) => store.createUser({ id: `u_${username}`, username, name: username, role, password_salt: 's', password_hash: 'h', ...extra });

test('user store: usernames are unique, the last active admin can never be removed or switched off', () => {
  const dir = tmp();
  try {
    const store = createStore(() => dir);
    assert.strictEqual(store.countUsers(), 0);
    mk(store, 'boss', 'admin');
    mk(store, 'priya', 'payroll', { perms: ['payments'] });
    assert.throws(() => mk(store, 'boss', 'admin'), /already taken/);
    assert.strictEqual(store.getUserByName('BOSS').id, 'u_boss');
    assert.deepStrictEqual(store.getUser('u_priya').perms, ['payments']);
    // The only admin is protected.
    assert.throws(() => store.deleteUser('u_boss'), /at least one active admin/);
    assert.throws(() => store.updateUser('u_boss', { role: 'payroll' }), /at least one active admin/);
    assert.throws(() => store.updateUser('u_boss', { active: false }), /at least one active admin/);
    // With a second admin the first can go.
    mk(store, 'second', 'admin');
    store.updateUser('u_boss', { active: false });
    assert.throws(() => store.deleteUser('u_second'), /at least one active admin/); // boss is switched off, so second is the last active
    store.updateUser('u_boss', { active: true });
    store.deleteUser('u_second');
    assert.deepStrictEqual(store.listUsers().map(u => u.username), ['boss', 'priya']);
    // Payroll users are free to change.
    store.updateUser('u_priya', { active: false, must_change: true });
    assert.strictEqual(store.getUser('u_priya').active, false);
    assert.strictEqual(store.getUser('u_priya').must_change, true);
    assert.throws(() => store.updateUser('u_priya', { username: 'boss' }), /already taken/);
    store.deleteUser('u_priya');
    assert.strictEqual(store.countUsers(), 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the activity log names the signed-in user', () => {
  const dir = tmp();
  try {
    let who = 'priya';
    const store = createStore(() => dir, { actor: () => who });
    store.writeSettings({ version: 5, staff: { 1: { name: 'A' } } });
    store.logAudit({ action: 'x', summary: 'by default actor' });
    who = 'boss';
    store.logAudit({ action: 'y', summary: 'by boss' });
    store.logAudit({ action: 'z', summary: 'explicit', by: 'this computer' });
    assert.deepStrictEqual(store.listAudit().map(e => e.actor).reverse(), ['priya', 'priya', 'boss', 'this computer']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('sessions belong to a user, expire when idle, and failures are counted per name', () => {
  let t = 1000;
  const s = createSessions({ now: () => t });
  const token = s.create('u1');
  assert.strictEqual(s.touch(token).userId, 'u1');
  const other = s.create('u2');
  s.removeUser('u1');
  assert.strictEqual(s.touch(token), null);
  assert.strictEqual(s.touch(other).userId, 'u2');
  t += 31 * 60 * 1000;
  assert.strictEqual(s.touch(other), null, 'idle for 30+ minutes');
  for (let i = 0; i < 5; i++) s.failed('priya');
  assert.ok(s.waitSeconds('priya') > 0);
  assert.strictEqual(s.waitSeconds('someone-else'), 0, 'one name being blocked does not block the others');
  t += 31 * 1000;
  assert.strictEqual(s.waitSeconds('priya'), 0);
});
