/**
 * Native confinement tests: these run the built helper under the real OS
 * backend (Seatbelt on macOS, Landlock + seccomp on Linux). They do not mock
 * the sandbox. CI runs them on Linux; macOS runs them locally.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { buildZipHelper } from './build';
import { runConfinedZipStaging, zipConfinementAvailable, type ZipHelperRuntime } from './supervisor';

const native = zipConfinementAvailable();
const nativeTest = native ? test : test.skip;
let root: string;
let runtime: ZipHelperRuntime;
let probe: ZipHelperRuntime;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'zip-confined-'));
  const helperDir = join(root, 'helper');
  const probeDir = join(root, 'probe');
  mkdirSync(helperDir);
  mkdirSync(probeDir);
  runtime = { bun: process.execPath, helper: await buildZipHelper(helperDir) };
  probe = { bun: process.execPath, helper: await buildZipHelper(probeDir, join(import.meta.dir, '__fixtures__', 'escape-probe.ts')) };
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function project() {
  const dir = mkdtempSync(join(root, 'project-'));
  const parent = join(dir, '.staging');
  mkdirSync(parent, { mode: 0o700 });
  return { dir, parent };
}

const zip = (entries: Record<string, Uint8Array>) => Buffer.from(zipSync(entries, { level: 6 }));
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

nativeTest('three-file ZIP stages three files with a verified manifest', async () => {
  const { dir, parent } = project();
  const input = join(dir, 'packet.zip');
  writeFileSync(input, zip({ 'a.txt': strToU8('alpha'), 'dir/b.txt': strToU8('bravo'), 'c.bin': strToU8('') }));
  const before = readFileSync(input);
  const result = await runConfinedZipStaging({ input, archiveName: 'packet.zip', stagingParent: parent, runtime });
  if (!result.ok) throw new Error(result.refusal.message);
  expect(result.members.map(m => [m.originalPath, m.size, m.sha256])).toEqual([
    ['a.txt', 5, sha('alpha')], ['dir/b.txt', 5, sha('bravo')], ['c.bin', 0, sha('')],
  ]);
  expect(readdirSync(result.stagingPath).sort()).toEqual(['member-1', 'member-2', 'member-3']);
  expect(readFileSync(join(result.stagingPath, 'member-2'), 'utf8')).toBe('bravo');
  expect(readFileSync(input).equals(before)).toBe(true);
});

nativeTest('depth-three refusal names the file and limit and leaves no staging directory', async () => {
  const { dir, parent } = project();
  const input = join(dir, 'deep.zip');
  writeFileSync(input, zip({ 'child.zip': zip({ 'grandchild.zip': zip({ 'x.txt': strToU8('x') }) }) }));
  const before = readFileSync(input);
  const result = await runConfinedZipStaging({ input, archiveName: 'deep.zip', stagingParent: parent, runtime });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.refusal.code).toBe('limit');
  expect(result.refusal.limit).toEqual({ name: 'depth', value: 2 });
  expect(result.refusal.message).toContain('deep.zip');
  expect(result.refusal.message).toContain('grandchild.zip');
  expect(readdirSync(parent)).toEqual([]);
  expect(readFileSync(input).equals(before)).toBe(true);
});

nativeTest('file-size backstop and measured member cap both refuse without output', async () => {
  const { dir, parent } = project();
  const input = join(dir, 'big.zip');
  writeFileSync(input, zip({ 'big.txt': strToU8('x'.repeat(4096)) }));
  const result = await runConfinedZipStaging({ input, archiveName: 'big.zip', stagingParent: parent, runtime, limits: { memberBytes: 1024, ratio: 100 } });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.refusal.code).toBe('limit');
  expect(readdirSync(parent)).toEqual([]);
});

nativeTest('the confined process cannot read beside its input, write outside its stage, connect or spawn', async () => {
  const { dir, parent } = project();
  const sibling = join(dir, 'secret.txt');
  writeFileSync(sibling, 'secret');
  const server: Server = createServer(socket => socket.destroy());
  let accepted = 0;
  server.on('connection', () => { accepted += 1; });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  // Positive control: the listener is reachable from an unconfined process.
  await new Promise<void>((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port }, () => { socket.end(); resolve(); });
    socket.on('error', reject);
  });
  await Bun.sleep(20);
  expect(accepted).toBe(1);
  const input = join(dir, 'targets.json');
  writeFileSync(input, JSON.stringify({ input, sibling, port }));
  try {
    const result = await runConfinedZipStaging({ input, archiveName: 'targets.json', stagingParent: parent, runtime: probe });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const match = /probe (\{.*\})/.exec(result.refusal.detail);
    if (!match) throw new Error(result.refusal.detail);
    const report = JSON.parse(match[1]!) as Record<string, string>;
    console.log(`confinement probe (${process.platform}): ${JSON.stringify(report)}`);
    expect(report.writeInStage).toBe('allowed');
    expect(report.asyncWriteInStage).toBe('allowed');
    for (const key of ['readSibling', 'readSystem', 'writeOutside', 'asyncReadSibling', 'asyncReadSystem', 'asyncWriteOutside',
      'spawn', 'spawnSelf', 'signalParent', 'leaveGroup', 'tcp', 'udp'] as const) {
      expect([key, report[key]]).not.toEqual([key, 'allowed']);
    }
    // Linux confines after opening the input, so even the input path is closed.
    if (process.platform === 'linux') expect(report.reopenInput).toBe('EACCES');
    expect(accepted).toBe(1);
    expect(existsSync(join(dir, '.staging', 'escaped'))).toBe(false);
    expect(existsSync(join(dir, '.staging', 'escaped-async'))).toBe(false);
    expect(readdirSync(parent)).toEqual([]);
  } finally {
    server.close();
  }
});

nativeTest('a helper that never replies is killed at the time limit and its partial stage removed', async () => {
  const hangDir = join(root, 'hang');
  mkdirSync(hangDir);
  const hang = { bun: process.execPath, helper: await buildZipHelper(hangDir, join(import.meta.dir, '__fixtures__', 'hang.ts')) };
  const { dir, parent } = project();
  const input = join(dir, 'slow.zip');
  writeFileSync(input, 'x');
  const result = await runConfinedZipStaging({ input, archiveName: 'slow.zip', stagingParent: parent, runtime: hang, timeoutMs: 1500 });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.refusal.code).toBe('timeout');
  expect(readdirSync(parent)).toEqual([]);
});

nativeTest('stopping the turn ends the helper and removes the stage', async () => {
  const hangDir = join(root, 'hang-abort');
  mkdirSync(hangDir);
  const hang = { bun: process.execPath, helper: await buildZipHelper(hangDir, join(import.meta.dir, '__fixtures__', 'hang.ts')) };
  const { dir, parent } = project();
  const input = join(dir, 'slow.zip');
  writeFileSync(input, 'x');
  const abort = new AbortController();
  const started = Date.now();
  setTimeout(() => abort.abort(), 300);
  const result = await runConfinedZipStaging({ input, archiveName: 'slow.zip', stagingParent: parent, runtime: hang, timeoutMs: 30_000, signal: abort.signal });
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.refusal.code).toBe('cancelled');
  expect(readdirSync(parent)).toEqual([]);
});

nativeTest('a shared total-byte budget exhausted across members is refused as that limit', async () => {
  const { dir, parent } = project();
  const input = join(dir, 'budget.zip');
  writeFileSync(input, zip({ 'a.txt': strToU8('aaaa'), 'b.txt': strToU8('bbbb') }));
  const result = await runConfinedZipStaging({ input, archiveName: 'budget.zip', stagingParent: parent, runtime, limits: { totalBytes: 6 } });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.refusal.code).toBe('limit');
  expect(result.refusal.limit?.name).toBe('totalBytes');
  expect(readdirSync(parent)).toEqual([]);
});

nativeTest('a malformed helper reply is refused as a helper failure and the stage removed', async () => {
  const nullDir = join(root, 'null-reply');
  mkdirSync(nullDir);
  const bad = { bun: process.execPath, helper: await buildZipHelper(nullDir, join(import.meta.dir, '__fixtures__', 'null-reply.ts')) };
  const { dir, parent } = project();
  const input = join(dir, 'packet.zip');
  writeFileSync(input, zip({ 'a.txt': strToU8('alpha') }));
  const result = await runConfinedZipStaging({ input, archiveName: 'packet.zip', stagingParent: parent, runtime: bad });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.refusal.code).toBe('helper_failed');
  expect(readdirSync(parent)).toEqual([]);
});

test('setup failures return a typed refusal instead of throwing', async () => {
  const { dir } = project();
  const input = join(dir, 'packet.zip');
  writeFileSync(input, zip({ 'a.txt': strToU8('alpha') }));
  const result = await runConfinedZipStaging({ input, archiveName: 'packet.zip', stagingParent: join(dir, 'missing'), runtime });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.refusal.code).toBe('helper_failed');
});

test('without a sandbox backend the ZIP is not expanded and the person is told', async () => {
  const { dir, parent } = project();
  const input = join(dir, 'packet.zip');
  writeFileSync(input, zip({ 'a.txt': strToU8('alpha') }));
  const result = await runConfinedZipStaging({ input, archiveName: 'packet.zip', stagingParent: parent, runtime, platform: 'win32' });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.refusal.code).toBe('confinement_unavailable');
  expect(result.refusal.message).toContain('packet.zip');
  expect(result.refusal.message).toContain('no operating-system sandbox');
  expect(readdirSync(parent)).toEqual([]);
});

test('native confinement is required on macOS and Linux CI', () => {
  if (process.platform === 'darwin' || process.platform === 'linux') expect(native).toBe(true);
});
