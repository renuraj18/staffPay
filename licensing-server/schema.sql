CREATE TABLE IF NOT EXISTS licenses (
  id TEXT PRIMARY KEY,              -- the license ID printed by tools/make-license.js, e.g. LIC-20261027-E169
  customer TEXT, machine TEXT,      -- from the key
  max_employees INTEGER, max_companies INTEGER, issued TEXT, expires TEXT, features TEXT,
  key TEXT NOT NULL,                -- the latest license key registered for this ID (sent to the app on renewal)
  status TEXT NOT NULL DEFAULT 'active',   -- active | suspended | revoked
  message TEXT,                     -- shown to the customer when suspended / revoked
  created_at INTEGER, updated_at INTEGER,
  last_check_at INTEGER, last_version TEXT, last_machine TEXT, last_employees INTEGER, last_companies INTEGER, last_ip TEXT
);
CREATE TABLE IF NOT EXISTS checkins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  license_id TEXT, at INTEGER, machine TEXT, version TEXT, employees INTEGER, companies INTEGER, ip TEXT, result TEXT
);
CREATE INDEX IF NOT EXISTS checkins_license ON checkins(license_id, at);
