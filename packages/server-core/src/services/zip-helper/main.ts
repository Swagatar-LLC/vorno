/**
 * Entry point of the confined ZIP helper. Built to a single self-contained
 * file (see build.ts) and started only by the supervisor.
 *
 * argv: <mode: darwin|linux> <input> <stage-dir> <limits-json>
 * stdout: one JSON line, {ok:true, members} or {ok:false, detail}.
 */
import { closeSync, fstatSync, readSync } from 'node:fs';
import { resolveZipStagingLimits, stageZipInto, checkZipInputSize } from '../zip-staging';
import { enterConfinement } from './confine';

function reply(value: unknown): never {
  process.stdout.write(`${JSON.stringify(value)}\n`);
  process.exit(0);
}

async function main() {
  const [mode, inputPath, stageDir, limitsJson] = process.argv.slice(2);
  if ((mode !== 'darwin' && mode !== 'linux') || !inputPath || !stageDir || !limitsJson) {
    reply({ ok: false, detail: 'invalid helper arguments' });
  }
  const limits = resolveZipStagingLimits(JSON.parse(limitsJson));
  const { inputFd } = enterConfinement(mode, inputPath, stageDir);
  const size = fstatSync(inputFd).size;
  checkZipInputSize(size, limits);
  const input = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < size;) {
    const n = readSync(inputFd, input, offset, size - offset, offset);
    if (!n) throw new Error('ZIP input changed while reading');
    offset += n;
  }
  closeSync(inputFd);
  const members = await stageZipInto(input, stageDir, limits);
  reply({ ok: true, members });
}

main().catch(error => reply({ ok: false, detail: error instanceof Error ? error.message : String(error) }));
