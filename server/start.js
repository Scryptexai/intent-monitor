// Bootstrap: make Node's fetch trust the system CA bundle when present
// (needed behind TLS-inspecting proxies / sandboxes), then start the server.
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SYSTEM_CA = '/etc/ssl/certs/ca-certificates.crt';

if (!process.env.NODE_EXTRA_CA_CERTS && fs.existsSync(SYSTEM_CA)) {
  const child = spawn(process.execPath, ['--no-warnings', path.join(__dirname, 'index.js')], {
    stdio: 'inherit',
    env: { ...process.env, NODE_EXTRA_CA_CERTS: SYSTEM_CA },
  });
  child.on('exit', (code) => process.exit(code ?? 0));
} else {
  await import('./index.js');
}
