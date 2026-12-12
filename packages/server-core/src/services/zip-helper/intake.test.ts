import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { buildZipHelper } from './build';
import { expandZipForSession, resolveZipHelperRuntime, ZIP_STAGING_DIR } from './intake';
import { zipConfinementAvailable, type ZipHelperRuntime } from './supervisor';

const nativeTest = zipConfinementAvailable() ? test : test.skip;
let root: string;
let runtime: ZipHelperRuntime;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'zip-intake-'));
  mkdirSync(join(root, 'helper'));
  runtime = { bun: process.execPath, helper: await buildZipHelper(join(root, 'helper')) };
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function session() {
  const base = mkdtempSync(join(root, 'session-'));
  const project = join(base, 'project');
  const attachments = join(base, 'attachments');
  mkdirSync(project);
  mkdirSync(attachments);
  const packet = join(attachments, 'packet.zip');
  writeFileSync(packet, zipSync({ 'a.txt': strToU8('alpha'), 'b/b.txt': strToU8('bravo'), 'c.txt': strToU8('charlie') }));
  return { base, project, attachments, packet };
}

test('with the setting off, nothing is expanded or created', async () => {
  const s = session();
  const result = await expandZipForSession({ path: s.packet, workingDirectory: s.project, attachmentsDir: s.attachments, settings: undefined, runtime });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.refusal.code).toBe('disabled');
  expect(existsSync(join(s.project, '.vorno'))).toBe(false);
});

test('paths outside the attachments and project folders are refused', async () => {
  const s = session();
  const outside = join(s.base, 'elsewhere.zip');
  writeFileSync(outside, readFileSync(s.packet));
  const result = await expandZipForSession({ path: outside, workingDirectory: s.project, attachmentsDir: s.attachments, settings: { enabled: true }, runtime });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.refusal.message).toContain('attachments or its project folder');
});

test('a session without a project folder is refused', async () => {
  const s = session();
  const result = await expandZipForSession({ path: s.packet, attachmentsDir: s.attachments, settings: { enabled: true }, runtime });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.refusal.message).toContain('no project folder');
});

test('a build without the helper refuses as unavailable', async () => {
  const s = session();
  const result = await expandZipForSession({ path: s.packet, workingDirectory: s.project, attachmentsDir: s.attachments, settings: { enabled: true }, runtime: null });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.refusal.code).toBe('confinement_unavailable');
});

nativeTest('an attached three-file ZIP stages beneath the project folder', async () => {
  const s = session();
  const before = readFileSync(s.packet);
  const result = await expandZipForSession({ path: s.packet, workingDirectory: s.project, attachmentsDir: s.attachments, settings: { enabled: true }, runtime });
  if (!result.ok) throw new Error(result.refusal.message);
  expect(result.stagingPath.startsWith(join(s.project, ZIP_STAGING_DIR))).toBe(true);
  expect(result.members.map(m => m.originalPath)).toEqual(['a.txt', 'b/b.txt', 'c.txt']);
  expect(readFileSync(s.packet).equals(before)).toBe(true);
});

nativeTest('a total-byte refusal reports the configured limit and leaves no stage', async () => {
  const s = session();
  const result = await expandZipForSession({ path: s.packet, workingDirectory: s.project, attachmentsDir: s.attachments, settings: { enabled: true, limits: { totalBytes: 8 } }, runtime });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.refusal.limit).toEqual({ name: 'totalBytes', value: 8 });
  expect(result.refusal.message).toContain('packet.zip');
  expect(readdirSync(join(s.project, ZIP_STAGING_DIR))).toEqual([]);
});

test('a linked .vorno is refused before anything is created outside the project', async () => {
  const s = session();
  const outside = join(s.base, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(s.project, '.vorno'));
  const result = await expandZipForSession({ path: s.packet, workingDirectory: s.project, attachmentsDir: s.attachments, settings: { enabled: true }, runtime });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.refusal.message).toContain('link or a file');
  expect(readdirSync(outside)).toEqual([]);
});

test('a link inside an allowed folder that points outside is refused', async () => {
  const s = session();
  const outside = join(s.base, 'elsewhere.zip');
  writeFileSync(outside, readFileSync(s.packet));
  const link = join(s.attachments, 'linked.zip');
  symlinkSync(outside, link);
  const result = await expandZipForSession({ path: link, workingDirectory: s.project, attachmentsDir: s.attachments, settings: { enabled: true }, runtime });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.refusal.message).toContain('attachments or its project folder');
});

test('a workspace cap above the ceiling is refused, not applied', async () => {
  const s = session();
  const result = await expandZipForSession({ path: s.packet, workingDirectory: s.project, attachmentsDir: s.attachments, settings: { enabled: true, limits: { members: 10_001 } }, runtime });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.refusal.detail).toContain('invalid ZIP staging limit (members)');
});

nativeTest('files already staged are not expanded again', async () => {
  const s = session();
  const staged = join(s.project, ZIP_STAGING_DIR, 'zip-old');
  mkdirSync(staged, { recursive: true });
  const again = join(staged, 'member-1');
  writeFileSync(again, readFileSync(s.packet));
  const result = await expandZipForSession({ path: again, workingDirectory: s.project, attachmentsDir: s.attachments, settings: { enabled: true }, runtime });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.refusal.message).toContain('not expanded again');
});

test('the helper runtime resolves from the packaged layout or the override, never from PATH', () => {
  const base = mkdtempSync(join(root, 'resources-'));
  const helperDir = join(base, 'resources', 'zip-helper');
  mkdirSync(helperDir, { recursive: true });
  writeFileSync(join(helperDir, 'zip-helper.js'), '');
  expect(resolveZipHelperRuntime({ CRAFT_RESOURCES_BASE: base })).toEqual({ bun: process.execPath, helper: join(helperDir, 'zip-helper.js') });
  expect(resolveZipHelperRuntime({ CRAFT_ZIP_HELPER: 'zip-helper.js' })).toBeNull();
  expect(resolveZipHelperRuntime({})).toBeNull();
});
