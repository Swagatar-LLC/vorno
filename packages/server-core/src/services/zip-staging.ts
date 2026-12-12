import { closeSync, mkdtempSync, openSync, readSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { decodeZipMember } from './zip-member-decode';
import { preflightZip } from './zip-preflight';

const ceilings = {
  inputBytes: 200_000_000,
  memberBytes: 200_000_000,
  totalBytes: 5 * 1024 ** 3,
  members: 10_000,
  ratio: 100,
};
export type ZipStagingLimits = Record<keyof typeof ceilings, number>;
export const zipStagingCeilings: Readonly<ZipStagingLimits> = ceilings;
const maxDepth = 2;

export interface StagedMember {
  originalPath: string;
  archivePath: string[];
  storedPath: string;
  size: number;
  sha256: string;
}

function readExact(fd: number, bytes: Buffer) {
  for (let offset = 0; offset < bytes.length;) {
    const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (!n) throw new Error('incomplete staged ZIP read');
    offset += n;
  }
  return bytes;
}

function writeAll(fd: number, bytes: Uint8Array) {
  for (let offset = 0; offset < bytes.length;) {
    const n = writeSync(fd, bytes, offset, bytes.length - offset);
    if (!n) throw new Error('incomplete staged ZIP write');
    offset += n;
  }
}

function hasZipSignature(prefix: Buffer) {
  if (prefix.length < 4) return false;
  return [0x04034b50, 0x06054b50, 0x08074b50].includes(prefix.readUInt32LE());
}

/**
 * Internal helper candidate, not a confinement boundary or production entry point.
 * Caller must supply a trusted private parent and collect input with an upstream
 * acquisition cap. Only the returned directory is complete; its cleanup transfers
 * to the caller on success. Process termination requires supervisor cleanup.
 */
export async function stageZip(
  input: Buffer,
  privateParent: string,
  overrides: Partial<ZipStagingLimits> = {},
): Promise<{ stagingPath: string; members: StagedMember[] }> {
  const limits = resolveZipStagingLimits(overrides);
  checkZipInputSize(input.length, limits);
  const stagingPath = mkdtempSync(join(privateParent, 'zip-stage-'));
  try {
    return { stagingPath, members: await stageZipInto(input, stagingPath, limits) };
  } catch (error) {
    try {
      rmSync(stagingPath, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'ZIP staging failed and cleanup did not complete');
    }
    throw error;
  }
}

export function resolveZipStagingLimits(overrides: Partial<ZipStagingLimits> = {}): ZipStagingLimits {
  const limits = { ...ceilings, ...overrides };
  for (const key of Object.keys(ceilings) as (keyof ZipStagingLimits)[]) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1 || limits[key] > ceilings[key]) {
      throw new Error(`invalid ZIP staging limit (${key})`);
    }
  }
  return limits;
}

export function checkZipInputSize(size: number, limits: Pick<ZipStagingLimits, 'inputBytes'>) {
  if (size > limits.inputBytes) throw new Error(`ZIP input byte limit (${limits.inputBytes})`);
}

/**
 * Stage into an existing empty directory the caller owns. On refusal the
 * directory may hold partial output; the caller removes it.
 */
export async function stageZipInto(
  input: Buffer,
  stagingPath: string,
  limits: ZipStagingLimits,
): Promise<StagedMember[]> {
  const checkInput = (size: number) => checkZipInputSize(size, limits);
  checkInput(input.length);
  const outer = Buffer.from(input);
  const members: StagedMember[] = [];
  let remainingMembers = limits.members;
  let remainingBytes = limits.totalBytes;

  async function stageArchive(zip: Buffer, archivePath: string[]) {
    const entries = (() => {
      try {
        return preflightZip(zip, remainingMembers);
      } catch (error) {
        throw new Error(`${archivePath.length ? JSON.stringify(archivePath) : 'Outer ZIP'}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    })();
    remainingMembers -= entries.length;
    for (const entry of entries) {
      if (entry.directory) continue;
      const storedPath = `member-${members.length + 1}`;
      const target = join(stagingPath, storedPath);
      const fd = openSync(target, 'wx+', 0o600);
      let nested: Buffer | undefined;
      try {
        const measured = await decodeZipMember(zip, entry, {
          memberBytes: limits.memberBytes,
          remainingTotalBytes: remainingBytes,
          ratio: limits.ratio,
        }, chunk => { writeAll(fd, chunk); return undefined; });
        remainingBytes -= measured.size;
        if (/\.zip$/i.test(entry.name) || hasZipSignature(readExact(fd, Buffer.alloc(Math.min(measured.size, 4))))) {
          if (archivePath.length + 1 >= maxDepth) throw new Error(`ZIP depth limit (${maxDepth})`);
          checkInput(measured.size);
          nested = readExact(fd, Buffer.allocUnsafe(measured.size));
        } else {
          members.push({ originalPath: entry.name, archivePath, storedPath, ...measured });
        }
      } catch (error) {
        // Decoder errors already carry the leaf name; stage errors need context too.
        throw new Error(`${JSON.stringify([...archivePath, entry.name])}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      } finally {
        closeSync(fd);
      }
      if (nested) {
        unlinkSync(target);
        await stageArchive(nested, [...archivePath, entry.name]);
      }
    }
  }

  await stageArchive(outer, []);
  return members;
}
