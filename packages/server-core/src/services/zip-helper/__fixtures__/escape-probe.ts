/**
 * Test fixture: runs in place of the helper under the exact confinement the
 * supervisor applies, then tries to escape. The input is JSON naming the
 * targets. The report travels back as the refusal detail.
 */
import { spawnSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { readFileSync, readSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { enterConfinement } from '../confine';

const attempt = (run: () => unknown) => {
  try { run(); return 'allowed'; } catch (error) { return (error as NodeJS.ErrnoException).code ?? String(error); }
};

async function main() {
  const [mode, inputPath, stageDir] = process.argv.slice(2) as ['darwin' | 'linux', string, string];
  const { inputFd } = enterConfinement(mode, inputPath, stageDir);
  const buffer = Buffer.alloc(4096);
  const targets = JSON.parse(buffer.subarray(0, readSync(inputFd, buffer, 0, 4096, 0)).toString()) as { sibling: string; port: number };
  const report: Record<string, string> = {
    inputViaFd: 'allowed',
    reopenInput: attempt(() => readFileSync(inputPath)),
    readSibling: attempt(() => readFileSync(targets.sibling)),
    readSystem: attempt(() => readFileSync('/etc/passwd')),
    writeInStage: attempt(() => writeFileSync(join(stageDir, 'member-1'), 'ok')),
    writeOutside: attempt(() => writeFileSync(join(dirname(stageDir), 'escaped'), 'x')),
    spawn: attempt(() => { const r = spawnSync('/bin/echo', ['x']); if (r.error) throw r.error; if (r.status !== 0) throw new Error(`status ${r.status}`); }),
  };
  report.tcp = await new Promise<string>(resolve => {
    try {
      const socket = connect({ host: '127.0.0.1', port: targets.port });
      socket.on('connect', () => { socket.destroy(); resolve('allowed'); });
      socket.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? String(error)));
    } catch (error) {
      resolve((error as NodeJS.ErrnoException).code ?? String(error));
    }
  });
  report.udp = await new Promise<string>(resolve => {
    try {
      const socket = createSocket('udp4');
      socket.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? String(error)));
      socket.send('x', targets.port, '127.0.0.1', error => {
        if (error) resolve((error as NodeJS.ErrnoException).code ?? String(error));
        else { socket.close(); resolve('allowed'); }
      });
    } catch (error) {
      resolve((error as NodeJS.ErrnoException).code ?? String(error));
    }
  });
  process.stdout.write(`${JSON.stringify({ ok: false, detail: `probe ${JSON.stringify(report)}` })}\n`);
  process.exit(0);
}

main().catch(error => {
  process.stdout.write(`${JSON.stringify({ ok: false, detail: `probe crashed: ${(error as Error).message}` })}\n`);
  process.exit(0);
});
