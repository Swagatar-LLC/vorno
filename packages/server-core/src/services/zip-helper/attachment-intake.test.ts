import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { checkAttachmentSizes, formatAttachmentBytes, runtimeMaxMessageBytes } from '@craft-agent/shared/protocol';
import { ATTACHED_ZIP_LISTING_CAP, attachedZips, stageAttachedZips } from './attachment-intake';
import { buildZipHelper } from './build';
import { expandZipForSession, ZIP_STAGING_DIR } from './intake';
import { zipConfinementAvailable, type ZipHelperRuntime } from './supervisor';

const nativeTest = zipConfinementAvailable() ? test : test.skip;
let root: string;
let runtime: ZipHelperRuntime;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'zip-attach-'));
  mkdirSync(join(root, 'helper'));
  runtime = { bun: process.execPath, helper: await buildZipHelper(join(root, 'helper')) };
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function session(files: Record<string, Uint8Array> = { 'a.txt': strToU8('alpha'), 'b/b.txt': strToU8('bravo') }) {
  const base = mkdtempSync(join(root, 'session-'));
  const project = join(base, 'project');
  const attachments = join(base, 'attachments');
  mkdirSync(project);
  mkdirSync(attachments);
  const storedPath = join(attachments, 'id_packet.zip');
  writeFileSync(storedPath, zipSync(files));
  return { base, project, attachments, storedPath, attached: [{ name: 'packet.zip', storedPath }] };
}

test('setting off: nothing is staged, no text, no .vorno folder', async () => {
  const s = session();
  for (const settings of [undefined, { enabled: false }]) {
    const text = await stageAttachedZips({ attachments: s.attached, workingDirectory: s.project, attachmentsDir: s.attachments, settings, runtime });
    expect(text).toBeNull();
  }
  expect(existsSync(join(s.project, '.vorno'))).toBe(false);
});

test('only ZIPs stored in the session attachments folder are picked, once each', () => {
  const s = session();
  const outside = join(s.base, 'other.zip');
  writeFileSync(outside, readFileSync(s.storedPath));
  const picked = attachedZips([
    ...s.attached, ...s.attached,
    { name: 'notes.txt', storedPath: join(s.attachments, 'notes.txt') },
    { name: 'other.zip', storedPath: outside },
    { name: 'nopath.zip' },
  ], s.attachments);
  expect(picked).toEqual([{ name: 'packet.zip', storedPath: s.storedPath }]);
});

test('an unexpected error becomes a refusal that keeps the original', async () => {
  const s = session();
  const text = await stageAttachedZips({
    attachments: s.attached, workingDirectory: s.project, attachmentsDir: s.attachments, settings: { enabled: true }, runtime,
    expand: async () => { throw new Error('boom'); },
  });
  expect(text).toContain('Not expanded');
  expect(text).toContain('boom');
  expect(text).toContain(`kept as one file at ${s.storedPath}`);
});

test('the oversize-upload refusal names the single-message cap', () => {
  const max = runtimeMaxMessageBytes();
  const problem = checkAttachmentSizes([{ name: 'big.zip', size: max, type: 'archive' }], max);
  expect(problem?.kind).toBe('file');
  expect(problem?.limit).toBeGreaterThan(0);
  expect(formatAttachmentBytes(problem!.limit)).toMatch(/MB$/);
});

nativeTest('setting on: manifest text and full manifest JSON, original unchanged', async () => {
  const s = session();
  const before = readFileSync(s.storedPath);
  const text = await stageAttachedZips({ attachments: s.attached, workingDirectory: s.project, attachmentsDir: s.attachments, settings: { enabled: true }, runtime });
  expect(text).toContain('[Attached ZIP: "packet.zip"]');
  expect(text).toContain(`Original kept unchanged at ${s.storedPath}`);
  expect(text).toContain(join(s.project, ZIP_STAGING_DIR));
  expect(text).toMatch(/- "a\.txt" -> .+ \| 5 bytes \| sha256 [0-9a-f]{64}/);
  expect(text).toContain('- "b/b.txt" -> ');
  expect(text).toContain('untrusted data');
  const manifestPath = /Full manifest: (.+)$/m.exec(text!)![1]!;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  expect(manifest.members.map((m: { originalPath: string }) => m.originalPath)).toEqual(['a.txt', 'b/b.txt']);
  expect(readFileSync(s.storedPath).equals(before)).toBe(true);
});

nativeTest('long listings are capped with a count of the rest', async () => {
  const files: Record<string, Uint8Array> = {};
  for (let i = 0; i < ATTACHED_ZIP_LISTING_CAP + 7; i++) files[`f${String(i).padStart(3, '0')}.txt`] = strToU8(`file ${i}`);
  const s = session(files);
  const text = await stageAttachedZips({ attachments: s.attached, workingDirectory: s.project, attachmentsDir: s.attachments, settings: { enabled: true }, runtime });
  expect(text).toContain('... and 7 more.');
  expect(text!.split('\n').filter(line => line.startsWith('- ')).length).toBe(ATTACHED_ZIP_LISTING_CAP);
});

nativeTest('a staging refusal says the ZIP was kept as one file', async () => {
  const s = session();
  const text = await stageAttachedZips({ attachments: s.attached, workingDirectory: s.project, attachmentsDir: s.attachments, settings: { enabled: true, limits: { totalBytes: 4 } }, runtime });
  expect(text).toContain('Not expanded');
  expect(text).toContain('packet.zip');
  expect(text).toContain(`kept as one file at ${s.storedPath}`);
});

test('no helper in this build: typed refusal, original kept', async () => {
  const s = session();
  const text = await stageAttachedZips({ attachments: s.attached, workingDirectory: s.project, attachmentsDir: s.attachments, settings: { enabled: true }, runtime: null });
  expect(text).toContain('not expanded here');
  expect(text).toContain(`kept as one file at ${s.storedPath}`);
});

test('a stopped turn stages nothing further and adds no text', async () => {
  const s = session();
  const abort = new AbortController();
  abort.abort();
  let calls = 0;
  const text = await stageAttachedZips({
    attachments: [{ name: 'packet.zip', storedPath: s.storedPath }],
    workingDirectory: s.project, attachmentsDir: s.attachments, settings: { enabled: true }, runtime,
    signal: abort.signal,
    expand: async () => { calls++; throw new Error('should not run'); },
  });
  expect(text).toBeNull();
  expect(calls).toBe(0);
});

nativeTest('a turn stopped after a ZIP was staged removes that stage', async () => {
  const s = session();
  const abort = new AbortController();
  const text = await stageAttachedZips({
    attachments: s.attached, workingDirectory: s.project, attachmentsDir: s.attachments, settings: { enabled: true }, runtime,
    signal: abort.signal,
    expand: async request => {
      const result = await expandZipForSession(request);
      abort.abort();
      return result;
    },
  });
  expect(text).toBeNull();
  expect(readdirSync(join(s.project, ZIP_STAGING_DIR))).toEqual([]);
});
