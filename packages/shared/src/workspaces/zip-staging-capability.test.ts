import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getZipStagingSettings, isZipStagingEnabled } from './zip-staging-capability.ts';

test('ZIP staging defaults on for a readable workspace and preserves opt-out and limits', () => {
  const root = mkdtempSync(join(tmpdir(), 'zip-staging-config-'));
  const configPath = join(root, 'config.json');
  try {
    expect(isZipStagingEnabled(undefined)).toBe(false);
    expect(isZipStagingEnabled(root)).toBe(false);
    writeFileSync(configPath, '{');
    expect(isZipStagingEnabled(root)).toBe(false);
    writeFileSync(configPath, '{}');
    expect(isZipStagingEnabled(root)).toBe(true);
    writeFileSync(configPath, JSON.stringify({ defaults: { zipStaging: { limits: { members: 5 } } } }));
    expect(getZipStagingSettings(root)).toEqual({ enabled: true, limits: { members: 5 } });
    writeFileSync(configPath, JSON.stringify({ defaults: { zipStaging: { enabled: false } } }));
    expect(isZipStagingEnabled(root)).toBe(false);
    writeFileSync(configPath, JSON.stringify({ defaults: { zipStaging: { enabled: 'false' } } }));
    expect(isZipStagingEnabled(root)).toBe(false);
    writeFileSync(configPath, JSON.stringify({ defaults: { zipStaging: [] } }));
    expect(isZipStagingEnabled(root)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
