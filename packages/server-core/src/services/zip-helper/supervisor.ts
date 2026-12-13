/**
 * Supervisor for the confined ZIP helper. Runs in the server process.
 *
 * It creates one private, empty staging directory under a trusted parent the
 * server chose, starts the helper under OS confinement with a CPU, file-size and
 * wall-clock backstop, and publishes the staging directory only after the
 * helper reports a complete manifest. Any other outcome removes the staging
 * directory. The input file is never modified.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { constants } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { resolveZipStagingLimits, type StagedMember, type ZipStagingLimits } from '../zip-staging';
import { EXIT_CONFINEMENT_UNAVAILABLE } from './exit-codes';
import { zipRefusal, type ZipRefusal } from './refusal';

export type ZipConfinementBackend = 'sandbox-exec' | 'landlock';

export interface ZipHelperRuntime {
  /** Absolute path of the Bun binary that runs the helper. */
  bun: string;
  /** Absolute path of the built helper file; it must be alone in its directory. */
  helper: string;
}

export interface ConfinedZipRequest {
  input: string;
  /** Display name used in messages (the attachment's file name). */
  archiveName: string;
  /** Trusted, server-chosen parent beneath the project folder. */
  stagingParent: string;
  runtime: ZipHelperRuntime;
  limits?: Partial<ZipStagingLimits>;
  timeoutMs?: number;
  /** Aborting stops the helper's process group and removes the stage. */
  signal?: AbortSignal;
  /** Test seam: replaces platform detection. */
  platform?: NodeJS.Platform;
}

export type ConfinedZipResult =
  | { ok: true; stagingPath: string; members: StagedMember[]; backend: ZipConfinementBackend }
  | { ok: false; refusal: ZipRefusal };

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_REPLY_BYTES = 32 * 1024 * 1024;
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const SH = '/bin/sh';

