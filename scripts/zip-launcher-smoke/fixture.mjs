import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fstatSync, readFileSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';

const [input, stage, mode] = process.argv.slice(2);
if (process.version !== 'v26.8.1' || process.arch !== 'arm64') throw Error('wrong runtime');
async function connectCanary() {
  const port = Number(process.env.SMOKE_LOOPBACK_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('invalid loopback port');
  await new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port, family: 4 });
    socket.once('error', reject);
    socket.once('connect', () => { socket.destroy(); resolve(); });
  });
}
if (mode === 'network-control') {
  await connectCanary();
  process.exit(0);
}
if (readFileSync(0).length || 'PATH' in process.env) throw Error('ambient input');
try { fstatSync(199); throw Error('inherited descriptor'); }
catch (e) { if (e.code !== 'EBADF') throw e; }
const child = spawnSync(process.execPath, ['--version'], { stdio: 'ignore' });
if (!['EPERM', 'EACCES'].includes(child.error?.code)) throw Error('child not denied');
for (const action of [() => readFileSync(join(process.env.HOME, 'canary')),
                      () => writeFileSync(join(process.env.HOME, 'outside'), 'synthetic')]) {
  try { action(); throw Error('ambient access'); }
  catch (e) { if (!['EPERM', 'EACCES'].includes(e.code)) throw e; }
}
const bytes = readFileSync(input);
writeFileSync(join(stage, 'record.blob'), bytes, { flag: 'wx', mode: 0o600 });
if (mode === 'deadline') await new Promise(resolve => setTimeout(resolve, 30_000));
if (mode === 'fsize') {
  try { writeFileSync(join(stage, 'limit.blob'), Buffer.alloc(128 * 1024)); }
  catch (e) { if (e.code === 'EFBIG') process.exit(73); throw e; }
  throw Error('file-size backstop did not fire');
}
if (mode === 'diagnostics') {
  process.stderr.write('x'.repeat(8192));
  await new Promise(resolve => setTimeout(resolve, 30_000));
}
let networkDenied;
if (mode === 'network') {
  try { await connectCanary(); throw Error('unexpected loopback connection'); }
  catch (e) {
    if (!['EPERM', 'EACCES'].includes(e.code)) throw e;
    networkDenied = e.code;
  }
}
console.log(JSON.stringify({ size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), networkDenied }));
