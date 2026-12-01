/**
 * Entrypoint helper: read the repo-root `.env` that `task env` renders from
 * 1Password, so the server sees the same values however it was started
 * (`task api`, a bare `bun src/index.ts`, an editor run config). Without this,
 * a key that only reached the environment of one launcher silently disappears
 * for a process started another way.
 *
 * Two guards, both about not surprising a deployment:
 * - In a cluster (KUBERNETES_SERVICE_HOST) nothing is read: the environment is
 *   injected, and a stray `.env` in an image must not take part.
 * - Variables already present win (Bun's loadEnvFile never overwrites), so an
 *   export in the shell still overrides the file.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The repo-root file, resolved from this module: api/src -> ../../.env. */
const DEV_ENV_FILE = fileURLToPath(new URL('../../.env', import.meta.url));

export function loadDevEnvFile(e: Record<string, string | undefined>, file: string = DEV_ENV_FILE): void {
  if (e.KUBERNETES_SERVICE_HOST || !existsSync(file)) return;
  process.loadEnvFile(file);
  console.log(`env: loaded ${file}`);
}
