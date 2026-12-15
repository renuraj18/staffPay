// Checks GitHub Releases for a newer version and, in the installed Windows app, downloads and runs the
// new installer. Check failures are silent: the app works offline.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { unzipSync } = require('fflate');

const CACHE_MS = 30 * 60 * 1000;
const SETUP_ASSET = 'StaffPay-Setup.exe';
const PORTABLE_ASSET = 'StaffPay-Portable.zip'; // the update source: its StaffPay.exe replaces the running one
let cache = { at: 0, value: null };

// "github:owner/repo", "https://github.com/owner/repo(.git)" or {url} -> "owner/repo"
function repoSlug(repository) {
  const url = typeof repository === 'string' ? repository : repository?.url || '';
  const m = url.match(/github(?:\.com[/:]|:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i);
  return m ? m[1] : null;
}

function newer(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map(Number);
  const pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

async function latestRelease(slug, force = false) {
  if (!slug || typeof fetch !== 'function') return null;
  if (!force && Date.now() - cache.at < CACHE_MS) return cache.value;
  try {
    const res = await fetch(`https://api.github.com/repos/${slug}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'StaffPay' },
      signal: AbortSignal.timeout(8000),
    });
    const value = res.ok ? await res.json() : null;
    cache = { at: Date.now(), value };
    return value;
  } catch {
    cache = { at: Date.now(), value: null };
    return null;
  }
}

async function versionInfo(pkg, { force = false } = {}) {
  const slug = repoSlug(pkg.repository);
  const info = {
    version: pkg.version,
    repo: slug,
    releases_url: slug ? `https://github.com/${slug}/releases/latest` : null,
    download_url: slug ? `https://github.com/${slug}/releases/latest/download/${SETUP_ASSET}` : null,
    latest: null,
    update_available: false,
    checked_at: null,
  };
  const rel = await latestRelease(slug, force);
  if (cache.at) info.checked_at = new Date(cache.at).toISOString();
  if (rel?.tag_name) {
    info.latest = rel.tag_name.replace(/^v/, '');
    info.update_available = newer(info.latest, pkg.version);
    const asset = (rel.assets || []).find(a => a.name === SETUP_ASSET);
    if (asset) info.setup = { url: asset.browser_download_url, size: asset.size };
    const portable = (rel.assets || []).find(a => a.name === PORTABLE_ASSET);
    if (portable) info.portable = { url: portable.browser_download_url, size: portable.size };
  }
  return info;
}

// Installed by StaffPay-Setup.exe (Inno Setup puts unins000.exe next to the exe) — only then can we update
// ourselves; the portable zip and source runs just link to the download.
function canSelfUpdate() {
  return Boolean(process.pkg) && process.platform === 'win32'
    && fs.existsSync(path.join(path.dirname(process.execPath), 'unins000.exe'));
}

// Downloads a file to `file` (through `${file}.part`); onProgress(fraction).
async function downloadFile(asset, file, onProgress = () => {}) {
  const res = await fetch(asset.url, { headers: { 'User-Agent': 'StaffPay' }, signal: AbortSignal.timeout(15 * 60 * 1000) });
  if (!res.ok || !res.body) throw new Error(`Download failed (${res.status})`);
  const tmp = `${file}.part`;
  const out = fs.createWriteStream(tmp);
  let got = 0;
  try {
    for await (const chunk of res.body) {
      got += chunk.length;
      if (!out.write(chunk)) await new Promise(r => out.once('drain', r));
      if (asset.size) onProgress(Math.min(1, got / asset.size));
    }
  } finally {
    await new Promise(r => out.end(r));
  }
  if (asset.size && got !== asset.size) { fs.rmSync(tmp, { force: true }); throw new Error('Download was incomplete — try again'); }
  fs.renameSync(tmp, file);
  return file;
}

// Downloads the portable zip to %TEMP% and takes StaffPay.exe out of it. Returns the new exe's path.
// The installer is not used: the running program is replaced in place (see runUpdater).
async function downloadUpdate(asset, version, onProgress = () => {}) {
  const zip = path.join(os.tmpdir(), `StaffPay-Portable-${version}.zip`);
  if (!(fs.existsSync(zip) && fs.statSync(zip).size === asset.size)) await downloadFile(asset, zip, onProgress);
  const files = unzipSync(new Uint8Array(fs.readFileSync(zip)), { filter: f => f.name === 'StaffPay.exe' });
  const exe = files['StaffPay.exe'];
  if (!exe || exe.length < 1024 * 1024 || exe[0] !== 0x4d || exe[1] !== 0x5a) { // "MZ": a Windows program
    fs.rmSync(zip, { force: true });
    throw new Error('The downloaded update is damaged — try again');
  }
  const file = path.join(os.tmpdir(), `StaffPay-${version}.exe`);
  fs.writeFileSync(file, exe);
  return file;
}

// Replaces the running exe with `newExe` once this process has exited, then starts it again without opening
// another browser tab (the open page reloads itself). The old exe is kept as .old until the swap worked; if the
// swap fails the old program is started again. The caller exits right after.
function updaterScript(current, newExe, log = path.join(os.tmpdir(), 'StaffPay-update.log')) {
  const old = `${current}.old`;
  return [
    '@echo off',
    `echo %date% %time% replacing "${current}" >> "${log}"`,
    'ping 127.0.0.1 -n 4 >nul',
    'set /a TRIES=0',
    ':swap',
    `move /Y "${current}" "${old}" >nul 2>&1`,
    'if errorlevel 1 (',
    '  set /a TRIES+=1',
    '  if %TRIES% lss 30 (ping 127.0.0.1 -n 2 >nul & goto swap)',
    `  echo %date% %time% could not replace the program, starting it again >> "${log}"`,
    `  start "" "${current}" --no-open`,
    '  goto end',
    ')',
    `move /Y "${newExe}" "${current}" >nul 2>&1`,
    'if errorlevel 1 (',
    `  move /Y "${old}" "${current}" >nul 2>&1`,
    `  echo %date% %time% new program could not be put in place >> "${log}"`,
    `  start "" "${current}" --no-open`,
    '  goto end',
    ')',
    `del /Q "${old}" >nul 2>&1`,
    `echo %date% %time% updated >> "${log}"`,
    `start "" "${current}" --no-open`,
    ':end',
    '',
  ].join('\r\n');
}

function runUpdater(newExe) {
  const script = path.join(os.tmpdir(), 'StaffPay-update.cmd');
  fs.writeFileSync(script, updaterScript(process.execPath, newExe));
  spawn('cmd.exe', ['/c', script], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

module.exports = { versionInfo, repoSlug, newer, canSelfUpdate, downloadUpdate, runUpdater, updaterScript };
