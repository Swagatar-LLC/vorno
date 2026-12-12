/**
 * Process entry shared by the helper and its test fixtures.
 *
 * argv: <mode> <input> <stage-dir> <limits-json>
 * - darwin: the supervisor started this process under Seatbelt; run the body.
 * - linux: launcher. Confine this thread, then spawn `linux-worker` from it
 *   with the input as stdin, and mirror the worker's exit.
 * - linux-worker: lock down all threads, then run the body with fd 0.
 *
 * The body writes its one-line JSON reply to stdout itself.
 */
import { spawnSync } from 'node:child_process';
import { openSync } from 'node:fs';
import { constants } from 'node:os';

/** The launcher could not confine; nothing was read. Only the launcher exits with this. */
export const EXIT_CONFINEMENT_UNAVAILABLE = 78;

export type HelperBody = (inputFd: number, stageDir: string, limitsJson: string) => Promise<void>;

function fail(detail: string, code: number): never {
  process.stdout.write(`${JSON.stringify({ ok: false, detail })}\n`);
  process.exit(code);
}

export async function runHelper(body: HelperBody): Promise<void> {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === 'darwin') {
    const [inputPath, stageDir, limitsJson] = rest;
    if (process.platform !== 'darwin' || !inputPath || !stageDir || !limitsJson) fail('invalid helper arguments', 64);
    return body(openSync(inputPath, 'r'), stageDir, limitsJson);
  }
  const linux = require('./linux-confine') as typeof import('./linux-confine');
  if (mode === 'linux') {
    const [inputPath, stageDir, limitsJson] = rest;
    if (!inputPath || !stageDir || !limitsJson) fail('invalid helper arguments', 64);
    const helper = process.argv[1]!;
    let inputFd: number;
    try {
      inputFd = openSync(inputPath, 'r');
      linux.confineLauncher({ bun: process.execPath, helper, stage: stageDir });
    } catch (error) {
      fail((error as Error).message, EXIT_CONFINEMENT_UNAVAILABLE);
    }
    const worker = spawnSync(process.execPath, [helper, 'linux-worker', stageDir, limitsJson], {
      stdio: [inputFd, 'inherit', 'inherit'],
      env: {},
    });
    if (worker.error) fail(`worker did not start: ${worker.error.message}`, 1);
    if (worker.signal) process.exit(128 + (constants.signals[worker.signal] ?? 0));
    // Only this launcher may report a signal (128 + n) or an unavailable sandbox.
    const status = worker.status ?? 1;
    process.exit(status === EXIT_CONFINEMENT_UNAVAILABLE || status >= 128 ? 1 : status);
  }
  if (mode === 'linux-worker') {
    const [stageDir, limitsJson] = rest;
    if (!stageDir || !limitsJson) fail('invalid helper arguments', 64);
    try {
      linux.lockDownWorker();
    } catch (error) {
      fail((error as Error).message, 1);
    }
    return body(0, stageDir, limitsJson);
  }
  fail('invalid helper mode', 64);
}
