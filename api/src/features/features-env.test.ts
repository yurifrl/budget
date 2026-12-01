/**
 * DEV_FEATURES_ON: the env parsing/refusal rules, and that a configured key
 * really moves the default seen by evaluateFeatures (a stored value still
 * wins — covered in features.test.ts against the real table).
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import type { Queryable } from '../core/db';
import { configureFeatureDefaults, evaluateFeatures } from './evaluate';
import { checkDevFeaturesEnv, configureFeatureDefaultsFromEnv, devFeatureKeysFromEnv } from './features-env';

/** No stored overrides: every feature answers from its default. */
const noOverrides = { query: async () => ({ rows: [] }) } as unknown as Queryable;

afterEach(() => configureFeatureDefaults([]));

describe('DEV_FEATURES_ON', () => {
  test('parses trimmed keys and drops unknown ones', () => {
    expect(devFeatureKeysFromEnv({ DEV_FEATURES_ON: ' shared-jev-key , nope ' })).toEqual(['shared-jev-key']);
    expect(devFeatureKeysFromEnv({ DEV_FEATURES_ON: '' })).toEqual([]);
    expect(devFeatureKeysFromEnv({})).toEqual([]);
  });

  test('an unknown key is fatal, naming it', () => {
    const errors = checkDevFeaturesEnv({ DEV_FEATURES_ON: 'shared-jevkye' });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('shared-jevkye');
  });

  test('refused in a cluster', () => {
    const errors = checkDevFeaturesEnv({ DEV_FEATURES_ON: 'shared-jev-key', KUBERNETES_SERVICE_HOST: '10.0.0.1' });
    expect(errors.join('\n')).toContain('dev-only');
  });

  test('boot aborts on a bad value', () => {
    const exit = spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const error = spyOn(console, 'error').mockImplementation(() => {});
    try {
      configureFeatureDefaultsFromEnv({ DEV_FEATURES_ON: 'nope' });
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });

  test('turns the key on by default, leaving others at their code default', async () => {
    configureFeatureDefaultsFromEnv({ DEV_FEATURES_ON: 'shared-jev-key' });
    const values = await evaluateFeatures(noOverrides, null);
    expect(values['shared-jev-key']).toBe(true);
    expect(values['shared-pluggy-key']).toBe(false);
  });

  test('without the variable the default stays off', async () => {
    const values = await evaluateFeatures(noOverrides, null);
    expect(values['shared-jev-key']).toBe(false);
  });
});
