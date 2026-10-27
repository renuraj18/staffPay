#!/usr/bin/env node
// Vendor tool (not shipped in the app): create the signing key and issue license keys. Works offline.
//
//   node tools/make-license.js --init
//   node tools/make-license.js --customer "Sri Textiles" --machine ABCD-EF01-2345-6789-ABCD --employees 50 --companies 3 --days 365
//   node tools/make-license.js --customer "Sri Textiles" --machine ABCD-EF01-2345-6789-ABCD --trial 7     # trial extension
//
// Options: --features a,b   --id LIC-0042   --keys <folder>   (default folder: ~/.staffpay-keys)
// Cloudflare check (optional): --init-cloud creates the key your Worker signs replies with; license keys are
// registered with the Worker by --publish here, or tools/license-admin.js (sync / register).
// --trial N is a short key (N days) with no employee/company limits, for giving a prospect more trial time.
// The folder holds license-private.pem, which signs license keys, and issued.log (a record of every key made).
// Back it up and never commit it: whoever has license-private.pem can make unlimited licenses.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { issueLicense } = require('./issuer');

const args = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith('--')) continue;
  const k = argv[i].slice(2);
  args[k] = argv[i + 1] === undefined || argv[i + 1].startsWith('--') ? true : argv[++i];
}
const fail = msg => { console.error(`Error: ${msg}`); process.exit(1); };
const dir = args.keys && args.keys !== true ? path.resolve(args.keys) : path.join(os.homedir(), '.staffpay-keys');
const pem = (key, type) => key.export({ type, format: 'pem' });

// lib/license-keys.js holds the PUBLIC keys the app checks with: `license` (license keys) and `cloud` (replies from
// your Cloudflare Worker). Rewritten from the private keys in the keys folder so the two always match.
function writeKeysFile() {
  const publicOf = file => (fs.existsSync(file) ? pem(crypto.createPublicKey(crypto.createPrivateKey(fs.readFileSync(file))), 'spki').trim() : '');
  const out = path.join(__dirname, '..', 'lib', 'license-keys.js');
  fs.writeFileSync(out, `// PUBLIC keys only — they can check licenses and Cloudflare replies but not make them. Made by tools/make-license.js.
module.exports = {
  license: \`${publicOf(path.join(dir, 'license-private.pem'))}\`,
  cloud: \`${publicOf(path.join(dir, 'cloud-private.pem'))}\`,
};
`);
}
const newPair = (file) => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, file), pem(crypto.generateKeyPairSync('ed25519').privateKey, 'pkcs8'), { mode: 0o600 });
};

if (args.init) {
  if (fs.existsSync(path.join(dir, 'license-private.pem'))) fail(`A license key already exists in ${dir}. Replacing it would invalidate every license already issued.`);
  newPair('license-private.pem');
  writeKeysFile();
  console.log(`License signing key created in ${dir}\nPublic key written to lib/license-keys.js (commit that file).\nBack up ${dir}: without license-private.pem you can no longer issue keys.\nNext (optional, for the Cloudflare check): node tools/make-license.js --init-cloud`);
  process.exit(0);
}
if (args['init-cloud']) {
  if (!fs.existsSync(path.join(dir, 'license-private.pem'))) fail('Create the license key first: node tools/make-license.js --init');
  if (fs.existsSync(path.join(dir, 'cloud-private.pem'))) fail(`A Cloudflare reply key already exists in ${dir}. Replacing it means a new app version, so it is not done automatically.`);
  newPair('cloud-private.pem');
  writeKeysFile();
  console.log(`Cloudflare reply key created: ${path.join(dir, 'cloud-private.pem')}\nPublic key written to lib/license-keys.js (commit that file and release a new version).\nGive the PRIVATE key to your Worker (licensing-server/README.md).`);
  process.exit(0);
}

let result;
try {
  result = issueLicense({
    customer: args.customer === true ? '' : args.customer, machine: args.machine === true ? '' : args.machine,
    employees: args.employees === true ? '' : args.employees, companies: args.companies === true ? '' : args.companies,
    days: args.days === true ? undefined : args.days, trial: args.trial === true ? '' : args.trial,
    features: args.features === true ? '' : args.features, id: args.id,
  }, { keysDir: dir });
} catch (e) { fail(e.message); }
const { payload, key } = result;
// --publish: also register it with your Cloudflare Worker (needs STAFFPAY_ADMIN_URL and STAFFPAY_ADMIN_TOKEN).
if (args.publish) {
  const base = String(process.env.STAFFPAY_ADMIN_URL || '').replace(/\/$/, '');
  if (!base || !process.env.STAFFPAY_ADMIN_TOKEN) console.error('--publish needs STAFFPAY_ADMIN_URL and STAFFPAY_ADMIN_TOKEN; run tools/license-admin.js sync later.');
  else {
    fetch(`${base}/admin/licenses`, { method: 'POST', headers: { Authorization: `Bearer ${process.env.STAFFPAY_ADMIN_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) })
      .then(r => r.ok ? console.log('Registered with Cloudflare.') : r.text().then(t => console.error(`Cloudflare registration failed (${r.status}): ${t}`)))
      .catch(e => console.error(`Could not reach Cloudflare: ${e.message}`));
  }
}
console.log(`${payload.customer} — ${payload.max_employees} employees, ${payload.max_companies ?? 'unlimited'} companies, valid until ${payload.expires}, computer ${payload.machine}\n\n${key}\n`);
