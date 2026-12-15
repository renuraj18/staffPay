// In-place update: the new StaffPay.exe comes out of the portable zip and replaces the running exe.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { zipSync } = require('fflate');
const { downloadUpdate, updaterScript } = require('../lib/update');

const exeBytes = (tag) => {
  const b = new Uint8Array(1024 * 1024 + 16);
  b[0] = 0x4d; b[1] = 0x5a; // "MZ"
  b.set(Buffer.from(tag), 2);
  return b;
};

test('the update takes StaffPay.exe out of the portable zip', async () => {
  const version = `9.9.${process.pid}`;
  const zipPath = path.join(os.tmpdir(), `StaffPay-Portable-${version}.zip`);
  const exeOut = path.join(os.tmpdir(), `StaffPay-${version}.exe`);
  const zip = zipSync({ 'StaffPay.exe': exeBytes('NEWEXE'), 'Create Desktop Shortcut.cmd': Buffer.from('rem') });
  fs.writeFileSync(zipPath, zip);
  try {
    const file = await downloadUpdate({ url: 'https://example.invalid/x', size: zip.length }, version);
    assert.equal(file, exeOut);
    const got = fs.readFileSync(file);
    assert.equal(got.length, 1024 * 1024 + 16);
    assert.equal(got.subarray(2, 8).toString(), 'NEWEXE');
  } finally {
    for (const f of [zipPath, exeOut]) fs.rmSync(f, { force: true });
  }
});

test('a zip without a valid StaffPay.exe is refused', async () => {
  const version = `9.8.${process.pid}`;
  const zipPath = path.join(os.tmpdir(), `StaffPay-Portable-${version}.zip`);
  const zip = zipSync({ 'StaffPay.exe': new Uint8Array(100) });
  fs.writeFileSync(zipPath, zip);
  try {
    await assert.rejects(downloadUpdate({ url: 'https://example.invalid/x', size: zip.length }, version), /damaged/);
    assert.equal(fs.existsSync(zipPath), false);
  } finally {
    fs.rmSync(zipPath, { force: true });
  }
});

test('the updater swaps the exe and keeps the old one until the swap worked (Windows)', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'staffpay-swap-'));
  try {
    const current = path.join(dir, 'StaffPay.exe');
    const newExe = path.join(dir, 'new.exe');
    const log = path.join(dir, 'update.log');
    fs.writeFileSync(current, 'OLD');
    fs.writeFileSync(newExe, 'NEW');
    // The real script starts the program at the end; here a plain echo stands in for it.
    const script = path.join(dir, 'update.cmd');
    fs.writeFileSync(script, updaterScript(current, newExe, log).replace(/^start .*$/gm, 'echo started'));
    execFileSync('cmd.exe', ['/c', script], { cwd: dir, windowsHide: true });
    assert.equal(fs.readFileSync(current, 'utf8'), 'NEW');
    assert.equal(fs.existsSync(newExe), false);
    assert.equal(fs.existsSync(`${current}.old`), false);
    assert.match(fs.readFileSync(log, 'utf8'), /updated/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
