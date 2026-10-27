# Deploying the license service to Cloudflare (with GitHub Actions)

This sets up the optional StaffPay license service (`licensing-server/`: a Cloudflare Worker + a D1 database) so that
**every push to `main` that touches it is tested, deployed and smoke-tested automatically**. You do the one-time setup
below (about 20 minutes); after that you never run `wrangler` by hand.

What the automation does (`.github/workflows/license-worker.yml`):

| When | What runs |
|---|---|
| **Pull request** touching `licensing-server/` (or the code it shares with the app) | `npm test` + a dry-run bundle of the Worker. No Cloudflare access needed. |
| **Push to `main`** touching `licensing-server/` | tests → apply database schema → deploy the Worker → smoke-test the live service |
| **Manual run** (Actions tab → *License service (Cloudflare)* → *Run workflow*) | the same as a push, plus two first-time helpers: *create the D1 database*, *upload the Worker secrets* |
| **Weekly** (optional) | export the database as a downloadable backup (turn on in step 11) |

The smoke test is the important one: it calls the live service as an app would and checks that the reply is signed with
the key built into StaffPay, so a wrong or missing secret fails the run instead of silently breaking customers' checks.

---

## Part A — one-time setup

### 0. What you need
- A Cloudflare account (the free plan is enough). If it is brand new, open **Workers & Pages** once in the dashboard and
  choose your `workers.dev` subdomain when it asks.
- Admin access to the GitHub repository, and the GitHub CLI (`gh auth login`) — or do the same clicks in the web UI.
- Your keys from section 3 of the management guide: `ls ~/.staffpay-keys` shows `license-private.pem` **and**
  `cloud-private.pem`, and `lib/license-keys.js` (committed) contains both public keys. If `cloud` is empty, run
  `node tools/make-license.js --init-cloud`, commit `lib/license-keys.js`, and plan a release.

