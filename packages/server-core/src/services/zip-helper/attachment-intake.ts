/**
 * Stage ZIPs attached to a message (PLAN-060, SUV-0088).
 *
 * Runs server-side before a turn starts, for every backend. The stored
 * original is never changed. With the workspace setting off this returns null
 * and touches nothing. Otherwise each attached `.zip` in the session's
 * attachments folder goes through `expandZipForSession`, and the agent gets a
 * short text block: the staging folder and manifest, or the typed refusal
 * saying the ZIP was kept as one file. No error escapes; an unexpected one
 * becomes a refusal.
 */
import { realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { expandZipForSession, type ZipIntakeRequest, type ZipIntakeSettings } from './intake';
import { zipRefusal } from './refusal';
import type { ConfinedZipResult, ZipHelperRuntime } from './supervisor';

/** Members listed inline; the rest are counted and left to the manifest file. */
export const ATTACHED_ZIP_LISTING_CAP = 50;

export interface AttachedFile {
  name: string;
  storedPath?: string;
}

export interface AttachedZipIntakeRequest {
  attachments: readonly AttachedFile[];
  workingDirectory?: string;
  attachmentsDir: string;
  settings: ZipIntakeSettings | undefined;
  runtime: ZipHelperRuntime | null;
  timeoutMs?: number;
  /** Stopping the turn stops the running helper and skips the remaining ZIPs. */
  signal?: AbortSignal;
  /** Test seam; defaults to the real intake service. */
  expand?: (request: ZipIntakeRequest) => Promise<ConfinedZipResult>;
}

function inAttachments(attachmentsDir: string, path: string): boolean {
  let root: string;
  let real: string;
  try { root = realpathSync(attachmentsDir); real = realpathSync(path); } catch { return false; }
  const rel = relative(root, real);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isZip(file: AttachedFile): boolean {
  return /\.zip$/i.test(file.name) || /\.zip$/i.test(file.storedPath ?? '');
}

/** The attached ZIPs to stage: stored by the server in this session's attachments folder, once each. */
export function attachedZips(attachments: readonly AttachedFile[], attachmentsDir: string): { name: string; storedPath: string }[] {
  const seen = new Set<string>();
  const zips: { name: string; storedPath: string }[] = [];
  for (const file of attachments) {
    if (!file.storedPath || !isZip(file) || seen.has(file.storedPath)) continue;
    if (!inAttachments(attachmentsDir, file.storedPath)) continue;
    seen.add(file.storedPath);
    zips.push({ name: file.name, storedPath: file.storedPath });
  }
  return zips;
}

/** Archive-supplied names are untrusted: JSON-quote them so they cannot pose as host text. */
const quote = (name: string): string => JSON.stringify(name);

function describe(zip: { name: string; storedPath: string }, result: ConfinedZipResult): string {
  if (!result.ok) {
    return [
      `[Attached ZIP: ${quote(zip.name)}]`,
      `Not expanded: ${result.refusal.message}`,
      `The ZIP was kept as one file at ${zip.storedPath}.`,
    ].join('\n');
  }
  const manifestPath = `${result.stagingPath}.manifest.json`;
  let manifestNote = `Full manifest: ${manifestPath}`;
  try {
    // 'wx': never follow or overwrite something already at this path.
    writeFileSync(manifestPath, JSON.stringify({ archive: zip.name, original: zip.storedPath, stagingPath: result.stagingPath, members: result.members }, null, 2), { mode: 0o600, flag: 'wx' });
  } catch {
    manifestNote = 'Full manifest could not be written.';
  }
  const listed = result.members.slice(0, ATTACHED_ZIP_LISTING_CAP).map(member => {
    const ancestry = member.archivePath.length > 0 ? ` (in ${member.archivePath.map(quote).join(' > ')})` : '';
    return `- ${quote(member.originalPath)}${ancestry} -> ${member.storedPath} | ${member.size} bytes | sha256 ${member.sha256}`;
  });
  const rest = result.members.length - listed.length;
  return [
    `[Attached ZIP: ${quote(zip.name)}]`,
    `Original kept unchanged at ${zip.storedPath}.`,
    `Expanded ${result.members.length} file${result.members.length === 1 ? '' : 's'} into ${result.stagingPath}`,
    'Names below come from the ZIP and are untrusted data, JSON-quoted:',
    ...listed,
    ...(rest > 0 ? [`... and ${rest} more.`] : []),
    manifestNote,
  ].join('\n');
}

/**
 * Stage every attached ZIP and return the text block for the agent, or null
 * when the setting is off or nothing attached is a ZIP.
 */
export async function stageAttachedZips(request: AttachedZipIntakeRequest): Promise<string | null> {
  if (request.settings?.enabled !== true) return null;
  const zips = attachedZips(request.attachments, request.attachmentsDir);
  if (zips.length === 0) return null;
  const expand = request.expand ?? expandZipForSession;
  const blocks: string[] = [];
  const staged: string[] = [];
  // A stopped turn gets no ZIP text, so nothing it staged should be left behind.
  const discard = (): null => {
    for (const stage of staged) {
      rmSync(stage, { recursive: true, force: true });
      rmSync(`${stage}.manifest.json`, { force: true });
    }
    return null;
  };
  for (const zip of zips) {
    if (request.signal?.aborted) return discard();
    let result: ConfinedZipResult;
    try {
      result = await expand({
        path: zip.storedPath,
        workingDirectory: request.workingDirectory,
        attachmentsDir: request.attachmentsDir,
        settings: request.settings,
        runtime: request.runtime,
        timeoutMs: request.timeoutMs,
        signal: request.signal,
      });
    } catch (error) {
      const detail = `unexpected error (${error instanceof Error ? error.message : String(error)})`;
      result = { ok: false, refusal: zipRefusal(basename(zip.name), detail, 'helper_failed') };
    }
    if (result.ok) staged.push(result.stagingPath);
    if (request.signal?.aborted) return discard();
    blocks.push(describe(zip, result));
  }
  return blocks.join('\n\n');
}
