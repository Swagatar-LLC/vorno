/**
 * Server-side ZIP intake for a session (PLAN-060, SUV-0087).
 *
 * The server, not the caller, decides where staging goes: beneath the
 * session's working directory (its project folder), in `.vorno/zip-staging/`.
 * The input must be a regular file inside the session's attachments folder or
 * its working directory. Everything else is refused with a typed message.
 */
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join, relative, sep, isAbsolute, basename } from 'node:path';
import { resolveZipStagingLimits, type ZipStagingLimits } from '../zip-staging';
import { zipRefusal, type ZipRefusal } from './refusal';
import { runConfinedZipStaging, type ConfinedZipResult, type ZipHelperRuntime } from './supervisor';

export const ZIP_STAGING_DIR = join('.vorno', 'zip-staging');

export interface ZipIntakeSettings {
  enabled?: boolean;
  limits?: Partial<ZipStagingLimits>;
}

export interface ZipIntakeRequest {
  /** Path the agent named. */
  path: string;
  /** Session's working directory (project folder), as bound by the server. */
  workingDirectory?: string;
  /** Session's attachments folder. */
  attachmentsDir: string;
  settings: ZipIntakeSettings | undefined;
  runtime: ZipHelperRuntime | null;
  timeoutMs?: number;
  /** Stops the helper when the turn is stopped. */
  signal?: AbortSignal;
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' ? false : !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
}

function realOrUndefined(path: string | undefined): string | undefined {
  if (!path) return undefined;
  try { return realpathSync(path); } catch { return undefined; }
}

/**
 * Resolve the helper runtime: the running Bun (standalone server), else the
 * bundled Bun the desktop app exports as CRAFT_BUN (its main process runs on
 * Node). The helper file comes from the packaged resources, or
 * CRAFT_ZIP_HELPER for development and tests.
 */
export function resolveZipHelperRuntime(env: NodeJS.ProcessEnv = process.env): ZipHelperRuntime | null {
  const bun = process.versions.bun ? process.execPath
    : env.CRAFT_BUN && isAbsolute(env.CRAFT_BUN) && existsSync(env.CRAFT_BUN) ? env.CRAFT_BUN : undefined;
  if (!bun) return null;
  const candidates = [
    env.CRAFT_ZIP_HELPER,
    env.CRAFT_RESOURCES_BASE && join(env.CRAFT_RESOURCES_BASE, 'resources', 'zip-helper', 'zip-helper.js'),
  ].filter((value): value is string => !!value);
  const helper = candidates.find(candidate => isAbsolute(candidate) && existsSync(candidate));
  return helper ? { bun, helper } : null;
}

export async function expandZipForSession(request: ZipIntakeRequest): Promise<ConfinedZipResult> {
  const name = basename(request.path || 'ZIP');
  const refuse = (detail: string, code: ZipRefusal['code']): ConfinedZipResult =>
    ({ ok: false, refusal: zipRefusal(name, detail, code) });
  if (request.settings?.enabled !== true) {
    return refuse('ZIP expansion is turned off for this workspace', 'disabled');
  }
  const workingDirectory = realOrUndefined(request.workingDirectory);
  if (!workingDirectory) return refuse('this session has no project folder to stage into', 'invalid');
  const input = realOrUndefined(request.path);
  if (!input || !lstatSync(input).isFile()) return refuse('the path is not an existing regular file', 'invalid');
  const attachments = realOrUndefined(request.attachmentsDir);
  if (!inside(workingDirectory, input) && !(attachments && inside(attachments, input))) {
    return refuse('only files in this session\'s attachments or its project folder can be expanded', 'invalid');
  }
  // Staged output is not re-expanded: each call would start fresh depth and byte budgets.
  if (inside(join(workingDirectory, ZIP_STAGING_DIR), input)) {
    return refuse('files already staged from a ZIP are not expanded again', 'invalid');
  }
  if (!request.runtime) return refuse('the ZIP helper is not installed in this build', 'confinement_unavailable');
  const stagingParent = join(workingDirectory, ZIP_STAGING_DIR);
  // Create one level at a time and refuse links, so nothing is created outside
  // the project folder even if `.vorno` or `zip-staging` is a link.
  let level = workingDirectory;
  for (const part of ZIP_STAGING_DIR.split(sep)) {
    level = join(level, part);
    try {
      const stat = lstatSync(level, { throwIfNoEntry: false });
      if (!stat) mkdirSync(level, { mode: 0o700 });
      else if (!stat.isDirectory()) return refuse(`${relative(workingDirectory, level)} in the project folder is a link or a file`, 'invalid');
    } catch (error) {
      return refuse(`staging folder could not be created (${(error as NodeJS.ErrnoException).code ?? 'error'})`, 'helper_failed');
    }
  }
  // A link at .vorno or zip-staging must not move staging out of the project folder.
  if (!inside(workingDirectory, realOrUndefined(stagingParent) ?? '')) {
    return refuse('the staging folder resolves outside the project folder', 'invalid');
  }
  const limits = request.settings.limits ?? {};
  const result = await runConfinedZipStaging({
    input, archiveName: name, stagingParent, runtime: request.runtime, limits, timeoutMs: request.timeoutMs, signal: request.signal,
  });
  // A shared-budget refusal carries the remaining bytes; report the configured limit.
  if (!result.ok && result.refusal.limit?.name === 'totalBytes') {
    let configured: number | undefined;
    try { configured = resolveZipStagingLimits(limits).totalBytes; } catch { /* already refused */ }
    if (configured) result.refusal = zipRefusal(name, result.refusal.detail.replace(/\(\d+ remaining\)/, `(${configured})`));
  }
  return result;
}
