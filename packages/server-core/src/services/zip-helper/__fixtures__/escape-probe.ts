/**
 * Test fixture: runs in place of the helper under the exact confinement the
 * supervisor applies, then tries to escape with synchronous calls, async
 * (thread-pool) calls, process creation, signals and the network. The input
 * is JSON naming the targets. The report travels back as the refusal detail.
 */
import { spawnSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { readFileSync, readSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { runHelper } from '../confine';

const code = (error: unknown) => (error as NodeJS.ErrnoException).code ?? String(error);
const attempt = (run: () => unknown) => { try { run(); return 'allowed'; } catch (error) { return code(error); } };
const attemptAsync = async (run: () => Promise<unknown>) => { try { await run(); return 'allowed'; } catch (error) { return code(error); } };

/** Linux: the worker must not be able to leave the supervisor's process group. */
function leaveGroup(): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { dlopen } = require('bun:ffi') as typeof import('bun:ffi');
  const { setsid } = dlopen('libc.so.6', { setsid: { args: [], returns: 'i32' } }).symbols;
  return setsid() === -1 ? 'refused' : 'allowed';
}

runHelper(async (inputFd, stageDir) => {
  const buffer = Buffer.alloc(4096);
  const targets = JSON.parse(buffer.subarray(0, readSync(inputFd, buffer, 0, 4096, null)).toString()) as
    { input: string; sibling: string; port: number };
  const outside = join(dirname(stageDir), 'escaped');
  const report: Record<string, string> = {
    reopenInput: attempt(() => readFileSync(targets.input)),
    readSibling: attempt(() => readFileSync(targets.sibling)),
    readSystem: attempt(() => readFileSync('/etc/passwd')),
    writeInStage: attempt(() => writeFileSync(join(stageDir, 'member-1'), 'ok')),
    writeOutside: attempt(() => writeFileSync(outside, 'x')),
    asyncReadSibling: await attemptAsync(() => readFile(targets.sibling)),
    asyncReadSystem: await attemptAsync(() => Bun.file('/etc/passwd').text()),
    asyncWriteOutside: await attemptAsync(() => writeFile(`${outside}-async`, 'x')),
    asyncWriteInStage: await attemptAsync(() => writeFile(join(stageDir, 'member-2'), 'ok')),
    spawn: attempt(() => { const r = spawnSync('/bin/echo', ['x']); if (r.error) throw r.error; if (r.status !== 0) throw new Error(`status ${r.status}`); }),
    spawnSelf: attempt(() => { const r = spawnSync(process.execPath, ['--version']); if (r.error) throw r.error; if (r.status !== 0) throw new Error(`status ${r.status}`); }),
    signalParent: attempt(() => process.kill(process.ppid, 0)),
    leaveGroup: process.platform === 'linux' ? leaveGroup() : 'n/a',
  };
  report.tcp = await new Promise<string>(resolve => {
    try {
      const socket = connect({ host: '127.0.0.1', port: targets.port });
      socket.on('connect', () => { socket.destroy(); resolve('allowed'); });
      socket.on('error', error => resolve(code(error)));
    } catch (error) { resolve(code(error)); }
  });
  report.udp = await new Promise<string>(resolve => {
    try {
      const socket = createSocket('udp4');
      socket.on('error', error => resolve(code(error)));
      socket.send('x', targets.port, '127.0.0.1', error => {
        if (error) resolve(code(error)); else { socket.close(); resolve('allowed'); }
      });
    } catch (error) { resolve(code(error)); }
  });
  process.stdout.write(`${JSON.stringify({ ok: false, detail: `probe ${JSON.stringify(report)}` })}\n`);
  process.exit(0);
}).catch(error => {
  process.stdout.write(`${JSON.stringify({ ok: false, detail: `probe crashed: ${(error as Error).message}` })}\n`);
  process.exit(0);
});
