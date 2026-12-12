/**
 * Entry point of the confined ZIP helper. Built to a single self-contained
 * file (see build.ts) and started only by the supervisor.
 * stdout: one JSON line, {ok:true, members} or {ok:false, detail}.
 */
import { closeSync, fstatSync, readSync } from 'node:fs';
import { checkZipInputSize, resolveZipStagingLimits, stageZipInto } from '../zip-staging';
import { runHelper } from './confine';

function reply(value: unknown): never {
  process.stdout.write(`${JSON.stringify(value)}\n`);
  process.exit(0);
}

/** Read a regular file or pipe fully, refusing more than `max` bytes. */
function readBounded(fd: number, max: number): Buffer {
  const declared = fstatSync(fd);
  if (declared.isFile()) checkZipInputSize(declared.size, { inputBytes: max });
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(1 << 20);
    const n = readSync(fd, chunk, 0, chunk.length, null);
    if (!n) break;
    total += n;
    checkZipInputSize(total, { inputBytes: max });
    chunks.push(chunk.subarray(0, n));
  }
  closeSync(fd);
  return Buffer.concat(chunks, total);
}

runHelper(async (inputFd, stageDir, limitsJson) => {
  const limits = resolveZipStagingLimits(JSON.parse(limitsJson));
  const input = readBounded(inputFd, limits.inputBytes);
  reply({ ok: true, members: await stageZipInto(input, stageDir, limits) });
}).catch(error => reply({ ok: false, detail: error instanceof Error ? error.message : String(error) }));
