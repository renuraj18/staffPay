# StaffPay license service (Cloudflare Worker)

**Optional.** A StaffPay license key always works offline. This service adds three things for PCs that *do* reach the
internet (they check in about once a day, quietly, and never lose anything if they can't):

| You can… | How the customer's app learns |
|---|---|
| **Suspend / revoke** a license (e.g. unpaid) and show them a message | Next check-in → StaffPay becomes read-only with your message; **Reinstate** restores it |
| **Renew or change limits** without sending a key | Register the new key under the same ID → it arrives at the next check-in and replaces the old one |
| **See usage**: which computers use each license, app version, employees/companies | Recorded at every check-in |

A PC that never goes online is simply unaffected (it keeps running on its key until the key expires). Replies are
signed with your private key, so a fake server, a replayed answer or a man-in-the-middle cannot revoke or unlock anything.

What the app sends (nothing else): license ID, computer code, app version, number of employees and companies, and a hash
of its key. **No names, salaries, attendance or files.** The Worker also sees the connecting IP address.

## 0. Try it on your computer first (no Cloudflare needed)
```bash
node licensing-server/dev-server.mjs                     # the same Worker code on http://127.0.0.1:8787 (admin token: dev-admin-token)

export STAFFPAY_ADMIN_URL=http://127.0.0.1:8787 STAFFPAY_ADMIN_TOKEN=dev-admin-token
node tools/make-license.js --customer "Test Co" --machine <computer code> --employees 10 --companies 1 --id LIC-TEST-1 --publish
STAFFPAY_CLOUD_URL=http://127.0.0.1:8787 npm start       # License card → Cloudflare check → Check now
node tools/license-admin.js suspend LIC-TEST-1 --message "Payment overdue"      # then Check now again
```

## 1. Deploy to Cloudflare
**Automated (recommended):** follow `docs/DEPLOY-CLOUDFLARE.md` — GitHub Actions tests, deploys and smoke-tests the Worker on every
merge to `main`. The manual commands below do the same by hand.

### Manual (once)
You need the two keys from `node tools/make-license.js --init` and `--init-cloud` (in `~/.staffpay-keys/`).
```bash
cd licensing-server
npx wrangler login

# 1. the database
npx wrangler d1 create staffpay-license                 # copy the database_id it prints into wrangler.toml
npx wrangler d1 execute staffpay-license --remote --file=schema.sql

# 2. secrets (the Node one-liners work on every system; macOS's built-in openssl cannot read Ed25519 keys)
node -e "console.log(require('crypto').createPrivateKey(require('fs').readFileSync(process.env.HOME+'/.staffpay-keys/cloud-private.pem')).export({type:'pkcs8',format:'der'}).toString('base64'))" | npx wrangler secret put CLOUD_PRIVATE_KEY
node -e "console.log(require('crypto').createPublicKey(require('fs').readFileSync(process.env.HOME+'/.staffpay-keys/license-private.pem')).export({type:'spki',format:'der'}).toString('base64'))" | npx wrangler secret put LICENSE_PUBLIC_KEY
openssl rand -hex 32 | tee /dev/stderr | npx wrangler secret put ADMIN_TOKEN     # prints the token too: save it in your password manager

# 3. go live
npx wrangler deploy                                      # prints https://staffpay-license.<your-account>.workers.dev
```
Check it: open that address in a browser → `{"ok":true,"service":"staffpay-license"}`.

## 2. Turn it on in the app
1. In the repo root `package.json` set `"licenseCloud": "https://staffpay-license.<your-account>.workers.dev"`
   (or give customers the environment variable `STAFFPAY_CLOUD_URL`).
2. Make sure `lib/license-keys.js` has your **`cloud`** public key (it is written by `--init-cloud`).
3. Release a new version (`docs/MANAGEMENT-GUIDE.md` §6). Builds with an empty `licenseCloud` skip the whole feature.

## 3. Everyday use (from your computer)
The easiest way is the **license console**: `npm run licenses` opens a web page on your computer where you issue and renew
keys, and (once you connect the Worker with its address and admin token) see every license's status and last check-in and
suspend, revoke, reinstate or register with one click. The command-line equivalents are below.

```bash
export STAFFPAY_ADMIN_URL=https://staffpay-license.<your-account>.workers.dev
export STAFFPAY_ADMIN_TOKEN=<the ADMIN_TOKEN>

node tools/make-license.js --customer "Sri Textiles" --machine <code> --employees 50 --companies 3 --publish   # issue + register
node tools/license-admin.js sync                         # register everything in ~/.staffpay-keys/issued.log
node tools/license-admin.js list
node tools/license-admin.js show LIC-20261027-E169       # computers seen, versions, recent check-ins
node tools/license-admin.js suspend  LIC-… --message "Payment overdue — call 98400 00000"
node tools/license-admin.js revoke   LIC-… --message "Licence withdrawn"
node tools/license-admin.js reinstate LIC-…
node tools/license-admin.js register --key <new key>     # a RENEWAL: same --id as before → delivered at the next check-in
node tools/license-admin.js delete LIC-…
```
**Renewals:** issue the new key with the *same* `--id` (`make-license.js … --id LIC-… --days 365 --publish`). Customers who are
online get it automatically; offline customers still need the key sent to them.

## 4. Protect it
- **Rate-limit `/check`:** Cloudflare dashboard → your domain/Worker → Security → WAF → Rate limiting → e.g. 30 requests
  per minute per IP on path `/check`. (Free plan allows a basic rule.)
- Keep `ADMIN_TOKEN` secret; rotate it with `wrangler secret put ADMIN_TOKEN` and update your shell.
- Daily clean-up of check-in history older than 180 days is built in (the cron in `wrangler.toml`).
- Back up the database now and then: `npx wrangler d1 export staffpay-license --remote --output=staffpay-license-backup.sql`.
  (It is rebuildable: `license-admin sync` re-registers every key from `issued.log`.)

## 5. Limits worth knowing
- A PC that never connects never hears a suspension; use short license terms for those customers.
- The app remembers a suspension/revocation (in `config.json` and the database), so going offline afterwards does not
  undo it. Someone who deletes **both** copies can run until the next successful check-in.
- To restore a withdrawn license for an offline customer, send them a new key with a **new ID**.
- Costs: well inside Cloudflare's free tier for hundreds of customers (one small request per PC per day).
