// Runs the Worker on your computer (http://127.0.0.1:8787) with a local SQLite file, using your real keys, so you can
// try the whole check — register, check in, suspend, renew — before deploying to Cloudflare.
//
//   node licensing-server/dev-server.mjs            (data in licensing-server/dev.sqlite; admin token: dev-admin-token)
//   STAFFPAY_CLOUD_URL=http://127.0.0.1:8787 npm start
//   STAFFPAY_ADMIN_URL=http://127.0.0.1:8787 STAFFPAY_ADMIN_TOKEN=dev-admin-token node tools/license-admin.js list
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import worker from './worker.mjs';
import { createD1 } from './d1-shim.mjs';

const keysDir = process.env.STAFFPAY_KEYS || path.join(os.homedir(), '.staffpay-keys');
const read = f => {
  try { return fs.readFileSync(path.join(keysDir, f)); } catch { console.error(`Missing ${path.join(keysDir, f)} — run: node tools/make-license.js --init (and --init-cloud)`); process.exit(1); }
};
const env = {
  DB: createD1(new URL('./dev.sqlite', import.meta.url).pathname),
  CLOUD_PRIVATE_KEY: crypto.createPrivateKey(read('cloud-private.pem')).export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  LICENSE_PUBLIC_KEY: crypto.createPublicKey(crypto.createPrivateKey(read('license-private.pem'))).export({ type: 'spki', format: 'der' }).toString('base64'),
  ADMIN_TOKEN: process.env.ADMIN_TOKEN || 'dev-admin-token',
};
const port = Number(process.env.PORT || 8787);

http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const request = new Request(`http://127.0.0.1:${port}${req.url}`, {
    method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks),
  });
  const response = await worker.fetch(request, env);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, '127.0.0.1', () => console.log(`StaffPay license service (local test) on http://127.0.0.1:${port} — admin token: ${env.ADMIN_TOKEN}`));
