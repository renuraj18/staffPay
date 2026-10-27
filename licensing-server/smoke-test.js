#!/usr/bin/env node
// Checks a DEPLOYED license service from the outside (used by the deploy workflow, also handy by hand):
//   node licensing-server/smoke-test.js https://staffpay-license.<you>.workers.dev
// It proves: the service answers, admin routes refuse strangers, bad requests are rejected, and — most important — a
// reply is signed with the key that matches the public key built into the app (lib/license-keys.js), so the secrets
// you uploaded are the right ones.
const cloud = require('../lib/cloud');
const keys = require('../lib/license-keys');

const base = String(process.argv[2] || '').replace(/\/$/, '');
const fail = msg => { console.error(`✗ ${msg}`); process.exit(1); };
const ok = msg => console.log(`✓ ${msg}`);
if (!/^https?:\/\//.test(base)) fail('Usage: node licensing-server/smoke-test.js <worker address>');
if (!keys.cloud) fail('lib/license-keys.js has no "cloud" public key — run: node tools/make-license.js --init-cloud');

(async () => {
  const get = async (path, init) => { const r = await fetch(base + path, init); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const home = await get('/');
  if (home.status !== 200 || !home.body.ok) fail(`GET / did not answer like the license service (status ${home.status})`);
  ok('service is up');
  const admin = await get('/admin/licenses');
  if (admin.status !== 401) fail(`GET /admin/licenses without a token answered ${admin.status}, expected 401`);
  ok('admin routes refuse requests without the token');
  const bad = await get('/check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  if (bad.status === 503) fail(`${bad.body.error}. Upload the secrets (see docs/DEPLOY-CLOUDFLARE.md, step 6).`);
  if (bad.status !== 400) fail(`POST /check with an empty body answered ${bad.status}, expected 400`);
  ok('malformed check-ins are rejected');
  const r = await cloud.checkIn({ url: base, license: { id: 'SMOKE-TEST' }, key: 'none', machine: 'AAAA-BBBB-CCCC-DDDD-EEEE', version: 'smoke', employees: 0, companies: 0 });
  if (!r.ok) fail(`A check-in did not return a reply the app trusts: ${r.message}\n  → the CLOUD_PRIVATE_KEY secret does not match the "cloud" public key in lib/license-keys.js`);
  if (r.reply.status !== 'unknown') fail(`An unregistered license should answer "unknown", got "${r.reply.status}"`);
  ok('replies are signed with the key the app trusts');
  console.log('\nThe license service is healthy.');
})().catch(e => fail(e.message));
