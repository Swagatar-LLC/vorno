/**
 * Build the ZIP helper into one self-contained file. Packaging calls this and
 * places the output alone in its own resources directory; the macOS profile
 * grants read access to that directory's listing and nothing else beside it.
 */
import { join } from 'node:path';

export const ZIP_HELPER_FILE = 'zip-helper.js';

export async function buildZipHelper(outdir: string, entrypoint = join(import.meta.dir, 'main.ts')): Promise<string> {
  const result = await Bun.build({
    entrypoints: [entrypoint],
    outdir,
    target: 'bun',
    naming: ZIP_HELPER_FILE,
    minify: false,
  });
  if (!result.success) throw new AggregateError(result.logs, 'ZIP helper build failed');
  return join(outdir, ZIP_HELPER_FILE);
}

if (import.meta.main) {
  const outdir = process.argv[2];
  if (!outdir) throw new Error('usage: bun build.ts <outdir>');
  console.log(await buildZipHelper(outdir));
}
