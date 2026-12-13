#!/usr/bin/env bun
/**
 * Build the confined ZIP helper into <resourcesDir>/zip-helper/zip-helper.js.
 *
 * The helper must be the only entry in that directory: the macOS Seatbelt
 * profile grants a listing of the helper's directory and nothing beside it.
 * The runtime finds it at $CRAFT_RESOURCES_BASE/resources/zip-helper/zip-helper.js
 * (resolveZipHelperRuntime in packages/server-core/src/services/zip-helper/intake.ts).
 * CRAFT_ZIP_HELPER (an absolute path) overrides that lookup; Dockerfile.server uses it.
 *
 * Usage: bun scripts/build-zip-helper.ts <resourcesDir>
 */
import { readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildZipHelper, ZIP_HELPER_FILE } from '../packages/server-core/src/services/zip-helper/build';

export const ZIP_HELPER_DIR = 'zip-helper';

export async function buildZipHelperInto(resourcesDir: string): Promise<string> {
  const outdir = join(resolve(resourcesDir), ZIP_HELPER_DIR);
  rmSync(outdir, { recursive: true, force: true });
  const helper = await buildZipHelper(outdir);
  const entries = readdirSync(outdir);
  if (entries.length !== 1 || entries[0] !== ZIP_HELPER_FILE) {
    throw new Error(`ZIP helper directory must contain only ${ZIP_HELPER_FILE}, found: ${entries.join(', ')}`);
  }
  return helper;
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) throw new Error('usage: bun scripts/build-zip-helper.ts <resourcesDir>');
  console.log(await buildZipHelperInto(dir));
}