### 1. Protect `main`
Anything merged into `main` that touches `licensing-server/` is deployed to production, and that code signs the replies
that can lock customers. In GitHub → *Settings → Branches → Add rule* for `main`: require a pull request and the **CI**
check to pass. (Optional but wise: step 2's reviewers.)

### 2. Create the GitHub environment
*Settings → Environments → New environment* → name it **`cloudflare`**. (Optional: add yourself as a required reviewer, so
each deploy waits for your click.) The workflow's deploy jobs run in this environment, so the secrets below belong to it.

### 3. Make a Cloudflare API token
Cloudflare dashboard → *My Profile → API Tokens → Create Token → **Edit Cloudflare Workers*** template, then:
- add the permission **Account → D1 → Edit**;
- *Account Resources*: Include → your account (not "All accounts").

Copy the token (shown once). Also copy your **Account ID** (dashboard → *Workers & Pages* → right-hand panel).

### 4. Store them in GitHub
```bash
gh secret set CLOUDFLARE_API_TOKEN  --env cloudflare      # paste the token
gh secret set CLOUDFLARE_ACCOUNT_ID --env cloudflare      # paste the account id
```

### 5. Create the database (once)
Actions tab → **License service (Cloudflare)** → *Run workflow* → tick **create_database** → *Run*.
Open the run's **Summary**: it prints a line `database_id = "…"`. Put that value into
`licensing-server/wrangler.toml` (replacing `REPLACE_WITH_ID_FROM_wrangler_d1_create`), commit and push to `main`.

*(Local alternative: `cd licensing-server && npm ci && npx wrangler login && npx wrangler d1 create staffpay-license`.)*

### 6. Choose how the Worker gets its three secrets
The Worker needs `CLOUD_PRIVATE_KEY` (signs replies), `LICENSE_PUBLIC_KEY` (checks keys you register) and `ADMIN_TOKEN`
(protects the admin API). Pick one:

**Option A — upload once from your laptop (recommended: the private key never sits in GitHub)**
```bash
cd licensing-server && npm ci && npx wrangler login
node -e "console.log(require('crypto').createPrivateKey(require('fs').readFileSync(process.env.HOME+'/.staffpay-keys/cloud-private.pem')).export({type:'pkcs8',format:'der'}).toString('base64'))" | npx wrangler secret put CLOUD_PRIVATE_KEY
node -e "console.log(require('crypto').createPublicKey(require('fs').readFileSync(process.env.HOME+'/.staffpay-keys/license-private.pem')).export({type:'spki',format:'der'}).toString('base64'))" | npx wrangler secret put LICENSE_PUBLIC_KEY
openssl rand -hex 32 | tee /dev/stderr | npx wrangler secret put ADMIN_TOKEN       # prints the token: save it in your password manager
```
(`wrangler` asks to create the Worker the first time — answer yes. The Node one-liners are used because macOS's built-in
`openssl` cannot read these Ed25519 keys.)

**Option B — keep them as GitHub secrets and let the workflow upload them**
```bash
node -e "console.log(require('crypto').createPrivateKey(require('fs').readFileSync(process.env.HOME+'/.staffpay-keys/cloud-private.pem')).export({type:'pkcs8',format:'der'}).toString('base64'))" | gh secret set CLOUD_PRIVATE_KEY --env cloudflare
node -e "console.log(require('crypto').createPublicKey(require('fs').readFileSync(process.env.HOME+'/.staffpay-keys/license-private.pem')).export({type:'spki',format:'der'}).toString('base64'))" | gh secret set LICENSE_PUBLIC_KEY --env cloudflare
openssl rand -hex 32 | tee /dev/stderr | gh secret set ADMIN_TOKEN --env cloudflare          # save the printed token too
```
Convenient (and lets you rotate `ADMIN_TOKEN` from GitHub), but the **signing key now lives in GitHub secrets** as well.

### 7. First deploy
Actions → **License service (Cloudflare)** → *Run workflow*:
- Option B: tick **sync_secrets** → one run deploys, uploads the secrets and smoke-tests → green.
- Option A: run it as is. The **smoke test will fail with "the license service is not configured yet"** if you have not done
  step 6 yet — that is the check working. Do step 6, then *Re-run failed jobs*.

A green run's **Summary** shows the live address, e.g. `https://staffpay-license.<you>.workers.dev`.

### 8. Tell GitHub the address (optional but tidy)
```bash
gh variable set LICENSE_WORKER_URL --body "https://staffpay-license.<you>.workers.dev"
```
Later runs smoke-test that address (otherwise they read it from the deploy output).

### 9. Point StaffPay at it
In the repo root `package.json` set `"licenseCloud": "https://staffpay-license.<you>.workers.dev"`, commit, then release as
usual (`npm version patch && git push --follow-tags`). The release workflow refuses a bad setting (a non-https address, or an
address with no `cloud` public key) and prints a notice if the feature is off.

### 10. Connect your console and register your licenses
```bash
npm run licenses            # → click the connection badge → Worker address + the ADMIN_TOKEN → Test & save → Sync all
```
(Or set `STAFFPAY_ADMIN_URL` / `STAFFPAY_ADMIN_TOKEN` and use `node tools/license-admin.js sync`.)

### 11. Optional: weekly database backup
```bash
gh variable set LICENSE_DB_BACKUP --body true
```
Every Sunday the workflow exports the D1 database to a downloadable artifact (kept 30 days; the file contains your license
keys and check-in history, so keep the repository private). The database is also rebuildable: *Sync all* re-registers every
key from `~/.staffpay-keys/issued.log`.

---

## Part B — day to day

| You want to… | Do this |
|---|---|
| Change the Worker's code | Branch → pull request (checks run) → merge to `main` → deployed and smoke-tested automatically |
| Redeploy without a change | Actions → *License service* → *Run workflow* |
| Rotate the admin token | Option B: `openssl rand -hex 32 \| gh secret set ADMIN_TOKEN --env cloudflare`, then *Run workflow* with **sync_secrets**; Option A: `npx wrangler secret put ADMIN_TOKEN`. Then update your console / `STAFFPAY_ADMIN_TOKEN`. |
| Roll back a bad deploy | Fastest: `cd licensing-server && npx wrangler rollback`. Durable: revert the commit on `main` (it redeploys). |
| Look at live logs | `cd licensing-server && npx wrangler tail` |
| Change the database tables | `schema.sql` only creates missing tables (`IF NOT EXISTS`), so adding a column needs a migration step — add it deliberately (ask for it), do not edit the old statements. |
| Change the cloud signing key | Don't, unless you must: every customer build embeds its public half, so it means a new app release and new secrets. |

## Troubleshooting

| Message in the run | Meaning / fix |
|---|---|
| `The CLOUDFLARE_API_TOKEN secret is not set` | Step 4; make sure it is an **environment** secret of `cloudflare` (or a repository secret). |
| `still has the placeholder database_id` | Step 5: put the real id in `licensing-server/wrangler.toml` and push. |
| `Authentication error [code: 10000]` / `A request to the Cloudflare API … failed` | The token lacks a permission: it needs *Workers Scripts: Edit* **and** *D1: Edit* on your account. Make a new token (step 3). |
| `lib/license-keys.js has no cloud public key` | Run `node tools/make-license.js --init-cloud`, commit the file. |
| Smoke test: `not configured yet (CLOUD_PRIVATE_KEY is missing)` | The secrets are not uploaded: step 6, then re-run. |
| Smoke test: `reply … not signed … does not match the "cloud" public key` | `CLOUD_PRIVATE_KEY` on Cloudflare is not the key whose public half is in `lib/license-keys.js`. Re-upload it from `~/.staffpay-keys/cloud-private.pem`. |
| `Could not work out the Worker address` (warning) | Set the `LICENSE_WORKER_URL` variable (step 8). |
| The run is "Waiting" | Your environment requires a reviewer: approve it in the run. |
| Deploy works but `workers.dev` address does not load | New account: open *Workers & Pages* in the dashboard once and pick the `workers.dev` subdomain. |

## Security notes
- Only people who can merge to `main` can deploy code that signs license replies — keep branch protection on.
- The API token is scoped to one account and to Workers + D1 only; revoke it in Cloudflare if it ever leaks.
- GitHub masks secrets in logs; the workflow never prints them. `ADMIN_TOKEN` is shown once (when you generate it) — store it
  in a password manager.
- Rate-limit `POST /check` in Cloudflare (*Security → WAF → Rate limiting*, e.g. 30 requests/minute per IP) — see
  `licensing-server/README.md`.
