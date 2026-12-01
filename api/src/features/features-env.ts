/**
 * Entrypoint helper for DEV_FEATURES_ON, the dev-only knob that moves a
 * listed feature's DEFAULT to on, so a fresh local database behaves like the
 * deployment without an admin toggle (a stored override still wins — see
 * ./evaluate.ts).
 *
 * DEV_FEATURES_ON: comma-separated feature keys, e.g. `shared-jev-key`.
 *
 * Rules (same shape as auth-env.ts / secrets-env.ts):
 * - Dev only: a value in a cluster (KUBERNETES_SERVICE_HOST) is fatal, so a
 *   leaked dev variable cannot turn the shared key on for everyone.
 * - An unknown key is fatal: a typo must not silently leave the feature off.
 * - An empty string counts as unset (a blank line in .env must not fail boot).
 */
import { FEATURE_KEYS, isFeatureKey, type FeatureKey } from '@shared/features';
import { configureFeatureDefaults } from './evaluate';

type Env = Record<string, string | undefined>;

export const DEV_FEATURES_ENV = 'DEV_FEATURES_ON';

/** The listed keys, trimmed; unknown ones are dropped (checkDevFeaturesEnv reports them). */
export function devFeatureKeysFromEnv(e: Env): FeatureKey[] {
  return (e[DEV_FEATURES_ENV] ?? '')
    .split(',')
    .map((k) => k.trim())
    .filter(isFeatureKey);
}

/** Fatal misconfigurations of DEV_FEATURES_ON (empty list = may boot). */
export function checkDevFeaturesEnv(e: Env): string[] {
  const raw = e[DEV_FEATURES_ENV]?.trim();
  if (!raw) return [];
  const errors: string[] = [];
  if (!!e.KUBERNETES_SERVICE_HOST?.trim()) {
    errors.push(`${DEV_FEATURES_ENV} is dev-only and refused in a cluster`);
  }
  const unknown = raw
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k && !isFeatureKey(k));
  if (unknown.length > 0) {
    errors.push(`${DEV_FEATURES_ENV} lists unknown feature keys: ${unknown.join(', ')} (known: ${FEATURE_KEYS.join(', ')})`);
  }
  return errors;
}

/**
 * Abort boot on a fatal misconfiguration, then hand the keys to
 * ./evaluate.ts as default-on. Call once at startup, before serving.
 */
export function configureFeatureDefaultsFromEnv(e: Env): void {
  const errors = checkDevFeaturesEnv(e);
  if (errors.length > 0) {
    console.error('FATAL: feature environment misconfiguration:\n  - ' + errors.join('\n  - '));
    process.exit(1);
  }
  const keys = devFeatureKeysFromEnv(e);
  configureFeatureDefaults(keys);
  if (keys.length > 0) {
    console.log(`${DEV_FEATURES_ENV}: default-on for ${keys.join(', ')}`);
  }
}
