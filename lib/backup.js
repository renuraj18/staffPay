// Backups: one ZIP with the folder config and all data. Current backups hold the database (data/staffpay.db);
// backups made before the database existed hold JSON files (settings.json, months/…) and can still be restored.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { zipSync, unzipSync } = require('fflate');
const { createStore, checkDbFile, DB_NAME } = require('./store');

// Old JSON files (before the database; current_upload.json before month history).
const LEGACY_ROOT = ['settings.json', 'meta.json', 'current_upload.json'];
const PREFIX = 'StaffPay backup ';
const MONTH_FILE = /^\d{4}-(0[1-9]|1[0-2])\.json$/;

const pad = n => String(n).padStart(2, '0');
const stamp = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

// The data files as {relative path: absolute path}: staffpay.db, plus any JSON files not yet imported.
function dataFiles(dataDir) {
  const files = {};
  for (const f of [DB_NAME, ...LEGACY_ROOT]) if (fs.existsSync(path.join(dataDir, f))) files[f] = path.join(dataDir, f);
  let months = [];
  try { months = fs.readdirSync(path.join(dataDir, 'months')).filter(n => MONTH_FILE.test(n)); } catch { /* none yet */ }
  for (const n of months) files[`months/${n}`] = path.join(dataDir, 'months', n);
  return files;
}

// Zip layout: config.json, data/<data files>, backup.json (missing files are skipped).
// The database is a single file written in whole transactions, so copying it between requests is consistent.
function createBackup({ configFile, dataDir, backupDir, reason = '', now = new Date() }) {
  const files = {};
  if (fs.existsSync(configFile)) files['config.json'] = fs.readFileSync(configFile);
  for (const [rel, abs] of Object.entries(dataFiles(dataDir))) files[`data/${rel}`] = fs.readFileSync(abs);
  if (!Object.keys(files).some(f => f.startsWith('data/'))) throw Object.assign(new Error('Nothing to back up yet'), { status: 400 });
  files['backup.json'] = Buffer.from(JSON.stringify({ created_at: now.toISOString(), reason, data_dir: dataDir, format: files[`data/${DB_NAME}`] ? 'sqlite' : 'json' }, null, 2));
  fs.mkdirSync(backupDir, { recursive: true });
  const file = path.join(backupDir, `${PREFIX}${stamp(now)}${reason ? ` (${reason})` : ''}.zip`);
  fs.writeFileSync(file, zipSync(files));
  return file;
}

const isDaily = n => n.startsWith(PREFIX) && n.endsWith(' (daily).zip');

// Deletes the oldest automatic daily backups beyond the newest `keep`; manual backups and the ones made before
// updates are never touched. -> names deleted.
function pruneDailyBackups(backupDir, keep) {
  let names = [];
  try { names = fs.readdirSync(backupDir).filter(isDaily).sort(); } catch { return []; } // the stamp sorts oldest first
  const pruned = names.slice(0, Math.max(0, names.length - Math.max(1, keep)));
  for (const n of pruned) fs.rmSync(path.join(backupDir, n), { force: true });
  return pruned;
}

// One automatic backup per day (named "… (daily).zip"), then pruning to the newest `keep`.
// -> {file: path | null (already made today), pruned: [names]}
function runDailyBackup({ configFile, dataDir, backupDir, now = new Date(), keep = 14 }) {
  let names = [];
  try { names = fs.readdirSync(backupDir).filter(isDaily); } catch { /* folder not made yet */ }
  const today = stamp(now).slice(0, 10);
  if (names.some(n => n.startsWith(`${PREFIX}${today}`))) return { file: null, pruned: pruneDailyBackups(backupDir, keep) };
  const file = createBackup({ configFile, dataDir, backupDir, reason: 'daily', now });
  return { file, pruned: pruneDailyBackups(backupDir, keep) };
}

// Newest first: [{name, size, created_at}].
function listBackups(backupDir, limit = 8) {
  let names;
  try { names = fs.readdirSync(backupDir); } catch { return []; }
  return names
    .filter(n => n.startsWith(PREFIX) && n.endsWith('.zip'))
    .map(name => { const st = fs.statSync(path.join(backupDir, name)); return { name, size: st.size, created_at: st.mtime.toISOString() }; })
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, limit);
}

// Replaces the data folder's database with the backup's (config.json — the folder choices — is left alone).
// `release()` must close the app's open connection first. The new database is built and checked on the side
// and only then swapped in, so a damaged backup changes nothing. Returns the restored relative paths.
function restoreBackup(zipFile, dataDir, { release = () => {} } = {}) {
  const zip = unzipSync(fs.readFileSync(zipFile));
  const dbBytes = zip[`data/${DB_NAME}`];
  const jsonEntries = Object.entries(zip).filter(([n]) => n.startsWith('data/'))
    .map(([n, buf]) => [n.slice(5), buf])
    .filter(([rel]) => LEGACY_ROOT.includes(rel) || (rel.startsWith('months/') && MONTH_FILE.test(rel.slice(7))));
  if (!dbBytes && !jsonEntries.some(([rel]) => rel === 'settings.json')) throw Object.assign(new Error('This backup has no StaffPay data'), { status: 400 });

  fs.mkdirSync(dataDir, { recursive: true });
  const staged = path.join(dataDir, `${DB_NAME}.restoring`);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'staffpay-restore-'));
  const hasJson = jsonEntries.some(([rel]) => rel === 'settings.json');
  try {
    // A backup can hold both the database and the old JSON files (made while upgrading). Use the database,
    // unless it is empty and the JSON files have the data.
    let useDb = Boolean(dbBytes);
    if (useDb) {
      fs.writeFileSync(staged, dbBytes);
      if (hasJson) {
        try { const c = checkDbFile(staged); if (!c.staff && !c.months) useDb = false; } catch { useDb = false; }
      }
    }
    if (!useDb) {
      // JSON files: import them into a fresh database first.
      for (const [rel, buf] of jsonEntries) {
        try { JSON.parse(Buffer.from(buf).toString('utf8')); } catch {
          throw Object.assign(new Error(`The backup's ${rel} is damaged — nothing was restored`), { status: 400 });
        }
        fs.mkdirSync(path.dirname(path.join(scratch, rel)), { recursive: true });
        fs.writeFileSync(path.join(scratch, rel), buf);
      }
      const temp = createStore(() => scratch);
      try { temp.migrateFromJson(); } finally { temp.close(); }
      fs.copyFileSync(path.join(scratch, DB_NAME), staged);
    }
    checkDbFile(staged);
    release();
    const live = path.join(dataDir, DB_NAME);
    fs.rmSync(`${live}-journal`, { force: true }); // a leftover journal belongs to the database being replaced
    fs.renameSync(staged, live);
  } finally {
    fs.rmSync(staged, { force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  return [DB_NAME];
}

module.exports = { createBackup, runDailyBackup, pruneDailyBackups, listBackups, restoreBackup, dataFiles };
