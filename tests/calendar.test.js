const test = require('node:test');
const assert = require('node:assert');
const { DEFAULT_RULES, DEFAULT_SHIFT, SETTINGS_VERSION, normalizeSettings, classifyDay, calculatePayroll, weeklyOff, cleanHolidays } = require('../lib/payroll');
const { createStore } = require('../lib/store');
const fs = require('fs');
const os = require('os');
const path = require('path');

const day = (date, ci = '', co = '', status = 'Present(P)') => ({ date, status, clock_in: ci, clock_out: co });
const SHIFT = { ...DEFAULT_SHIFT, login_time: '09:30', logout_time: '19:30' };

// September 2026: Tue 1st … Sat 5, Sun 6, Sat 12, Sun 13, Sat 19, Sun 20, Sat 26, Sun 27. Oct 2026: Sat 3, 10, 17, 24, 31.
test('Saturdays are counted by their place in the month; Sunday has its own switch', () => {
  const r = { ...DEFAULT_RULES, saturday_off_weeks: [2, 4], sunday_off: 1 };
  assert.strictEqual(weeklyOff('2026-09-05', r), null);        // 1st Saturday works
  assert.strictEqual(weeklyOff('2026-09-12', r), 'Saturday');  // 2nd
  assert.strictEqual(weeklyOff('2026-09-19', r), null);        // 3rd
  assert.strictEqual(weeklyOff('2026-09-26', r), 'Saturday');  // 4th
  assert.strictEqual(weeklyOff('2026-10-31', r), null);        // 5th
  assert.strictEqual(weeklyOff('2026-09-06', r), 'Sunday');
  assert.strictEqual(weeklyOff('2026-09-07', r), null);        // a Monday
  assert.strictEqual(weeklyOff('2026-09-06', { ...r, sunday_off: 0 }), null);
  assert.strictEqual(weeklyOff('2026-10-31', { ...r, saturday_off_weeks: [5] }), 'Saturday');
  assert.strictEqual(weeklyOff('2026-09-12', DEFAULT_RULES), null, 'by default every day works');
});

test('a weekly off the device calls Present/Absent is still a paid off; the device\'s Week Off on a working day is judged by punches', () => {
  const sat2 = { ...DEFAULT_RULES, saturday_off_weeks: [2] };
  // Not worked: paid off even though the device says Absent, with no fines.
  const off = classifyDay(day('2026-09-12', '', '', 'Absent(A)'), sat2, SHIFT);
  assert.strictEqual(off.off, 1);
  assert.strictEqual(off.absent, 0);
  assert.strictEqual(off.category, 'Weekly Off');
  assert.strictEqual(off.offday_work, 0);
  // 1st Saturday is a working day: the device's Week Off mark is ignored — no punches = absent, punches = present.
  assert.strictEqual(classifyDay(day('2026-09-05', '', '', 'Week Off(WO)'), sat2, SHIFT).absent, 1);
  const worked = classifyDay(day('2026-09-05', '09:20', '19:35', 'Week Off(WO)'), sat2, SHIFT);
  assert.strictEqual(worked.category, 'Present');
  assert.strictEqual(worked.absent + worked.off, 0);
});

test('the device\'s own Week Off and Holiday marks count only when the rules say to follow them', () => {
  const hol = day('2026-09-02', '', '', 'Holiday(H)');
  assert.strictEqual(classifyDay(hol, DEFAULT_RULES, SHIFT).absent, 1);
  assert.strictEqual(classifyDay(hol, { ...DEFAULT_RULES, device_holidays: 1 }, SHIFT).holiday, 1);
  // A day the calendar says is a holiday is a holiday either way.
  assert.strictEqual(classifyDay(hol, DEFAULT_RULES, SHIFT, { name: 'X', type: 'public' }).holiday, 1);
  const wo = day('2026-09-09', '', '', 'Week Off(WO)'); // a Wednesday the device gave this person off
  assert.strictEqual(classifyDay(wo, DEFAULT_RULES, SHIFT).absent, 1);
  const follow = classifyDay(wo, { ...DEFAULT_RULES, device_weekoffs: 1 }, SHIFT);
  assert.strictEqual(follow.off, 1);
  assert.strictEqual(follow.offday_work, 0, 'device marks never earn the calendar\'s extra pay');
  assert.strictEqual(classifyDay(day('2026-09-09', '09:50', '', 'Weekoff Present(WOP)'), { ...DEFAULT_RULES, device_weekoffs: 1 }, SHIFT).category, 'Weekly Off (worked)');
  assert.strictEqual(classifyDay(wo, { ...DEFAULT_RULES, device_holidays: 1 }, SHIFT).absent, 1, 'the two switches are separate');
});

