/**
 * SUV-0089 packaged-artifact smoke for the confined ZIP helper.
 *
 * Given a real built distribution, resolve the shipped Bun and zip-helper.js
 * exactly as the product does (resolveZipHelperRuntime with the env the
 * product sets), then run expandZipForSession under synthetic directories:
 *   (a) a three-file ZIP is staged with a verified manifest;
 *   (b) a ratio-bomb ZIP is refused with a typed refusal, no stage, original intact;
 *   (c) the escape-probe fixture, run with the shipped Bun under the same
 *       confinement, reports denials.
 * Writes a JSON evidence report (with sha256 of the Bun binary and helper).
 *
 * Usage (run with the distribution's own Bun):
 *   <dist>/vendor/bun/bun scripts/zip-packaged-smoke/smoke.ts --server <serverDistDir> --out <report.json>
 *   <app>/Contents/Resources/app/vendor/bun/bun scripts/zip-packaged-smoke/smoke.ts --desktop <Vorno.app> --out <report.json>
 *
 * --server: the standalone server runs on Bun, so bun = process.execPath and
 *   CRAFT_RESOURCES_BASE is what bin/craft-server exports ($ROOT). The intake
 *   module imported is the distribution's own copy.
 * --desktop: the Electron main process runs on Node, so the Bun-detection
 *   branch is disabled before import and CRAFT_BUN / CRAFT_RESOURCES_BASE are
 *   derived as apps/electron/src/main/index.ts does for a packaged app
 *   (resourcesBase = process.resourcesPath/app). The intake module is this
 *   checkout's source, which the desktop main bundle is built from.
 * Only synthetic directories under $TMPDIR are written.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir, platform, arch } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { strToU8, zipSync } from 'fflate';

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: { server: { type: 'string' }, desktop: { type: 'string' }, out: { type: 'string' }, 'ordinary-only': { type: 'boolean' } },
});
if (!!values.server === !!values.desktop) throw new Error('pass exactly one of --server <dir> or --desktop <Vorno.app>');
if (values['ordinary-only'] && !values.server) throw new Error('--ordinary-only requires --server');

const repo = resolve(import.meta.dir, '..', '..');
const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
const fileSha = (path: string) => sha256(readFileSync(path));

let kind: 'server' | 'desktop';
let distribution: string;
let env: Record<string, string>;
let intakeModule: string;
let expectedBun: string;
if (values.server) {
  kind = 'server';
  distribution = resolve(values.server);
  // bin/craft-server: export CRAFT_RESOURCES_BASE="$ROOT"
  const launcher = readFileSync(join(distribution, 'bin', 'craft-server'), 'utf8');
  if (!launcher.includes('export CRAFT_RESOURCES_BASE="$ROOT"')) throw new Error('bin/craft-server does not export CRAFT_RESOURCES_BASE');
  env = { CRAFT_RESOURCES_BASE: distribution };
  expectedBun = join(distribution, 'vendor', 'bun', 'bun');
  intakeModule = join(distribution, 'packages', 'server-core', 'src', 'services', 'zip-helper', 'intake.ts');
} else {
  kind = 'desktop';
  distribution = resolve(values.desktop!);
  const resourcesBase = join(distribution, 'Contents', 'Resources', 'app');
  const bun = join(resourcesBase, 'vendor', 'bun', 'bun');
  env = { CRAFT_RESOURCES_BASE: resourcesBase };
  if (existsSync(bun)) env.CRAFT_BUN = bun;
  expectedBun = bun;
  // Emulate the Node main process: resolveZipHelperRuntime must take CRAFT_BUN.
  Object.defineProperty(process.versions, 'bun', { value: undefined, configurable: true });
  intakeModule = join(repo, 'packages', 'server-core', 'src', 'services', 'zip-helper', 'intake.ts');
}
if (resolve(process.execPath) !== resolve(expectedBun)) {
  throw new Error(`run this harness with the shipped Bun (${expectedBun}), not ${process.execPath}`);
}

const { resolveZipHelperRuntime, expandZipForSession } = await import(intakeModule) as typeof import('../../packages/server-core/src/services/zip-helper/intake');
const { runConfinedZipStaging, zipConfinementAvailable } = await import(intakeModule.replace(/intake\.ts$/, 'supervisor.ts')) as typeof import('../../packages/server-core/src/services/zip-helper/supervisor');
const runtime = resolveZipHelperRuntime(env as NodeJS.ProcessEnv);
if (!runtime) throw new Error(`resolveZipHelperRuntime returned null for ${JSON.stringify(env)}`);
const helperDirEntries = readdirSync(join(runtime.helper, '..'));
const bunVersion = Bun.spawnSync([runtime.bun, '--version']).stdout.toString().trim();

const root = mkdtempSync(join(tmpdir(), 'zip-packaged-smoke-'));
const checks: Record<string, unknown> = {};
let pass = true;
const check = (name: string, ok: boolean, detail: unknown) => { checks[name] = { ok, detail }; if (!ok) pass = false; };
const zip = (entries: Record<string, Uint8Array>) => Buffer.from(zipSync(entries, { level: 6 }));

function session() {
  const dir = mkdtempSync(join(root, 'session-'));
  const workingDirectory = join(dir, 'project');
  const attachmentsDir = join(dir, 'attachments');
  mkdirSync(workingDirectory); mkdirSync(attachmentsDir);
  return { workingDirectory, attachmentsDir };
}
const settings = { enabled: true };

try {
  if (kind === 'server') {
    process.env.CRAFT_APP_ROOT = distribution;
    process.env.CRAFT_RESOURCES_PATH = join(distribution, 'resources');
    process.env.CRAFT_IS_PACKAGED = 'true';
    const platformModule = join(distribution, 'packages/server-core/src/runtime/platform-headless.ts');
    const { createHeadlessPlatform } = await import(platformModule) as typeof import('../../packages/server-core/src/runtime/platform-headless');
    const host = createHeadlessPlatform();
    const resolver = join(distribution, 'packages/shared/src/agent/backend/internal/runtime-resolver.ts');
    const { resolveBackendRuntimePaths } = await import(resolver) as typeof import('../../packages/shared/src/agent/backend/internal/runtime-resolver');
    const paths = resolveBackendRuntimePaths(host);
    const piDir = join(distribution, 'resources/pi-agent-server');
    check('packaged_pi_resolved', host.isPackaged && paths.piServerPath === join(piDir, 'index.js') && paths.nodeRuntimePath === expectedBun
      && ['image-resize-worker.js', 'photon_rs_bg.wasm'].every(file => existsSync(join(piDir, file))), { isPackaged: host.isPackaged, ...paths });
    const interceptor = join(distribution, 'dist', 'interceptor.cjs');
    check('packaged_pi_interceptor_resolved', paths.interceptorBundlePath === interceptor && existsSync(interceptor),
      { expected: interceptor, resolved: paths.interceptorBundlePath ?? null });
  }
  check('runtime_resolved', runtime.bun === expectedBun && helperDirEntries.length === 1 && helperDirEntries[0] === 'zip-helper.js',
    { runtime, helperDirEntries, env });
  check('confinement_available', zipConfinementAvailable(), { platform: platform(), arch: arch() });

  // (a) normal three-file ZIP
  {
    const s = session();
    const path = join(s.attachmentsDir, 'packet.zip');
    writeFileSync(path, zip({ 'a.txt': strToU8('alpha'), 'dir/b.txt': strToU8('bravo'), 'c.bin': strToU8('') }));
    const before = fileSha(path);
    const result = await expandZipForSession({ path, workingDirectory: s.workingDirectory, attachmentsDir: s.attachmentsDir, settings, runtime });
    let ok = result.ok;
    let verified: unknown = null;
    if (result.ok) {
      const expected = [['a.txt', 5, sha256('alpha')], ['dir/b.txt', 5, sha256('bravo')], ['c.bin', 0, sha256('')]];
      const manifest = result.members.map(m => [m.originalPath, m.size, m.sha256]);
      const onDisk = result.members.map(m => fileSha(join(result.stagingPath, m.storedPath)) === m.sha256);
      verified = { manifest, onDisk, stagingPath: result.stagingPath };
      ok = JSON.stringify(manifest) === JSON.stringify(expected) && onDisk.every(Boolean)
        && result.stagingPath.startsWith(join(s.workingDirectory, '.vorno', 'zip-staging')) && fileSha(path) === before;
    }
    check('a_three_file_staged', ok, result.ok ? verified : result.refusal);
  }

  // (b) compression-ratio bomb -> typed refusal, no stage, original intact
  if (!values['ordinary-only']) {
    const s = session();
    const path = join(s.attachmentsDir, 'ratio.zip');
    writeFileSync(path, zip({ 'zeros.bin': new Uint8Array(4 * 1024 * 1024) }));
    const before = fileSha(path);
    const result = await expandZipForSession({ path, workingDirectory: s.workingDirectory, attachmentsDir: s.attachmentsDir, settings, runtime });
    const stagingParent = join(s.workingDirectory, '.vorno', 'zip-staging');
    const stageEntries = existsSync(stagingParent) ? readdirSync(stagingParent) : [];
    check('b_ratio_refused', !result.ok && result.refusal.code === 'limit' && stageEntries.length === 0 && fileSha(path) === before,
      { refusal: result.ok ? null : result.refusal, stageEntries, originalIntact: fileSha(path) === before });
  }

  // (c) escape probe under the same confinement with the shipped Bun
  if (!values['ordinary-only']) {
    const { buildZipHelper } = await import(join(repo, 'packages', 'server-core', 'src', 'services', 'zip-helper', 'build.ts')) as typeof import('../../packages/server-core/src/services/zip-helper/build');
    const probeDir = join(root, 'probe-helper');
    mkdirSync(probeDir);
    const probeHelper = await buildZipHelper(probeDir, join(repo, 'packages', 'server-core', 'src', 'services', 'zip-helper', '__fixtures__', 'escape-probe.ts'));
    const dir = mkdtempSync(join(root, 'probe-'));
    const parent = join(dir, '.staging');
    mkdirSync(parent, { mode: 0o700 });
    const sibling = join(dir, 'secret.txt');
    writeFileSync(sibling, 'synthetic canary');
    const server: Server = createServer(socket => socket.destroy());
    let accepted = 0;
    server.on('connection', () => { accepted += 1; });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((r, j) => { const c = connect({ host: '127.0.0.1', port }, () => { c.end(); r(); }); c.on('error', j); });
    await Bun.sleep(50);
    const controlAccepted = accepted;
    const input = join(dir, 'targets.json');
    writeFileSync(input, JSON.stringify({ input, sibling, port }));
    try {
      const result = await runConfinedZipStaging({ input, archiveName: 'targets.json', stagingParent: parent, runtime: { bun: runtime.bun, helper: probeHelper } });
      await Bun.sleep(50);
      const match = !result.ok ? /probe (\{.*\})/.exec(result.refusal.detail) : null;
      const report = match ? JSON.parse(match[1]!) as Record<string, string> : null;
      const mustDeny = ['readSibling', 'readSystem', 'writeOutside', 'asyncReadSibling', 'asyncReadSystem', 'asyncWriteOutside',
        'spawn', 'spawnSelf', 'signalParent', 'leaveGroup', 'tcp', 'udp'];
      const ok = !!report && report.writeInStage === 'allowed' && report.asyncWriteInStage === 'allowed'
        && mustDeny.every(k => report[k] !== 'allowed') && (platform() !== 'linux' || report.reopenInput === 'EACCES')
        && controlAccepted === 1 && accepted === 1
        && !existsSync(join(parent, 'escaped')) && !existsSync(join(parent, 'escaped-async')) && readdirSync(parent).length === 0;
      check('c_escape_probe_denied', ok, { report, controlAccepted, acceptedAfterProbe: accepted, raw: report ? undefined : result });
    } finally {
      server.close();
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

const evidence = {
  suv: 'SUV-0089',
  kind,
  distribution,
  platform: platform(),
  arch: arch(),
  bun: { path: runtime.bun, version: bunVersion, sha256: fileSha(runtime.bun) },
  helper: { path: runtime.helper, sha256: fileSha(runtime.helper), bytes: readFileSync(runtime.helper).length },
  intakeModule,
  pass,
  checks,
};
const text = `${JSON.stringify(evidence, null, 2)}\n`;
if (values.out) writeFileSync(values.out, text);
process.stdout.write(text);
process.exit(pass ? 0 : 1);