const q = (path: string) => `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

export function buildDarwinZipProfile(paths: { bun: string; helper: string; input: string; stage: string }): string {
  return [
    '(version 1)',
    '(deny default)',
    '(import "dyld-support.sb")',
    `(allow process-exec (literal ${q(paths.bun)}))`,
    '(deny process-fork)',
    '(allow sysctl-read (sysctl-name-prefix "hw."))',
    `(allow file-read-metadata file-test-existence (path-ancestors ${q(paths.bun)}) (path-ancestors ${q(paths.helper)}) (path-ancestors ${q(paths.input)}) (literal ${q(paths.stage)}))`,
    `(allow file-read-data (literal "/") (literal ${q(dirname(paths.helper))}))`,
    `(allow file-read* (literal ${q(paths.bun)}) (literal ${q(paths.helper)}) (literal ${q(paths.input)}))`,
    `(allow file-read* file-write* (subpath ${q(paths.stage)}))`,
    '(deny network*)',
  ].join('\n');
}

let sandboxExecUsable: boolean | undefined;
function darwinBackendAvailable(): boolean {
  if (sandboxExecUsable === undefined) {
    sandboxExecUsable = existsSync(SANDBOX_EXEC) &&
      spawnSync(SANDBOX_EXEC, ['-p', '(version 1) (allow default)', '/usr/bin/true'], { stdio: 'ignore' }).status === 0;
  }
  return sandboxExecUsable;
}

function backendFor(platform: NodeJS.Platform): ZipConfinementBackend | undefined {
  if (platform === 'darwin') return darwinBackendAvailable() ? 'sandbox-exec' : undefined;
  // The helper verifies Landlock and seccomp itself and refuses before reading input.
  if (platform === 'linux' && (process.arch === 'x64' || process.arch === 'arm64')) return 'landlock';
  return undefined;
}

export function zipConfinementAvailable(platform: NodeJS.Platform = process.platform): boolean {
  return backendFor(platform) !== undefined;
}

function removeStage(stage: string) {
  rmSync(stage, { recursive: true, force: true });
}

export async function runConfinedZipStaging(request: ConfinedZipRequest): Promise<ConfinedZipResult> {
  const { archiveName } = request;
  const refuse = (detail: string, code?: Parameters<typeof zipRefusal>[2]): ConfinedZipResult =>
    ({ ok: false, refusal: zipRefusal(archiveName, detail, code) });
  const platform = request.platform ?? process.platform;
  const backend = backendFor(platform);
  if (!backend) return refuse(`no sandbox backend on ${platform}`, 'confinement_unavailable');

  let limits: ZipStagingLimits;
  try {
    limits = resolveZipStagingLimits(request.limits);
  } catch (error) {
    return refuse((error as Error).message, 'invalid');
  }
  let bun: string, helper: string, input: string, parent: string;
  try {
    bun = realpathSync(request.runtime.bun);
    helper = realpathSync(request.runtime.helper);
    input = realpathSync(request.input);
    parent = realpathSync(request.stagingParent);
    if (readdirSync(dirname(helper)).length !== 1) return refuse('helper is not alone in its directory', 'helper_failed');
    if (!statSync(input).isFile()) return refuse('input is not a regular file', 'invalid');
  } catch (error) {
    return refuse(`helper setup failed (${(error as NodeJS.ErrnoException).code ?? 'error'})`, 'helper_failed');
  }
  if (request.signal?.aborted) return refuse('stopped before it started', 'cancelled');
  let stage: string;
  try {
    stage = mkdtempSync(join(parent, 'zip-'));
  } catch (error) {
    return refuse(`staging directory could not be created (${(error as NodeJS.ErrnoException).code ?? 'error'})`, 'helper_failed');
  }
  const blocks = Math.ceil((limits.memberBytes + 1) / 512);
  const cpuSeconds = Math.ceil((request.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000);
  const helperArgs = [helper, platform === 'darwin' ? 'darwin' : 'linux', input, stage, JSON.stringify(limits)];
  const confined = backend === 'sandbox-exec'
    ? [SANDBOX_EXEC, '-p', buildDarwinZipProfile({ bun, helper, input, stage }), bun, ...helperArgs]
    : [bun, ...helperArgs];

  let outcome: ConfinedZipResult;
  try {
    outcome = await runHelper(confined, blocks, cpuSeconds, request.timeoutMs ?? DEFAULT_TIMEOUT_MS, stage, backend, refuse, request.signal);
  } catch (error) {
    outcome = refuse((error as Error).message, 'helper_failed');
  }
  if (!outcome.ok) {
    try {
      removeStage(stage);
    } catch {
      outcome.refusal.message += ` Cleanup of ${basename(stage)} did not complete.`;
    }
  }
  return outcome;
}

function runHelper(
  command: string[],
  fileBlocks: number,
  cpuSeconds: number,
  timeoutMs: number,
  stage: string,
  backend: ZipConfinementBackend,
  refuse: (detail: string, code?: Parameters<typeof zipRefusal>[2]) => ConfinedZipResult,
  signal?: AbortSignal,
): Promise<ConfinedZipResult> {
  return new Promise(resolveOuter => {
    const resolve = (result: ConfinedZipResult) => done(result);
    // sh sets the resource limits (512-byte blocks for -f), then execs the backend.
    const child = spawn(SH, ['-c', `ulimit -f ${fileBlocks} && ulimit -t ${cpuSeconds} && exec "$@"`, 'zip-helper', ...command], {
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      cwd: stage,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    let timedOut = false;
    const kill = () => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ } };
    let settled = false;
    const finish = (result: ConfinedZipResult) => { if (!settled) { settled = true; resolveOuter(result); } };
    // Resolve on the timer itself, not on 'close': a process holding the pipes
    // open must not be able to keep the request (and its stage) alive.
    const stopNow = (result: ConfinedZipResult) => {
      timedOut = true;
      kill();
      child.stdout!.destroy();
      child.stderr!.destroy();
      finish(result);
    };
    const timer = setTimeout(() => stopNow(refuse(`time limit (${timeoutMs} ms)`, 'timeout')), timeoutMs);
    const onAbort = () => { clearTimeout(timer); stopNow(refuse('stopped with the turn', 'cancelled')); };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const settle = finish;
    // Always detach the abort listener once a result is in.
    const done = (result: ConfinedZipResult) => { signal?.removeEventListener('abort', onAbort); settle(result); };
    child.stdout!.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_REPLY_BYTES) { overflow = true; kill(); return; }
      chunks.push(chunk);
    });
    const errChunks: Buffer[] = [];
    child.stderr!.on('data', (chunk: Buffer) => { if (errChunks.length < 64) errChunks.push(chunk); });
    child.on('error', error => { clearTimeout(timer); resolve(refuse(error.message, 'helper_failed')); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      kill();
      if (timedOut) return resolve(refuse(`time limit (${timeoutMs} ms)`, 'timeout'));
      if (overflow) return resolve(refuse('helper reply too large', 'helper_failed'));
      // The Linux launcher mirrors a signalled worker as 128 + signal number.
      const mirrored = code !== null && code > 128 ? Object.entries(constants.signals).find(([, n]) => n === code - 128)?.[0] : undefined;
      const ended = signal ?? mirrored;
      if (ended === 'SIGXFSZ') return resolve(refuse(`member byte limit (${(fileBlocks * 512) - 1})`));
      if (ended === 'SIGXCPU') return resolve(refuse(`time limit (${cpuSeconds} s CPU)`, 'timeout'));
      // Decided by the exit status the launcher alone may use, not by helper-written text.
      if (backend === 'landlock' && code === EXIT_CONFINEMENT_UNAVAILABLE) {
        return resolve(refuse('Linux sandbox (Landlock and seccomp) could not be applied', 'confinement_unavailable'));
      }
      let reply: { ok: boolean; members?: StagedMember[]; detail?: string };
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('reply is not an object');
        reply = parsed as typeof reply;
      } catch {
        const stderr = Buffer.concat(errChunks).toString('utf8').trim().split('\n').pop() ?? '';
        return resolve(refuse(`helper exited (${signal ?? code})${stderr ? `: ${stderr.slice(0, 300)}` : ''}`, 'helper_failed'));
      }
      if (code !== 0 || reply.ok !== true) {
        return resolve(refuse(typeof reply.detail === 'string' ? reply.detail.slice(0, 2000) : `helper exited (${signal ?? code})`));
      }
      verifyStage(stage, reply.members ?? []).then(valid => resolve(valid
        ? { ok: true, stagingPath: stage, members: reply.members!, backend }
        : refuse('staged files do not match the manifest', 'helper_failed')),
      (error: Error) => resolve(refuse(`manifest verification failed: ${error.message}`, 'helper_failed')));
    });
  });
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * Publish only if the stage holds exactly the manifest's regular files and each
 * file's size and SHA-256 match. The helper parses untrusted bytes, so its
 * manifest is re-measured here rather than believed.
 */
async function verifyStage(stage: string, members: StagedMember[]): Promise<boolean> {
  if (!Array.isArray(members) || members.length === 0) return false;
  const names = readdirSync(stage).sort();
  const expected = members.map(member => member?.storedPath).sort();
  if (names.length !== expected.length || names.some((name, i) => name !== expected[i])) return false;
  for (const member of members) {
    if (typeof member.originalPath !== 'string' || !Array.isArray(member.archivePath) ||
        !member.archivePath.every(part => typeof part === 'string') || !/^member-\d+$/.test(member.storedPath)) return false;
    const path = join(stage, member.storedPath);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size !== member.size || await sha256File(path) !== member.sha256) return false;
  }
  return true;
}