test('old weekends_working settings turn into the same behaviour', () => {
  const on = normalizeSettings({ version: 5, rules: { weekends_working: 1 } });
  assert.deepStrictEqual(on.rules.saturday_off_weeks, []);
  assert.deepStrictEqual([on.rules.sunday_off, on.rules.device_weekoffs, on.rules.device_holidays], [0, 0, 0]);
  // 0 meant "the device's Week Off / Holiday marks are paid offs": that is now following the device.
  const off = normalizeSettings({ version: 5, rules: { weekends_working: 0 }, companies: { c1: { name: 'A', rules: { weekends_working: 0 } }, c2: { name: 'B', rules: { weekends_working: 1 } } } });
  assert.deepStrictEqual(off.rules.saturday_off_weeks, []);
  assert.deepStrictEqual([off.rules.sunday_off, off.rules.device_weekoffs, off.rules.device_holidays], [0, 1, 1]);
  assert.deepStrictEqual([off.companies.c1.rules.device_weekoffs, off.companies.c1.rules.device_holidays], [1, 1]);
  assert.deepStrictEqual([off.companies.c2.rules.device_weekoffs, off.companies.c2.rules.device_holidays], [0, 0], 'a company on 1 under a default of 0 stays all-working');
  assert.strictEqual(off.rules.weekends_working, undefined);
  assert.strictEqual(off.version, SETTINGS_VERSION);
  // Settings that already use the calendar are left as they are.
  const cal = normalizeSettings({ version: 6, rules: { weekends_working: 0, saturday_off_weeks: [2], sunday_off: 0 } });
  assert.deepStrictEqual(cal.rules.saturday_off_weeks, [2]);
  assert.strictEqual(cal.rules.device_weekoffs, 0);
  // The default list isn't shared between settings objects.
  const a = normalizeSettings({}), b = normalizeSettings({});
  a.rules.saturday_off_weeks.push(1);
  assert.deepStrictEqual(b.rules.saturday_off_weeks, []);
  assert.deepStrictEqual(DEFAULT_RULES.saturday_off_weeks, []);
});

test('working a weekly off or holiday is counted without fines or overtime; one punch is not a worked day', () => {
  const rules = { ...DEFAULT_RULES, sunday_off: 1 };
  const w = classifyDay(day('2026-09-06', '10:30', '21:00', 'Weekoff Present(WOP)'), rules, SHIFT); // late and long, but it's a day off
  assert.strictEqual(w.category, 'Weekly Off (worked)');
  assert.strictEqual(w.offday_work, 1);
  assert.strictEqual(w.late + w.early + w.missing + w.ot_minutes, 0);
  assert.strictEqual(w.worked_minutes, 630);
  const half = classifyDay(day('2026-09-06', '10:30', '', 'Present(P)'), rules, SHIFT);
  assert.strictEqual(half.offday_work, 0);
  assert.strictEqual(half.off, 1);
  const hol = classifyDay(day('2026-09-02', '09:30', '19:30'), rules, SHIFT, { name: 'Strike day', type: 'local' });
  assert.strictEqual(hol.category, 'Holiday (worked)');
  assert.strictEqual(hol.holiday, 1);
  assert.strictEqual(hol.holiday_name, 'Strike day');
  assert.strictEqual(classifyDay(day('2026-09-02', '', '', 'Absent(A)'), rules, SHIFT, { name: 'Diwali', type: 'public' }).category, 'Holiday');
});

test('holidays are cleaned: valid dates only, public by default, company list kept only when set', () => {
  const h = cleanHolidays({
    '2026-10-02': { name: '  Gandhi Jayanti ', type: 'public' },
    '2026-11-10': { type: 'local', companies: ['c1'] },
    '2026-12-25': { name: 'Christmas', type: 'weird', companies: [] },
    'nonsense': { name: 'x' }, '2026-13-01': { name: 'bad month' }, '2026-10-05': null,
  });
  assert.deepStrictEqual(h, {
    '2026-10-02': { name: 'Gandhi Jayanti', type: 'public' },
    '2026-11-10': { name: 'Holiday', type: 'local', companies: ['c1'] },
    '2026-12-25': { name: 'Christmas', type: 'public' },
  });
  assert.deepStrictEqual(cleanHolidays(null), {});
  assert.deepStrictEqual(normalizeSettings({}).holidays, {});
});

const sheetFor = (emps, from = '2026-10-01', to = '2026-10-31') => ({
  company: 'X', period: { from, to }, warnings: [],
  employees: emps.map(([id, name, punches]) => ({
    id, name, sheet: name,
    days: Array.from({ length: 31 }, (_, i) => {
      const date = `2026-10-${String(i + 1).padStart(2, '0')}`;
      const p = punches[date];
      return p ? day(date, p[0], p[1], p[2] || 'Present(P)') : day(date, '', '', 'Absent(A)');
    }),
  })),
});

