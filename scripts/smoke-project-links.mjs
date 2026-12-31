// Chromium may hold profile files open until Electron has fully exited on Windows.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';

const root = mkdtempSync(join(tmpdir(), 'organis-project-links-'));
try {
  const test = fileURLToPath(new URL('../tests/project-links-smoke.cjs', import.meta.url));
  const run = spawnSync(electron, [test], {
    env: { ...process.env, ORGANIS_SMOKE_PARENT: root },
    encoding: 'utf8', timeout: 150_000, stdio: ['ignore', 'pipe', 'inherit']
  });
  process.stdout.write(run.stdout ?? '');
  if (run.error) throw run.error;
  if (run.status !== 0 || !run.stdout.includes('Same-HEAD worktrees isolated across selection and collapse')) {
    throw new Error('Electron exited without verifying checkout isolation');
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}
