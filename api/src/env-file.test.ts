/**
 * The dev .env loader: values reach the process, an exported variable still
 * wins, a cluster never reads a file, and a missing file is not an error.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadDevEnvFile } from './env-file';

const dir = mkdtempSync(join(tmpdir(), 'env-file-'));
const file = join(dir, '.env');
writeFileSync(file, 'ENV_FILE_LOADED=yes\nENV_FILE_SHADOWED=from_file\n');

const log = spyOn(console, 'log').mockImplementation(() => {});
afterAll(() => {
  log.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  delete process.env.ENV_FILE_LOADED;
  delete process.env.ENV_FILE_SHADOWED;
});

describe('loadDevEnvFile', () => {
  test('sets variables from the file', () => {
    loadDevEnvFile({}, file);
    expect(process.env.ENV_FILE_LOADED).toBe('yes');
  });

  test('leaves an already-exported variable alone', () => {
    process.env.ENV_FILE_SHADOWED = 'from_shell';
    loadDevEnvFile({}, file);
    expect(process.env.ENV_FILE_SHADOWED).toBe('from_shell');
  });

  test('reads nothing in a cluster', () => {
    loadDevEnvFile({ KUBERNETES_SERVICE_HOST: '10.0.0.1' }, file);
    expect(process.env.ENV_FILE_LOADED).toBeUndefined();
  });

  test('a missing file is not an error', () => {
    expect(() => loadDevEnvFile({}, join(dir, 'absent.env'))).not.toThrow();
    expect(process.env.ENV_FILE_LOADED).toBeUndefined();
  });
});