test('payroll: local holidays apply only to their companies; off days are paid; working them pays extra', () => {
  // Every working day is punched; Oct 2 (Fri, holiday) is not; Oct 3 (1st Sat, off) is worked by Raju only on Oct 10 (2nd Sat).
  const full = {};
  for (let i = 1; i <= 31; i++) {
    const date = `2026-10-${String(i).padStart(2, '0')}`;
    const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (dow !== 0 && dow !== 6 && date !== '2026-10-02') full[date] = ['09:30', '19:30'];
  }
  const raju = { ...full, '2026-10-10': ['09:30', '19:30'], '2026-10-02': ['09:30', '19:30'] }; // works the holiday and a Saturday off
  const settings = normalizeSettings({
    version: 6, rules: { monthly_salary: 30500, salary_divisor: 30.5, saturday_off_weeks: [2, 4], sunday_off: 1, offday_work_rate: 1 },
    companies: { a: { name: 'A' }, b: { name: 'B' } },
    staff: { 1: { name: 'ASHA', salary: 30500, company_id: 'a' }, 2: { name: 'RAJU', salary: 30500, company_id: 'a' }, 3: { name: 'MEERA', salary: 30500, company_id: 'b' } },
    holidays: { '2026-10-02': { name: 'Gandhi Jayanti', type: 'public' }, '2026-10-20': { name: 'Local fair', type: 'local', companies: ['a'] } },
  });
  const sheet = sheetFor([['1', 'ASHA', { ...full, '2026-10-20': undefined }], ['2', 'RAJU', raju], ['3', 'MEERA', full]]);
  // Everyone is "absent" on days with no punches except where the calendar says off.
  const r = calculatePayroll(sheet, settings);
  const e = id => r.employees.find(x => x.id === id);
  const d = (id, date) => e(id).days.find(x => x.date === date);
  assert.strictEqual(d('1', '2026-10-02').category, 'Holiday');
  assert.strictEqual(d('1', '2026-10-20').category, 'Holiday', 'local fair: company A');
  assert.strictEqual(d('3', '2026-10-20').category, 'Present', 'company B has no local fair, so it is a normal working day');
  assert.strictEqual(d('3', '2026-10-02').category, 'Holiday', 'the public holiday is for everyone');
  assert.strictEqual(d('1', '2026-10-10').category, 'Weekly Off');   // 2nd Saturday
  assert.strictEqual(d('1', '2026-10-03').category, 'Absent');       // 1st Saturday is a working day and nobody came
  assert.strictEqual(d('1', '2026-10-04').category, 'Weekly Off');   // Sunday
  // The working Saturdays nobody came to (1st, 3rd, 5th: Oct 3, 17, 31) are the only absences.
  assert.strictEqual(e('1').absences, 3);
  assert.strictEqual(e('3').absences, 3);
  assert.strictEqual(e('1').net_salary, 30500 - 3 * 1000);
  assert.strictEqual(e('1').holidays, 2, 'public + local fair');
  assert.strictEqual(e('3').holidays, 1);
  // RAJU worked the public holiday, the local fair and the 2nd Saturday: 3 extra days at the daily rate (1000).
  assert.strictEqual(e('2').offday_work_days, 3);
  assert.strictEqual(e('2').offday_work_pay, 3000);
  assert.strictEqual(e('2').net_salary, 30500 - 3 * 1000 + 3000);
  assert.strictEqual(r.totals.offday_work_pay, 3000);
});

test('holidays are saved with the settings and every change is logged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-cal-'));
  try {
    const store = createStore(() => dir);
    const s = normalizeSettings({});
    s.holidays['2026-10-02'] = { name: 'Gandhi Jayanti', type: 'public' };
    s.holidays['2026-10-20'] = { name: 'Local fair', type: 'local', companies: ['c1'] };
    store.writeSettings(s);
    assert.deepStrictEqual(store.readSettings().holidays, s.holidays);
    const t = store.readSettings();
    t.holidays['2026-10-20'].name = 'Fair day';
    delete t.holidays['2026-10-02'];
    store.writeSettings(t);
    assert.deepStrictEqual(Object.keys(store.readSettings().holidays), ['2026-10-20']);
    const log = store.listAudit().map(e => e.summary);
    assert.ok(log.some(m => /Added holiday Gandhi Jayanti \(2026-10-02\)/.test(m)));
    assert.ok(log.some(m => /Removed holiday Gandhi Jayanti/.test(m)));
    assert.ok(log.some(m => /Changed holiday Fair day \(2026-10-20\): name/.test(m)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
