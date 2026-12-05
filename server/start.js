// Bootstrap: make Node's fetch trust the system CA bundle when present
// (needed behind TLS-inspecting proxies / sandboxes), then start the server.
//
// CA bundle locations differ per OS/distro, so probe the common ones instead of
// assuming one path — a Debian path does not exist on Fedora, Alpine, or macOS.
// If none is found (or on Windows, which has no PEM bundle) we start normally
// and let Node use its bundled roots / the OS trust store.
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const CA_CANDIDATES = [
  '/etc/ssl/certs/ca-certificates.crt',                  // Debian, Ubuntu, Gentoo, Arch
  '/etc/pki/tls/certs/ca-bundle.crt',                    // Fedora, RHEL, CentOS
  '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem',   // RHEL (ca-trust extracted)
  '/etc/ssl/ca-bundle.pem',                              // OpenSUSE
  '/etc/ssl/cert.pem',                                   // Alpine, macOS (LibreSSL), FreeBSD
  '/opt/homebrew/etc/openssl@3/cert.pem',                // macOS Homebrew (Apple Silicon)
  '/usr/local/etc/openssl@3/cert.pem',                   // macOS Homebrew (Intel)
  '/usr/local/share/certs/ca-root-nss.crt',              // FreeBSD (ca_root_nss)
];
const systemCA = CA_CANDIDATES.find(p => { try { return fs.existsSync(p); } catch { return false; } });

if (!process.env.NODE_EXTRA_CA_CERTS && systemCA) {
  const child = spawn(process.execPath, ['--no-warnings', path.join(__dirname, 'index.js')], {
    stdio: 'inherit',
    env: { ...process.env, NODE_EXTRA_CA_CERTS: systemCA },
  });
  child.on('exit', (code) => process.exit(code ?? 0));
} else {
  await import('./index.js');
}
