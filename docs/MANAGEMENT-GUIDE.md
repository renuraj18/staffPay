# StaffPay — Management Guide

This guide is for **you, the person who sells, installs and supports StaffPay**. It covers every activity you do
around the product: licensing, customers, releases, backups, support and security. It is not the customer manual;
customers only need the on-screen help and section 7 ("Onboarding a customer").

> **Version this guide describes:** 1.3 (licensing, trial, SQLite, user roles, health checks, leave calendar).
> The commands are for macOS/Linux terminals unless marked *Windows*.

## Contents
1. [How it fits together](#1-how-it-fits-together)
2. [Cheat sheet](#2-cheat-sheet)
3. [One-time setup (you, once)](#3-one-time-setup-you-once)
4. [Licensing: selling, issuing, renewing](#4-licensing-selling-issuing-renewing)
5. [The free trial (offline)](#5-the-free-trial-offline)
6. [Releasing a new version](#6-releasing-a-new-version)
7. [Onboarding a customer](#7-onboarding-a-customer)
8. [Users and permissions](#8-users-and-permissions)
9. [Data, backups and restore](#9-data-backups-and-restore)
10. [Data health, activity log and tamper alerts](#10-data-health-activity-log-and-tamper-alerts)
11. [Salary rules and the leave calendar (for support)](#11-salary-rules-and-the-leave-calendar-for-support)
12. [Troubleshooting runbook](#12-troubleshooting-runbook)
13. [Security model and honest limits](#13-security-model-and-honest-limits)
14. [Reference](#14-reference)
15. [Checklists](#15-checklists)

---

## 1. How it fits together

| Piece | What it is | Where it lives | Who touches it |
|---|---|---|---|
| **StaffPay app** | Node.js server + browser UI. Runs on the customer's PC, listens on `127.0.0.1:8000` only. | Installed per-user at `%LOCALAPPDATA%\Programs\StaffPay` | Customer |
| **Customer data** | One SQLite file `staffpay.db` (staff, salaries, months, users, activity log). | `%LOCALAPPDATA%\StaffPay\data` (movable) | Customer |
| **Customer config** | `config.json`: folders, license key, trial info, update settings. | `%LOCALAPPDATA%\StaffPay\config.json` | App |
| **Signing keys** | `license-private.pem` makes license keys; `cloud-private.pem` signs your Cloudflare Worker's replies. | **Your** computer, `~/.staffpay-keys/` | **You only** |
| **License service** *(optional)* | A small Cloudflare Worker + database: suspend/revoke, pushed renewals, usage. | `licensing-server/` (deployed to Cloudflare) | You |
| **License tool** | `tools/make-license.js` — makes license keys. Not shipped to customers. | This repository | You |
| **GitHub releases** | Installer, portable zip, update source. | GitHub repo `renuraj18/staffPay` | You |

**Everything is checked on the customer's PC — StaffPay never needs the internet.** An optional Cloudflare check adds revocation, pushed renewals and usage visibility for PCs that happen to be online (section 4.8); PCs that never connect are unaffected. Flow for a customer: **install → 14-day trial (all features) → you issue a license key for their computer → they
paste it in Settings → License.** If they do nothing after the trial, StaffPay becomes read-only (they can still
view, back up and enter a key; they cannot upload, change data or export salary files).

## 2. Cheat sheet

```bash
# --- licensing (on YOUR computer) -------------------------------------------------------------------------
node tools/make-license.js --init                                    # once: create the license signing key (section 3)
node tools/make-license.js --init-cloud                              # once, only if you use the Cloudflare check
node tools/make-license.js --customer "Sri Textiles" --machine ABCD-EF01-2345-6789-ABCD \
     --employees 50 --companies 3 --days 365                        # issue a key (prints the key)
node tools/make-license.js ... --companies unlimited --features "Bank transfer,Reports" --id LIC-0042 --publish
node tools/license-admin.js list|show|suspend|revoke|reinstate|register|sync   # Cloudflare service (4.8)
npm run licenses                                                     # the license console: the same things in a web page (4.9)
node tools/make-license.js --customer "Prospect Ltd" --machine ABCD-… --trial 7   # trial extension: 7 days, no limits
cat ~/.staffpay-keys/issued.log                                      # every key you ever issued (JSON lines)

# --- development / release ----------------------------------------------------------------------------------
npm install && npm test                                              # 118+ tests must pass
npm version patch|minor|major  &&  git push --follow-tags            # on main: bumps version, tags, triggers the release build
npm run build:exe                                                    # local Windows exe (dist/StaffPay.exe)

# --- on a customer's PC ----------------------------------------------------------------------------------------
StaffPay.exe --reset-admin                                           # forgotten admin password → prints a temporary one
StaffPay.exe --no-open                                               # start without opening the browser
```

| Need | Where |
|---|---|
| Customer's computer code | Settings → License → "This computer's code" (Copy button) |
| App version | Bottom of the sidebar (`StaffPay v1.2.2`) |
| Customer's data | `%LOCALAPPDATA%\StaffPay\data\staffpay.db` |
| Customer's backups | `Documents\StaffPay\Backups` (default; Settings → Backup shows it) |
| Health report to send you | Settings → Data health → **Download report** |
| Activity log to send you | Settings → Activity log → **Download as CSV** |

Environment variables: `PORT` (default 8000), `STAFFPAY_DATA_DIR` (forces and locks the data folder), `STAFFPAY_CLOUD_URL` (the Cloudflare Worker address, overrides `package.json` → `licenseCloud`).

## 3. One-time setup (you, once)

### 3.1 Create the signing key
```bash
node tools/make-license.js --init
```
This creates `~/.staffpay-keys/license-private.pem` and writes the matching **public** key into
`lib/license-keys.js` (commit that file; it is safe — a public key can only *check* licenses).

- **`license-private.pem`** signs license keys. Whoever has it can make unlimited licenses.
- `--init` refuses to overwrite an existing key. (Older setups also have a `trial-private.pem`; it is no longer used
  and can be deleted.)

> ### ⚠ Back up `~/.staffpay-keys/` today, in two places (for example an encrypted USB stick and a password manager).
> If you lose `license-private.pem` you can no longer issue keys that existing builds accept. Replacing the key means
> a new app version **and** re-issuing every customer's license. Never commit this file or put it in the repo.

### 3.2 The Cloudflare license service (optional, recommended)
Licensing works without any server. Add the Worker if you want to **suspend/revoke** a customer, **push renewals**
without sending keys, and **see usage**. It is optional because most customers may never go online (4.8).
```bash
node tools/make-license.js --init-cloud      # key your Worker signs replies with (public half goes into the app)
```
**Deploying is automated with GitHub Actions** — follow **`docs/DEPLOY-CLOUDFLARE.md`** (one-time setup about 20 minutes; after
that every merge to `main` that touches `licensing-server/` is tested, deployed and smoke-tested by itself). You can try
everything locally first with `node licensing-server/dev-server.mjs`; `licensing-server/README.md` has the manual commands. Afterwards set the Worker address in `package.json` → `"licenseCloud"` and release
a new version (section 6). Builds with an empty `licenseCloud` skip the feature entirely.

### 3.3 Everything else you need
GitHub access to the repo (release builds run on GitHub Actions), Node.js
22.13 or newer on your computer, and a place to keep customer records (see the template in 15.3).

## 4. Licensing: selling, issuing, renewing

### 4.1 What a license contains
A license key is a signed string. It is tied to **one computer** and carries:

| Field | Meaning | Enforced how |
|---|---|---|
| Customer name | Shown in Settings → License | display |
| Computer code | The PC it works on. On any other PC it is refused ("issued for a different computer"). | signature + code check |
| **Employees** (`--employees`) | Most employees paid at once | see 4.3 |
| **Companies** (`--companies`) | Most companies (firms whose bank account pays the staff) that can be set up. `unlimited` allowed. | see 4.3 |
| Expiry (`--days`) | License term, counted from the issue date | expiry + 14-day grace |
| Features (`--features`) | Free-text tags shown on the license card | display only |
| ID (`--id`) | Defaults to `LIC-YYYYMMDD-XXXX` | record keeping |

Because the numbers are **inside the signed key**, a customer cannot raise them by editing a file: the signature
would no longer match.

### 4.2 Issue a key
1. Ask the customer to open **Settings → License**, click **Copy** next to "This computer's code" and send it to you.
2. On your computer:
   ```bash
   node tools/make-license.js --customer "Sri Textiles Pvt Ltd" \
        --machine 8C05-7600-E92E-B829-4D18 --employees 50 --companies 3 --days 365
   ```
   `--companies` is required on purpose (so you never issue "unlimited" by accident). Output ends with the key (one
   long line). A copy of the details is appended to `~/.staffpay-keys/issued.log`.
3. Send the key (email/WhatsApp as text, not a screenshot).
4. The customer pastes it into **Settings → License → License key → Activate key**.
5. Their License card now shows customer, license ID, employees used / allowed, companies used / allowed, the period
   with days left, and the computer it is locked to.

### 4.3 What happens at the limits
| Situation | Result |
|---|---|
| Upload or import would add employees **past** the key's number | Refused with a clear message ("Mark staff who left, or ask for a larger license"). |
| Adding a company **past** the key's number | Refused. |
| Already over (e.g. after you issued a smaller renewal, or someone edited the database) | **Salary exports, slips, bank-transfer files, "save slips" and locking a month are paused** with a message. Everything else keeps working: viewing, corrections, marking staff as left, removing a company. A warning appears in Data health. |
| During the free trial | No limits. |
| Key without a company limit (older keys) | Companies unlimited. |

*Employees counted* = active staff (no "left" date) **or** anyone in the open month's sheet with attendance. Marking
someone "left" really does free a place, but cannot hide a person who is still being paid.

### 4.4 Renewal, upgrade, downgrade
Issue a **new key** for the same computer code with the new numbers/term and have the customer paste it over the old
one (the card shows "Replace with a new license key"). The old key stops mattering. A downgrade that leaves them over
a limit pauses exports until they fix it (4.3) — tell them before you issue it.

### 4.5 Expiry and grace
After the expiry date the license keeps working for **14 days** with a warning banner (admin sees it from 30 days
before). After that StaffPay becomes read-only until a renewed key is entered. You cannot revoke a key early (it works
offline), so **keep terms short (a year)** and renew.

### 4.6 Customer changes computer
Keys are tied to the computer, so a new PC needs a new key:
1. Customer copies their data to the new PC (copy the whole data folder, or restore a backup — section 9).
2. They install StaffPay and send you the **new** computer code.
3. Issue a key for it, and (optional) keep the same `--id` for your records.
4. The old PC's key is useless anywhere else. Ask them to uninstall from the old one.

### 4.7 Record keeping
`~/.staffpay-keys/issued.log` has one JSON line per issued key (customer, computer code, limits, dates). Keep your
own customer table as well (15.3). The log is the source of truth if a customer says "my key stopped working".

### 4.8 The Cloudflare check: suspend, revoke, renew, see usage
When the Worker is set up (3.2), every StaffPay that has a license key **checks in about once a day while it is online**
(hourly if the last try failed) and from **Settings → License → Cloudflare check → Check now**. The check is silent and
never blocks anything when it fails.

**Register a key** so the Worker knows it (otherwise it answers "unknown" and does nothing):
```bash
export STAFFPAY_ADMIN_URL=https://staffpay-license.<you>.workers.dev
export STAFFPAY_ADMIN_TOKEN=<your admin token>
node tools/make-license.js --customer "…" --machine <code> --employees 50 --companies 3 --publish    # issue + register
node tools/license-admin.js sync                       # or register everything in issued.log
```

| You want to… | Do this | What the customer sees (next check-in) |
|---|---|---|
| Suspend (e.g. payment overdue) | `license-admin.js suspend LIC-… --message "Payment overdue — call …"` | StaffPay becomes **read-only** with your message; they can still view and back up |
| Withdraw permanently | `license-admin.js revoke LIC-… --message "…"` | Same, "withdrawn" |
| Restore | `license-admin.js reinstate LIC-…` | Unlocks at the next successful check (or **Check now**) |
| Renew / change limits | Issue a new key with the **same `--id`** and `--publish` (or `register --key`) | The new key replaces the old one automatically; the activity log records it |
| See who uses what | `license-admin.js show LIC-…` | — (computers that checked in, versions, employees, companies; a ⚠ marks a computer that is not the licensed one) |

**How it behaves**
- A *suspended/revoked* answer is signed with your private key and **remembered** (in `config.json` and the database), so
  going offline afterwards does not undo it. A fake server, a replayed reply or a man-in-the-middle cannot revoke or unlock
  anything: replies without your signature, or that do not match the request, are rejected.
- **A PC that never goes online never hears it.** For those customers rely on short license terms (4.5). To restore a
  withdrawn license for an offline customer, send a new key with a **new ID**.
- **What is sent:** license ID, computer code, app version, employee and company counts, a hash of the key. No names, salaries,
  attendance or files. (The Worker also sees the IP address.)
- The Worker's answer also carries the time, which the app uses so the PC's clock cannot be wound back past it.
- If a renewed key arrives, the **Data health** license check is updated too, so a cloud renewal never looks like tampering.

### 4.9 The license console (the easy way to do all of this)
```bash
npm run licenses          # or: node tools/license-console.js
```
A web page opens on **your computer** (`http://127.0.0.1:8790`) — it runs locally because issuing a key needs your private
signing key, which must never leave your computer. It replaces the command-line steps above:

| On the page | What it does |
|---|---|
| **Dashboard** | Every license with customer, computer, limits, what the customer last reported using, expiry badge (green / amber ≤ 30 days / red expired), status and last check-in. Summary cards double as filters: active, suspended/revoked, expiring, expired, over a limit, not registered. Search by customer, license ID, computer code or your note. |
| **+ Issue license** | Customer, computer code, employees, companies (number or *unlimited*), days (30/90/365/730 presets with a live "valid until"), optional ID, tags and a private note. Or switch to **Trial extension** (1–90 days, no limits). Tick *Register with Cloudflare* to publish at once. Shows the key with **Copy key**, **Copy message for the customer** (ready-to-send activation instructions) and **Download .txt**. |
| **Renew** | A new key for the same license ID and computer, pre-filled; published, it reaches online customers automatically. |
| **Manage** | Full details; **Suspend… / Revoke… / Reinstate** (with the message the customer sees); **Register** a key the service does not hold yet (flagged "newer key not registered"); **Remove from Cloudflare**; edit your note; copy the current or any earlier key; the computers that checked in (⚠ not the licensed one) and recent check-ins. |
| **Sync all** | Registers every key in your `issued.log` with Cloudflare. |
| **Connection badge** | Connect your Worker (address + admin token, tested before saving, stored only in `~/.staffpay-keys/console.json`). Without a connection the console still issues keys and keeps your history — you just don't see live status. |

**Safety:** it listens on `127.0.0.1` only; opening it needs the secret link printed in the terminal (kept in a cookie);
requests from any other site or host name are refused; every change needs a custom header. Stop it with Ctrl+C. Your
notes are in `~/.staffpay-keys/notes.json`, the key history in `issued.log`.

## 5. The free trial (offline)

### 5.1 States a computer can be in
| State | When | What works |
|---|---|---|
| **Trial** | First 14 days after first run | Everything, no limits. Banner shows days left. |
| **Licensed** | A valid key for this computer | Everything within the key's limits. |
| **Licensed — grace** | Up to 14 days after expiry | Everything, with a "renew now" warning. |
| **Locked — trial ended** | Trial over, no valid key | **Read-only.** View, back up, enter a key, sign in. No uploads, edits or salary exports. |
| **Locked — license expired** | Past expiry + 14 days | Same. |
| **Locked — trial record changed** | The trial's start-date records were edited or damaged | Same; enter a key or issue a trial extension (5.4). |

### 5.2 How the trial is protected without a server
The trial start date is written, **sealed against editing**, to three independent places: `config.json`, the database
(`staffpay.db`) and — in the Windows app — the registry (`HKCU\Software\StaffPay`). At every start (and every few
minutes) StaffPay reads all three, **keeps the earliest genuine one, and rewrites any that is missing**. So:

| What the customer does | Result |
|---|---|
| Deletes `config.json` / reinstalls the program | Trial continues (the database and registry still hold it) |
| Deletes the database too (registry remains) | Trial continues |
| Edits a date forward in one place | Detected; the earliest genuine record wins and overwrites the edit |
| Edits **all** records | "Trial record changed" — locked until a key is entered |
| Deletes **all three** (config, database and the registry key) | A new trial starts — but they have deleted **all their payroll data** to do it, so this is not worth it for a real customer |
| Winds the PC's clock back | No effect: the app never accepts a time earlier than the last time it ran, or the newest entry in the activity log / uploaded sheets |

A *new PC* with a copy of the data carries the trial start with it. Licensed customers are not affected by any of this.

> **Honest limit:** with no server, a determined person who understands the program could still reset a trial, or patch
> it. This makes the casual ways (reinstalling, deleting a file, changing the clock) not work, which is what matters
> for ordinary customers. Your protection against the rest is the contract, short license terms and renewals.

### 5.3 Reading a customer's trial
Settings → License shows "Free trial — N days left". If a customer reports the wrong number, ask for the **Data health
report** and the **activity-log CSV** (the log shows when they first used it).

### 5.4 Giving more trial time or a short license
No server and no database to edit: just issue a short key for their computer code.
```bash
node tools/make-license.js --customer "Prospect Ltd" --machine ABCD-EF01-2345-6789-ABCD --trial 7
```
`--trial N` (1–90 days) makes a key with no employee or company limits that expires in N days. The customer pastes it into
Settings → License; the card shows "Trial extension". It also un-sticks a "trial record changed" lock. For a *paid*
license with specific limits use the normal command (4.2).

### 5.5 Customers with no internet
Nothing in the licensing *needs* a connection: keys are verified locally and the trial runs locally. The optional
Cloudflare check (4.8) and the GitHub update check simply don't happen and fail silently. For offline customers, deliver updates
and renewed keys yourself (a new `StaffPay-Setup.exe` on a USB stick; installing over the old one keeps all data).

## 6. Releasing a new version

### 6.1 Before you release
- [ ] `npm test` passes (all green).
- [ ] `lib/license-keys.js` contains your real public keys (`license`, and `cloud` if you use the Cloudflare check).
- [ ] If you use the Cloudflare check: `package.json` → `"licenseCloud"` is your Worker address.
- [ ] Try the build on a copy of real data (never `npm run dev` against a customer's real data — the watcher restarts
      and runs migrations on every save).
- [ ] Read the "Notes for this release" in section 14.4 for anything customers need to know.

### 6.2 Release
```bash
git checkout main && git pull
npm version patch        # or minor / major — bumps package.json and creates the tag vX.Y.Z
git push --follow-tags
```
The **Release** workflow (GitHub Actions, Windows runner) then: runs the tests → checks the tag matches
`package.json` → builds `StaffPay.exe` (Node 22 bundled) → builds the installer with Inno Setup → builds the
portable zip → publishes a GitHub release with `StaffPay-Setup.exe` and `StaffPay-Portable.zip`.
**Do not rename those two files** — the download links `releases/latest/download/…` depend on the names.

### 6.3 How customers get it
- **Installed app:** checks GitHub shortly after start and every 5 minutes (GitHub is contacted at most every 30
  minutes). With "Install updates automatically" on (default) it downloads the new installer straight away and
  installs it after **5 minutes with no use**, then restarts. A backup is taken first. "Update now" in Settings
  installs immediately.
- **Portable / source copies** show an "Update available" link instead.
- Auto-update only works from a version that already contains the update code; very old installs need one manual
  install.
- Updating never touches the data folder.

### 6.4 After releasing
Install it yourself on a clean Windows PC (or VM) at least once: start → trial banner → create admin → upload a
sample sheet. If something is wrong, publish a fixed patch release (a bad release can't be recalled, but the next
one is picked up automatically).

## 7. Onboarding a customer

**Before the visit/call**
- Ask: how many employees, how many companies (firms paying salaries), which biometric device/report (Excel "Daily
  Details Report" or PDF "Daily Attendance Report"), how many people will use it, Windows version.

**Install (about 10 minutes)**
1. Download `StaffPay-Setup.exe` from the latest release; run it (no admin rights needed); keep the desktop shortcut.
2. Open StaffPay. A small window stays open while it runs (closing it stops the app); the app opens in the browser.
3. **Create the admin account** — Settings → Users & access → *Create admin account*. Pick a strong password and
   write it down for the customer's owner. (Until this is done anyone at the PC can do everything.)
4. **Companies** — add each company; fill the bank details if they will use bank-transfer files.
5. **Shifts** — login/logout time and grace minutes for each shift.
6. **Salary rules** — salary divisor (30.5), late/early rules, overtime, weekly offs (Saturdays/Sunday), device-mark
   options. Then the **leave calendar**: add the year's holidays (11).
7. **Staff** — upload the first sheet (Salary page) so the people appear, then fill salary, company and shift per
   person (or export the staff list to Excel, edit, import back).
8. **Advances** — enter any running advances.
9. **Users** — add payroll users (section 8).
10. **Backups** — Settings → Backup: confirm the backup folder; ideally point it at a different drive or a cloud-synced
    folder. Click *Back up now* once.
11. **License** — if they have bought: send the computer code, issue the key (4.2), activate it. If not: tell them the
    trial end date.

**Hand-over**: show the monthly routine (15.2), where backups are, who the admin is, and how to reach you.

## 8. Users and permissions

### 8.1 Roles
| | **Admin** | **Payroll user** |
|---|---|---|
| Upload attendance sheets | ✓ | ✓ |
| See attendance and calculated salaries (read-only) | ✓ | ✓ |
| Print / export salary slips and the salary Excel | ✓ | ✓ |
| Correct attendance days, add adjustments | ✓ | only if the admin ticked it for that user |
| Mark staff as paid | ✓ | only if the admin ticked it for that user |
| See bank details, bank-transfer files, staff export/import | ✓ | ✗ |
| Salary rules, leave calendar, shifts, companies, advances | ✓ | ✗ (pages hidden) |
| Edit staff (salary, company, shift) | ✓ | ✗ (panel is read-only) |
| Lock / delete a month, undo | ✓ | ✗ |
| Settings: folders, backups, restore, license, updates, users | ✓ | ✗ |
| Activity log, Data health | ✓ | ✗ |

The rules are enforced by the server on every request, so hiding a button is only cosmetic.

### 8.2 Everyday tasks (admin: Settings → Users & access)
- **Add a user:** *Add user* → name, username, a temporary password (8+ characters), role. The user must choose their
  own password at first sign-in.
- **Change what a payroll user may do:** *Edit* → tick/untick the two optional permissions; or switch the account off
  (they are signed out immediately).
- **Reset a forgotten password:** *Reset password* → temporary password; the user is signed out and must set a new one.
- **Delete a user:** past changes stay in the activity log under their name.
- Protections: you cannot delete, demote or switch off **yourself**, and the last active admin can never be removed.
- Sessions end after 30 minutes without use; 5 wrong passwords block that username for 30 seconds.

### 8.3 The admin forgot their password
On the customer's PC, close StaffPay and run **`StaffPay.exe --reset-admin`** (from a command prompt in the install
folder, or ask the customer to run it). It prints a temporary password for the first admin and exits; the admin signs in
with it and is forced to choose a new one. This is recorded in the activity log. (Anyone with access to the PC can do this
— see section 13.)

### 8.4 Older installs with a PIN
Before accounts exist, the optional PIN still works. Creating the admin account removes the PIN.

## 9. Data, backups and restore

### 9.1 What is stored where
| File | Contents | Notes |
|---|---|---|
| `data\staffpay.db` | Everything: staff, shifts, companies, advances, holidays, rules, every uploaded month, users, activity log | One SQLite file |
| `config.json` (one level above `data`) | Folders, license key, trial info, auto-update/backup settings, activity-log anchor | Not in backups' restore (folder choices stay) |
| `data\legacy-json\<time>\` | The old JSON files after the one-time move to SQLite | Kept, never deleted automatically |
| `Documents\StaffPay\Backups\` | Backup ZIPs | Folder is configurable |
| `Documents\StaffPay\<year>\<MM - Month>\` | Saved salary slips | Output folder, configurable |

### 9.2 Backups
- **Automatic daily:** the first time StaffPay runs each day it saves `StaffPay backup <date> <time> (daily).zip`.
  The newest **N** are kept (Settings → Backup → "Keep the last [14] daily backups", 1–365). Lowering N deletes the
  older automatic ones at once (with a confirmation). Manual backups and the ones made before updates are **never**
  deleted. It pauses while the data check reports damage, so a bad file never replaces good backups.
- **Manual:** *Back up now* in Settings → Backup.
- **Automatic safety copies:** before installing an update, before changing the data folder, before a restore, before
  the one-time database upgrade.
- A backup ZIP contains `config.json`, `data/staffpay.db` and a small `backup.json`.
- **Tell every customer:** backups on the same disk do not survive a dead disk. Point the backup folder at another drive
  or a synced folder, or copy the Backups folder to a USB stick monthly.

### 9.3 Restore
Settings → Backup → **Restore** next to the backup. StaffPay first saves a "(before restore)" copy of the current data,
checks the backup, then swaps it in. Old backups made before the SQLite move (JSON files) restore too. A damaged
backup is refused and nothing changes. Restoring also restores that moment's **user accounts**.

### 9.4 When the data file is damaged
StaffPay still starts and shows **"StaffPay can't read its data"** with the available backups (the newest real backup is
marked *Recommended*). Pick one → Restore → the page reloads. The damaged file is kept in the "(before restore)" safety
copy. If there are no backups, copy `staffpay.db` to a safe place and contact you; as a last resort
`sqlite3 staffpay.db ".recover" | sqlite3 recovered.db` can salvage most rows.

### 9.5 Moving the data folder
Settings → Data folder → Browse/type → Save. An empty folder receives a copy of the database; a folder that already
has StaffPay data is used as it is; the old folder is not deleted. A backup is taken first.

### 9.6 Upgrading from the old JSON storage (older versions)
Automatic at the first start of the new version: a "before database upgrade" backup, then the data is imported and
**every value is verified** against the originals; only then are the old files moved to `data\legacy-json\`. If
verification fails, nothing is migrated and the old files stay where they were.

## 10. Data health, activity log and tamper alerts

### 10.1 Data health (Settings → Data health)
Runs at start, once a day and on demand (**Check now**). Checks:

| Check | Fails/warns when | What to do |
|---|---|---|
| Database file is intact | SQLite reports damage | Restore the latest backup (9.4) |
| Data can be saved | The file/folder is read-only or the disk is full | Free space / fix permissions |
| Staff, companies, rules can be read | The settings cannot be parsed | Restore a backup |
| Saved months can be read | A stored month no longer parses | Restore a backup |
| Records link up correctly | A staff member points to a deleted shift/company, or an advance for an unknown person | Open the person/advance and fix it |
| **Activity log has not been altered** | An entry was changed, or entries were removed/cut off | 10.3 |
| **Every staff record has a trail** | Staff exist that were never added through the app (e.g. inserted into the database file) | 10.3 |
| **License is the one that was activated** | `config.json` holds a different key than the one activated in the app, or the key was removed | 10.3 |
| **Employees / Companies are within the license** | More in use than the key allows | Fix or renew (4.3) |
| A recent backup exists | No backup in the last 3 days | Make one |

The red banner for admins appears for a damaged database (an error) or for any of the bold "trust" checks (a warning
that shows *what* was found). "Download report" saves the full result as JSON to send you.

### 10.2 Activity log (Settings → Activity log)
Records who changed what and when: staff, salary and rule changes, holidays, advances, uploads, attendance
corrections, payments, locks/unlocks, undo, restore, user and password changes, license activation, failed and
successful sign-ins. Bank account numbers appear only as the last 4 digits. The page shows the latest 5 with **Show older**;
**Download as CSV** exports up to the latest 500.

The log is a **hash chain**: each entry includes the previous entry's fingerprint, and a copy of the newest entry is kept
in `config.json`. Editing or deleting entries in the database later no longer adds up and is reported.

### 10.3 When a trust warning appears
1. Read the text in the red banner / Data health box — it says exactly what was found.
2. Ask what happened. Common innocent causes: someone restored a backup or replaced the key on purpose; two versions of
   the app used the same data folder; the database was edited by hand while troubleshooting.
3. If it is expected, click **Accept these changes** (Data health). StaffPay re-seals the log, takes the current staff and
   license as the new starting point and writes *"Accepted the current state after N data check warnings"* in the activity
   log, so the acceptance itself is on record.
4. If it is **not** expected, do not accept. Download the health report and the activity-log CSV, and look at who had
   access. An over-the-limit warning cannot be "accepted" away — it is checked live; fix the numbers or renew.

## 11. Salary rules and the leave calendar (for support)

Everything here is under **Salary rules** (admin only). Each company can use the default rules or its own full set (tabs
at the top). A change applies immediately to every month that is not locked; **locked months keep their frozen salaries**.

### 11.1 Pay basics
Monthly salary is the base. Daily rate = monthly ÷ divisor (default 30.5). Every absence is deducted at the daily rate;
a half day deducts 0.5 day (configurable). A day with only one punch counts as an absence (switchable to "present with a
fine"). Late arrival and early leave are either a fixed fine per day or a time-based cut at the hourly rate. Overtime pays
for time after the shift's logout (minimum minutes and block size configurable; hourly or fixed ₹/hour).

### 11.2 Weekly offs and holidays (the leave calendar)
- **Saturday weekly off:** tick which Saturdays of the month are off (1st–5th), with quick sets (None, 1st & 3rd,
  2nd & 4th, All).
- **Sunday is a weekly off:** a switch. When ticked, "Sunday finishes at" is disabled (not used).
- **Holidays:** click any day in the year view to add a holiday (name, **public** or **local**, and which companies it
  applies to — none ticked = everyone). *Add fixed-date national holidays* adds Republic Day, Labour Day, Independence
  Day, Gandhi Jayanti and Christmas. Weekly offs shown on the grid follow the company tab you are viewing.
- **Paid, no fines:** a calendar off day is paid whatever the device says. Working it (both punches) is counted but earns
  no fines or overtime.
- **Extra pay for working a day off (days):** 0 = none; 1 = one extra daily rate per day worked. Shown on slips, Excel
  and the salary detail row.
- **Follow the device's Week Off / Holiday marks:** for staff whose weekly off differs from the rules. Off = the
  device's mark is judged by punches (no punches = absent).
- **Existing customers:** the old single switch "Every day is a working day" was converted automatically so results
  stay identical (1 → everything works; 0 → follow the device's marks).

### 11.3 Month handling
Switch month at the top of the Salary page. **Lock** freezes a month's salaries (rules, salary and advance changes no
longer affect it); **Delete month** removes it (not when locked). Corrections made by hand (click a day) and adjustments
(bonus/deduction) are kept when a sheet is re-uploaded with "replace".

## 12. Troubleshooting runbook

| Symptom | Likely cause | Fix |
|---|---|---|
| "Your 14-day trial has ended" / app read-only | Trial over | Issue a key (4.2), or a trial extension (5.4) |
| "This license has been suspended / withdrawn by your supplier" | You suspended or revoked it in the Cloudflare service | Reinstate it (`license-admin.js reinstate`), then **Settings → License → Check now** (needs internet); offline: send a new key with a new ID |
| Cloudflare check says "Could not reach Cloudflare" | PC offline, or the Worker address is wrong | Normal when offline. Check `licenseCloud` / `STAFFPAY_CLOUD_URL`; open the Worker address in a browser |
| "The reply was not signed by your Cloudflare Worker" | The build has a different `cloud` public key than the Worker's private key | Re-check `--init-cloud` keys and the `CLOUD_PRIVATE_KEY` secret; or something is intercepting the connection |
| Cloudflare says "this license is not registered" | The key was never registered | `license-admin.js sync` |
| "StaffPay can't tell when your trial started" | The trial's records were edited or damaged in all three places | Issue a license or a `--trial` extension key (5.4) |
| "This key was issued for a different computer" | Key made for another PC, or the customer sent the wrong code | Get the code from *this* PC's License card; issue again |
| "That doesn't look like a StaffPay license key" | Key pasted incompletely | Paste the whole line, no missing characters |
| "This license key is not valid" | Key was edited or is not from your signing key | Re-send the original; check the keys match (`lib/license-keys.js` vs `~/.staffpay-keys`) |
| "License has expired" | Past expiry + 14 days | Renew (4.4) |
| Exports/slips say "license allows N employees/companies" | Over a limit | Mark leavers as "left", remove a company, or issue a larger license |
| Upload refused with a license-limit message | The sheet adds staff past the limit | Same as above |
| Admin forgot password | — | `StaffPay.exe --reset-admin` (8.3) |
| User can't see Salary rules / Settings | They are a payroll user | By design; make them admin or do it for them |
| "Only an admin can do that" | Same | Same |
| "Choose your own password first" | Admin reset their password | They use *Change password* (bottom left) |
| "StaffPay can't read its data" screen | Damaged database file | Restore a backup (9.4) |
| Red banner "Data check: …" | A trust check found something | 10.3 |
| App shows "port 8000 is used" | Another StaffPay window or program uses it | Close it, or set `PORT`; opening StaffPay twice just reopens the browser |
| Nothing opens after a double-click | The app is starting or already running | Wait a few seconds; look for the small window |
| Update did not install | App never idle for 5 minutes, or the portable copy | Settings → *Update now*, or run the new installer over the old one |
| Salary numbers changed after a rules edit | Rules apply to all unlocked months | Lock months once they are final; use Undo (admin) right after a change |
| Slips/exports for a month look old | The month is **locked** (frozen) | Unlock, check, lock again |
| Weekends all marked absent | Weekly offs not set (default: every day works) | Set Saturdays/Sunday in Salary rules (11.2) |
| Holiday not applied to a company | Holiday is scoped to other companies | Edit the holiday → "Applies to" |
| Upload says month "already uploaded" | That month exists | Choose replace (keeps corrections/payments) |
| Time on slips/trial looks wrong | PC clock wrong | Fix the clock; the app never goes back in time |

**What to ask for when you can't solve it:** StaffPay version (sidebar), the computer code, the **Data health report**
(JSON), the **activity-log CSV**, a screenshot of the exact message, and the data folder location.

## 13. Security model and honest limits

**What StaffPay protects:** access through the app (accounts with scrypt-hashed passwords, roles enforced per request,
lockouts), salary files and slips behind permissions, bank details hidden from payroll users, an activity log that
shows who did what and reveals tampering, license numbers that cannot be edited without breaking a signature.

**What it does not protect (be upfront with customers):**
- The database is **not encrypted**. Anyone with the PC (or a copy of `staffpay.db`) can read it, and can run
  `--reset-admin`. Use Windows user accounts, BitLocker and physical security for sensitive sites.
- Someone with the skill and files can **patch the app** and bypass licensing, as with any offline licensing. It deters
  casual sharing, it does not stop a determined attacker. Short terms, renewals and the health warnings
  make it inconvenient.
- Someone who rewrites the database **and** `config.json` consistently could avoid detection without a server-side copy.
- A license can be revoked or suspended only on PCs that reach your Cloudflare Worker (4.8). Offline PCs keep running on their key until it expires — use short terms for them.
- Backups are plain ZIPs. Treat the Backups folder like the data itself.

**Your own secrets:** `~/.staffpay-keys/` (the license and Cloudflare-reply private keys), the Worker's `ADMIN_TOKEN`, your Cloudflare account and your GitHub account. Use
two-factor authentication on GitHub and Cloudflare; keep encrypted backups of the keys.

**Privacy:** by default licensing sends nothing anywhere. With the optional Cloudflare check, a licensed PC sends only the license ID, computer code, app version, employee/company counts and a key hash. The computer code on the License card is a hash of an OS identifier (not
the name, files or data). No payroll data ever leaves the customer's PC (the only other network call is the optional update check to
GitHub).

## 14. Reference

### 14.1 `config.json` (customer PC)
| Field | Meaning |
|---|---|
| `data_dir`, `output_dir`, `backup_dir` | Folder choices (absent = defaults) |
| `auto_update`, `auto_backup`, `backup_keep` | Update / daily backup switches; how many daily backups to keep (default 14) |
| `license_key` | The pasted license key |
| `license_seen` | Fingerprint of the license activated in the app (for change detection) |
| `cloud`, `cloud_notice` | Result of the last Cloudflare check (time, status, message); a signed copy of a suspend/revoke answer (also kept in the database) |
| `trial_mark`, `last_seen` | One of the three sealed trial-start records (the others are in the database and, on Windows, the registry); the last date the app ran |
| `audit_head` | Copy of the newest activity-log entry (for cut-off detection) |
| `pin` | Old PIN (removed when accounts are created) |

### 14.2 Command line (customer PC)
`--no-open` (don't open the browser), `--reset-admin` (see 8.3). Environment: `PORT`, `STAFFPAY_DATA_DIR`.

### 14.3 Project layout (for development)
`server.js` (web server, rules, endpoints) · `lib/payroll.js` (calculation) · `lib/store.js` (SQLite) ·
`lib/license.js` · `lib/rbac.js` (roles) · `lib/health.js` · `lib/backup.js` · `lib/slip.js`, `lib/export.js` ·
`public/` (UI) · `lib/cloud.js` · `tools/make-license.js`, `tools/license-admin.js` · `licensing-server/` · `installer/` · `.github/workflows/` · `tests/`.
Run `npm test` after every change. `CLAUDE.md` holds the detailed technical notes for developers.

### 14.4 Notes for this release (1.3)
- New: license key with employee and **company** limits, computer-locked keys, a 14-day trial that works fully offline, and an optional Cloudflare check (suspend/revoke, pushed renewals, usage).
- Data moved to SQLite with automatic, verified migration; daily backups with a configurable count.
- User accounts with Admin / Payroll roles; activity log with tamper detection; Data health and recovery screen.
- Leave calendar and weekly-off settings replace the all-or-nothing "every day is a working day" switch.
- Requires Node.js 22.13+ for development (the Windows exe bundles Node).

## 15. Checklists

### 15.1 New license (sale)
- [ ] Customer name, employees needed, companies needed, term
- [ ] Computer code received from *their* PC
- [ ] `make-license.js` run; key sent as text
- [ ] Customer activated; License card shows the right numbers and dates
- [ ] Key registered with the Cloudflare service (`--publish` or `license-admin.js sync`)
- [ ] Record added to your customer table (15.3); renewal date in your calendar (about 30 days before expiry)

### 15.2 The customer's monthly routine (what you train them on)
1. Export the biometric report for the month (Excel or PDF).
2. **Salary** page → upload it. Check the "things to finish" list and the warnings.
3. Fix gaps: new staff salary/company, corrections by clicking a day, adjustments (bonus/deduction), advances.
4. Review the table; **Mark as paid** as salaries are paid.
5. Export the Excel, slips (PDF/ZIP) and the bank-transfer Excel per company.
6. **Lock** the month when final. Check Data health is green and a backup exists.

### 15.3 Customer record (keep one row per customer)
| Customer | Contact | Computer code | License ID | Employees | Companies | Issued | Expires | Version | Notes |
|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | |

### 15.4 Quarterly housekeeping (you)
- [ ] Back up `~/.staffpay-keys/` and confirm you can read the backup
- [ ] Review `issued.log` against your customer table and `license-admin.js list` (last check-in dates, over-limit counts)
- [ ] Back up the Cloudflare database (`wrangler d1 export`, see `licensing-server/README.md`)
- [ ] Release a maintenance version if there are fixes; confirm the installed apps update
- [ ] Check GitHub account security (2FA, access list)
