import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import * as staging from './zip-staging';

const text = strToU8;
const zip = (entries: Record<string, Uint8Array>) => Buffer.from(zipSync(entries, { level: 0 }));
const inner = Buffer.from(zipSync({ 'records/a.txt': text('alpha') }, { level: 6 }));
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

async function withParent(run: (parent: string) => Promise<void>) {
  const parent = mkdtempSync(join(tmpdir(), 'zip-staging-test-'));
  try { await run(parent); } finally { rmSync(parent, { recursive: true, force: true }); }
}

test('stages three leaf files with exact bytes and ancestry, not their ZIP container', () => withParent(async parent => {
  expect(typeof staging.stageZip).toBe('function');
  const input = zip({ 'a.txt': text('outside'), 'records.zip': inner, 'different/a.txt': text('') });
  const { stagingPath, members } = await staging.stageZip(input, parent);
  const expected = [ ['a.txt', [], 'outside'], ['records/a.txt', ['records.zip'], 'alpha'], ['different/a.txt', [], ''] ] as const;
  expect(members).toHaveLength(expected.length);
  for (const [i, [originalPath, archivePath, content]] of expected.entries()) {
    const member = members[i];
    expect(member).toEqual({ originalPath, archivePath: [...archivePath], storedPath: `member-${i + 1}`, size: Buffer.byteLength(content), sha256: sha256(content) });
    expect(readFileSync(join(stagingPath, member.storedPath), 'utf8')).toBe(content);
    expect(statSync(join(stagingPath, member.storedPath)).mode & 0o777).toBe(0o600);
  }
  expect(statSync(stagingPath).mode & 0o777).toBe(0o700);
  expect(readdirSync(stagingPath).sort()).toEqual(['member-1', 'member-2', 'member-3']);
}));

test('recognizes a nested ZIP by signature without relying on the filename', () => withParent(async parent => {
  const { members } = await staging.stageZip(zip({ 'records.dat': inner }), parent);
  expect(members.map(member => member.archivePath)).toEqual([['records.dat']]);
}));

test('depth-three refusal removes already staged files and leaves source bytes unchanged', () => withParent(async parent => {
  const input = zip({ 'first.txt': text('first'), 'outer-child.zip': zip({ 'last.zip': inner }) });
  const original = Buffer.from(input);
  await expect(staging.stageZip(input, parent)).rejects.toThrow(/outer-child\.zip.*last\.zip.*depth limit/);
  expect(readdirSync(parent)).toEqual([]);
  expect(input.equals(original)).toBe(true);
}));

test('shared record and measured byte budgets charge ancestors, directories and leaf bytes', () => withParent(async parent => {
  const input = zip({ 'dir/': text(''), 'first.txt': text('x'), 'records.zip': inner });
  await expect(staging.stageZip(input, parent, { members: 3 })).rejects.toThrow(/records\.zip.*count limit/);
  await expect(staging.stageZip(input, parent, { totalBytes: inner.length + 1 })).rejects.toThrow(/records\.zip.*records\/a\.txt.*total byte limit/);
  expect(readdirSync(parent)).toEqual([]);
  const result = await staging.stageZip(input, parent, { members: 4, totalBytes: inner.length + 6 });
  expect(result.members).toHaveLength(2);
}));

test('compressed input, per-member and ratio caps refuse without leaving output', () => withParent(async parent => {
  const input = zip({ 'a.txt': text('alpha') });
  await expect(staging.stageZip(input, parent, { inputBytes: input.length - 1 })).rejects.toThrow(/input byte limit/);
  await expect(staging.stageZip(input, parent, { memberBytes: 4 })).rejects.toThrow(/a\.txt.*member byte limit/);
  const deflated = Buffer.from(zipSync({ 'ordinary.txt': text('Line of repeated text.\n'.repeat(16)) }, { level: 6 }));
  await expect(staging.stageZip(deflated, parent, { ratio: 2 })).rejects.toThrow(/ordinary\.txt.*ratio limit/);
  expect(readdirSync(parent)).toEqual([]);
}));
