/**
 * E2E suite runner. Each test/*.test.mjs is a self-contained scenario that sets
 * its own env, points at a throwaway DB, spins up in-process fake providers, and
 * exits with its failing-check count as the process exit code (0 = all pass).
 *
 * We run each file in its OWN child process on purpose: every test calls
 * uniqueDbEnv() BEFORE importing server/* so the server modules bind to that
 * test's config at import time. Sharing one process would let the first test's
 * imports (DB path, RUNTIME_MODE, HERMES_HOMES) leak into the rest.
 *
 * Sequential, not parallel: fake providers bind to :0 so ports never clash, but
 * serial execution keeps the PASS/FAIL stream readable and the run deterministic.
 *
 *   node test/run-all.mjs            # run every *.test.mjs
 *   node test/run-all.mjs provider   # run only files whose name matches "provider"
 */
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const filter = process.argv[2] || '';

const files = readdirSync(testDir)
  .filter(f => f.endsWith('.test.mjs'))
  .filter(f => !filter || f.includes(filter))
  .sort();

if (files.length === 0) {
  console.error(`No test files matched${filter ? ` "${filter}"` : ''} in ${testDir}`);
  process.exit(1);
}

function runOne(file) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    console.log(`\n${'─'.repeat(72)}\n▶  ${file}\n${'─'.repeat(72)}`);
    const child = spawn(process.execPath, [path.join(testDir, file)], {
      stdio: 'inherit',
      env: { ...process.env, TEST_LOG_LEVEL: process.env.TEST_LOG_LEVEL || 'warn' },
    });
    child.on('exit', (code, signal) => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      resolve({ file, code: code ?? 1, signal, ms });
    });
  });
}

const results = [];
for (const file of files) results.push(await runOne(file));

console.log(`\n${'═'.repeat(72)}\nE2E SUITE SUMMARY\n${'═'.repeat(72)}`);
let failed = 0;
for (const r of results) {
  const ok = r.code === 0 && !r.signal;
  if (!ok) failed++;
  const status = ok ? 'PASS' : (r.signal ? `SIGNAL ${r.signal}` : `FAIL (exit ${r.code})`);
  console.log(`  ${ok ? '✓' : '✗'}  ${r.file.padEnd(38)} ${status.padEnd(16)} ${r.ms.toFixed(0)}ms`);
}
console.log(`${'═'.repeat(72)}\n${results.length - failed}/${results.length} test files passed\n`);
process.exit(failed ? 1 : 0);
