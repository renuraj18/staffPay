#!/usr/bin/env node
// Vendor tool (not shipped): manage licenses on your Cloudflare Worker.
//
//   export STAFFPAY_ADMIN_URL=https://staffpay-license.<you>.workers.dev
//   export STAFFPAY_ADMIN_TOKEN=<the ADMIN_TOKEN secret you gave the Worker>
//
//   node tools/license-admin.js sync                     register every key in ~/.staffpay-keys/issued.log
//   node tools/license-admin.js register --key <key>     register one key (also how you push a RENEWED key)
//   node tools/license-admin.js list                     all licenses, their status and last check-in
//   node tools/license-admin.js show <id>                one license: computers seen, recent check-ins
//   node tools/license-admin.js suspend <id> [--message "Payment overdue"]
//   node tools/license-admin.js revoke <id>  [--message "..."]
//   node tools/license-admin.js reinstate <id>
//   node tools/license-admin.js delete <id>
//
// The customer's app learns about suspend / revoke / reinstate / a renewed key the next time it reaches the Worker.
const fs = require('fs');
const os = require('os');
const path = require('path');

const argv = process.argv.slice(2);
const cmd = argv[0];
const opts = {};
const rest = [];
for (let i = 1; i < argv.length; i++) {
  if (argv[i].startsWith('--')) opts[argv[i].slice(2)] = argv[i + 1] === undefined || argv[i + 1].startsWith('--') ? true : argv[++i];
  else rest.push(argv[i]);
}
const fail = msg => { console.error(`Error: ${msg}`); process.exit(1); };
const URL_ = String(opts.url || process.env.STAFFPAY_ADMIN_URL || '').replace(/\/$/, '');
const TOKEN = opts.token || process.env.STAFFPAY_ADMIN_TOKEN || '';

async function call(method, route, body) {
  if (!URL_) fail('Set STAFFPAY_ADMIN_URL to your Worker address (or pass --url)');
  if (!TOKEN) fail('Set STAFFPAY_ADMIN_TOKEN to your admin token (or pass --token)');
  let res;
  try {
    res = await fetch(`${URL_}${route}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  } catch (e) { fail(`Could not reach ${URL_}: ${e.message}`); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) fail(`${res.status} ${data.error || 'request failed'}`);
  return data;
}

const row = l => `${l.id.padEnd(24)} ${String(l.customer).slice(0, 24).padEnd(24)} ${l.status.padEnd(10)} ${`${l.max_employees ?? '∞'} emp / ${l.max_companies ?? '∞'} co`.padEnd(16)} until ${l.expires || '—'}  last check: ${l.last_check_at ? l.last_check_at.slice(0, 16).replace('T', ' ') : 'never'}${l.last_version ? ` (v${l.last_version})` : ''}${l.other_machines ? `  ⚠ ${l.other_machines} other computer${l.other_machines === 1 ? '' : 's'} seen` : ''}`;
const id = () => rest[0] || fail(`Usage: node tools/license-admin.js ${cmd} <license id>`);

(async () => {
  if (cmd === 'sync') {
    const log = path.resolve(opts.log && opts.log !== true ? opts.log : path.join(os.homedir(), '.staffpay-keys', 'issued.log'));
    if (!fs.existsSync(log)) fail(`No issued.log at ${log}`);
    const entries = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    // The newest key for each ID wins (a renewal re-uses the ID).
    const latest = new Map();
    for (const e of entries) if (e.key) latest.set(e.id, e);
    const skipped = entries.length - [...latest.values()].length;
    for (const e of latest.values()) {
      const { license } = await call('POST', '/admin/licenses', { key: e.key });
      console.log(`registered  ${row(license)}`);
    }
    if (skipped) console.log(`(${skipped} older log line${skipped === 1 ? '' : 's'} without a key, or superseded, were skipped)`);
  } else if (cmd === 'register') {
    if (!opts.key || opts.key === true) fail('--key <license key> is required');
    console.log(row((await call('POST', '/admin/licenses', { key: opts.key })).license));
  } else if (cmd === 'list') {
    const { licenses } = await call('GET', '/admin/licenses');
    console.log(licenses.length ? licenses.map(row).join('\n') : 'No licenses registered yet. Run: node tools/license-admin.js sync');
  } else if (cmd === 'show') {
    const d = await call('GET', `/admin/licenses/${encodeURIComponent(id())}`);
    console.log(row(d.license));
    if (d.license.message) console.log(`message shown to the customer: ${d.license.message}`);
    console.log(`licensed computer: ${d.license.machine}`);
    console.log('\ncomputers that checked in:');
    for (const m of d.machines) console.log(`  ${m.machine}  ${m.checkins}×  last ${m.last_at.slice(0, 16).replace('T', ' ')}${m.is_licensed_machine ? '' : '   ⚠ not the licensed computer'}`);
    if (!d.machines.length) console.log('  (none yet)');
    console.log('\nrecent check-ins:');
    for (const r of d.recent) console.log(`  ${r.at.slice(0, 16).replace('T', ' ')}  v${r.version || '?'}  ${r.employees ?? '?'} employees, ${r.companies ?? '?'} companies  ${r.ip}`);
  } else if (['suspend', 'revoke', 'reinstate'].includes(cmd)) {
    const status = { suspend: 'suspended', revoke: 'revoked', reinstate: 'active' }[cmd];
    const message = opts.message && opts.message !== true ? String(opts.message) : '';
    console.log(row((await call('POST', `/admin/licenses/${encodeURIComponent(id())}/status`, { status, message: status === 'active' ? '' : message })).license));
  } else if (cmd === 'delete') {
    await call('DELETE', `/admin/licenses/${encodeURIComponent(id())}`);
    console.log(`deleted ${rest[0]}`);
  } else {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 17).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
    process.exit(cmd ? 1 : 0);
  }
})();
