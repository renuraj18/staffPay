// Data health: is the database intact and does what's in it hang together?
// SQLite's own integrity check finds a damaged file; the other checks find things it can't, like a staff member
// pointing at a deleted company, or a saved month that no longer reads. Nothing here changes data
// (apart from noting when the check ran, which also proves the file can still be written).
const DAY = 24 * 60 * 60 * 1000;
const list = (items, max = 3) => `${items.slice(0, max).join(', ')}${items.length > max ? ` and ${items.length - max} more` : ''}`;

function ago(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${Math.max(1, m)} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'} ago`;
  return `${Math.round(h / 24)} days ago`;
}

// -> {level: 'ok'|'warn'|'error', ok, checked_at, checks: [{id, label, status, detail}], counts}
// trust: {auditAnchor, staffBaseline} (copies kept outside the database); extra: functions returning more checks
// (the license ones). A check marked `alert` is about trust, not damage: it shows a warning and a banner, but
// does not stop anything.
function checkHealth({ store, listBackups = () => [], now = new Date(), trust = {}, extra = [] }) {
  const checks = [];
  const add = (id, label, status, detail = '') => checks.push({ id, label, status, detail });
  const attempt = (id, label, fn) => { try { fn(); } catch (e) { add(id, label, 'error', e.message); } };

  attempt('integrity', 'Database file is intact', () => {
    const rows = store.integrityCheck();
    if (rows.length === 1 && rows[0] === 'ok') add('integrity', 'Database file is intact', 'ok');
    else add('integrity', 'Database file is intact', 'error', `SQLite reports: ${list(rows, 3)}`);
  });

  attempt('writable', 'Data can be saved', () => {
    store.setMeta('last_health_check', now.toISOString());
    add('writable', 'Data can be saved', 'ok');
  });

  let settings = {};
  attempt('settings', 'Staff, companies and rules can be read', () => {
    settings = store.readSettings();
    add('settings', 'Staff, companies and rules can be read', 'ok', `${Object.keys(settings.staff || {}).length} staff, ${Object.keys(settings.companies || {}).length} companies`);
  });

  let months = [];
  attempt('months', 'Saved months can be read', () => {
    months = store.listMonths();
    const unreadable = [];
    for (const m of months) {
      try {
        const rec = store.loadMonth(m);
        if (!Array.isArray(rec?.parsed?.employees)) throw new Error('no employees');
        if (rec.locked && !rec.locked.report) throw new Error('locked without a report');
      } catch { unreadable.push(m); }
    }
    if (unreadable.length) add('months', 'Saved months can be read', 'error', `Cannot read: ${list(unreadable)}`);
    else add('months', 'Saved months can be read', 'ok', months.length ? `${months.length} month${months.length === 1 ? '' : 's'}` : 'No month uploaded yet');
  });

  // Links between records (warnings: the app copes, but the data should be tidied).
  attempt('links', 'Records link up correctly', () => {
    const staff = settings.staff || {};
    const shiftIds = new Set((settings.shifts || []).map(s => String(s.id)));
    const companies = settings.companies || {};
    const noShift = Object.entries(staff).filter(([, s]) => s.shift_id && !shiftIds.has(String(s.shift_id))).map(([id, s]) => s.name || id);
    const noCompany = Object.entries(staff).filter(([, s]) => s.company_id && !companies[s.company_id]).map(([id, s]) => s.name || id);
    const orphanAdvances = Object.values(settings.advances || {}).filter(a => !staff[a.emp_id]).map(a => `₹${a.amount} for ${a.emp_id}`);
    const problems = [];
    if (noShift.length) problems.push(`staff with a missing shift: ${list(noShift)}`);
    if (noCompany.length) problems.push(`staff with a missing company: ${list(noCompany)}`);
    if (orphanAdvances.length) problems.push(`advances for people who are not in the staff list: ${list(orphanAdvances)}`);
    if (problems.length) add('links', 'Records link up correctly', 'warn', problems.join('; '));
    else add('links', 'Records link up correctly', 'ok');
  });

  attempt('audit', 'Activity log has not been altered', () => {
    const r = store.verifyAuditChain(trust.auditAnchor || null);
    if (r.ok) add('audit', 'Activity log has not been altered', 'ok', `${r.checked} entr${r.checked === 1 ? 'y' : 'ies'} checked`);
    else checks.push({ id: 'audit', label: 'Activity log has not been altered', status: 'warn', alert: true, detail: r.issues.join('; ') });
  });

  attempt('staff_trail', 'Every staff record has a trail', () => {
    if (!Array.isArray(trust.staffBaseline)) return add('staff_trail', 'Every staff record has a trail', 'ok', 'Not set up yet');
    const odd = store.unexplainedStaff(trust.staffBaseline);
    if (!odd.length) return add('staff_trail', 'Every staff record has a trail', 'ok');
    checks.push({ id: 'staff_trail', label: 'Every staff record has a trail', status: 'warn', alert: true,
      detail: `${odd.length} staff record${odd.length === 1 ? ' was' : 's were'} not added through StaffPay: ${list(odd.map(o => `${o.name} (${o.id})`))}` });
  });

  for (const fn of extra) { try { checks.push(...fn()); } catch (e) { add('extra', 'A trust check could not run', 'warn', e.message); } }

  attempt('backups', 'A recent backup exists', () => {
    const hasData = Object.keys(settings.staff || {}).length > 0 || months.length > 0;
    const latest = listBackups(1)[0];
    if (!hasData) return add('backups', 'A recent backup exists', 'ok', 'Nothing to back up yet');
    if (!latest) return add('backups', 'A recent backup exists', 'warn', 'No backup has been made yet');
    const age = now.getTime() - new Date(latest.created_at).getTime();
    add('backups', 'A recent backup exists', age > 3 * DAY ? 'warn' : 'ok', `Last backup ${ago(age)}${age > 3 * DAY ? ' — make a new one' : ''}`);
  });

  const level = checks.some(c => c.status === 'error') ? 'error' : checks.some(c => c.status === 'warn') ? 'warn' : 'ok';
  return {
    level, ok: level !== 'error', checked_at: now.toISOString(), checks,
    alerts: checks.filter(c => c.alert && c.status !== 'ok').map(c => c.detail),
    counts: { staff: Object.keys(settings.staff || {}).length, months: months.length },
  };
}

module.exports = { checkHealth };
