/**
 * Linux confinement for the ZIP helper, in two stages because Landlock and
 * prctl seccomp restrict only the calling thread, and Bun starts threads
 * before any script runs.
 *
 * 1. `confineLauncher` (launcher's main thread): Landlock allows executing and
 *    reading only the Bun binary; reading the helper's own directory, the
 *    system library directories the dynamic loader needs, /proc and
 *    /dev/urandom (Bun startup); and creating, writing,
 *    reading and removing regular files beneath the stage. TCP is denied at
 *    Landlock ABI 4+, abstract sockets and signals are scoped at ABI 6+. A
 *    seccomp filter refuses `socket` and `io_uring_setup`. The launcher then
 *    spawns the worker from this thread, so every worker thread starts inside
 *    both restrictions.
 * 2. `lockDownWorker` (worker, all threads via SECCOMP_FILTER_FLAG_TSYNC):
 *    refuses exec, process creation, leaving the process group or session,
 *    ptrace and signals to other processes, before any input byte is read.
 *    It also dies with the launcher.
 *
 * Each step throws ConfinementUnavailable if it cannot be applied; the caller
 * fails closed.
 */
import { dlopen, ptr } from 'bun:ffi';
import { closeSync, existsSync, openSync } from 'node:fs';
import { dirname } from 'node:path';

const ARCH = {
  x64: {
    audit: 0xc000003e,
    socket: 41, seccomp: 317, execve: 59, execveat: 322, clone: 56, fork: 57, vfork: 58, ptrace: 101,
    setsid: 112, setpgid: 109, kill: 62, tkill: 200, tgkill: 234, rtSigqueueinfo: 129, rtTgsigqueueinfo: 297,
    processVmReadv: 310, processVmWritev: 311,
  },
  arm64: {
    audit: 0xc00000b7,
    socket: 198, seccomp: 277, execve: 221, execveat: 281, clone: 220, fork: -1, vfork: -1, ptrace: 117,
    setsid: 157, setpgid: 154, kill: 129, tkill: 130, tgkill: 131, rtSigqueueinfo: 138, rtTgsigqueueinfo: 240,
    processVmReadv: 270, processVmWritev: 271,
  },
} as const;
const NR = { landlockCreate: 444, landlockAddRule: 445, landlockRestrict: 446, ioUringSetup: 425, clone3: 435, pidfdSendSignal: 424 };
const PR_SET_NO_NEW_PRIVS = 38;
const PR_SET_PDEATHSIG = 1;
const SIGKILL = 9;
const PR_SET_SECCOMP = 22;
const SECCOMP_MODE_FILTER = 2;
const SECCOMP_SET_MODE_FILTER = 1;
const SECCOMP_FILTER_FLAG_TSYNC = 1;
const CLONE_THREAD = 0x10000;
const RET_ALLOW = 0x7fff0000;
const RET_KILL = 0x80000000;
const RET_EPERM = 0x00050001;
const RET_ENOSYS = 0x00050026;

const FS = {
  execute: 1 << 0, writeFile: 1 << 1, readFile: 1 << 2, readDir: 1 << 3, removeFile: 1 << 5, makeReg: 1 << 8,
  v1: (1 << 13) - 1, refer: 1 << 13, truncate: 1 << 14, ioctlDev: 1 << 15,
};
const LIBRARY_DIRS = ['/lib', '/lib64', '/usr/lib', '/usr/lib64'];
const LOADER_CACHE = '/etc/ld.so.cache';

export class ConfinementUnavailable extends Error {}

function arch() {
  const value = ARCH[process.arch as keyof typeof ARCH];
  if (process.platform !== 'linux' || !value) throw new ConfinementUnavailable(`no confinement backend for ${process.platform}/${process.arch}`);
  return value;
}

function libc() {
  const spec = {
    syscall: { args: ['i64', 'i64', 'i64', 'i64', 'i64'], returns: 'i64' },
    prctl: { args: ['i32', 'u64', 'u64', 'u64', 'u64'], returns: 'i32' },
  } as const;
  for (const name of ['libc.so.6', 'libc.musl-x86_64.so.1', 'libc.musl-aarch64.so.1']) {
    try { return dlopen(name, spec).symbols; } catch { /* try next */ }
  }
  throw new ConfinementUnavailable('libc not found');
}

type Insn = [code: number, jt: number, jf: number, k: number];
const LD_ABS = 0x20, JEQ = 0x15, JGE = 0x35, JSET = 0x45, RET = 0x06;

/** Kill on a foreign architecture or the x32 ABI, then load the syscall number into A. */
function header(audit: number): Insn[] {
  return [
    [LD_ABS, 0, 0, 4], [JEQ, 1, 0, audit], [RET, 0, 0, RET_KILL],
    [LD_ABS, 0, 0, 0], [JGE, 0, 1, 0x40000000], [RET, 0, 0, RET_KILL],
  ];
}

/** If A equals nr, return ret. */
function deny(nr: number, ret = RET_EPERM): Insn[] {
  return nr < 0 ? [] : [[JEQ, 0, 1, nr], [RET, 0, 0, ret]];
}

/** If A equals nr, allow only when argument `index` equals `value`; leaves A untouched otherwise. */
function onlyWithArg(nr: number, index: number, value: number): Insn[] {
  const low = 16 + index * 8;
  return [
    [JEQ, 0, 6, nr],
    [LD_ABS, 0, 0, low], [JEQ, 0, 3, value >>> 0],
    [LD_ABS, 0, 0, low + 4], [JEQ, 0, 1, 0],
    [RET, 0, 0, RET_ALLOW],
    [RET, 0, 0, RET_EPERM],
  ];
}

function program(insns: Insn[]): { filter: Buffer; prog: Buffer } {
  const filter = Buffer.alloc(insns.length * 8);
  insns.forEach(([code, jt, jf, k], i) => {
    filter.writeUInt16LE(code, i * 8);
    filter[i * 8 + 2] = jt;
    filter[i * 8 + 3] = jf;
    filter.writeUInt32LE(k >>> 0, i * 8 + 4);
  });
  const prog = Buffer.alloc(16);
  prog.writeUInt16LE(insns.length, 0);
  prog.writeBigUInt64LE(BigInt(ptr(filter)), 8);
  return { filter, prog };
}

function addPathRule(c: ReturnType<typeof libc>, ruleset: number, path: string, access: number) {
  const fd = openSync(path, 'r');
  const beneath = Buffer.alloc(12);
  beneath.writeBigUInt64LE(BigInt(access), 0);
  beneath.writeInt32LE(fd, 8);
  const added = Number(c.syscall(NR.landlockAddRule, ruleset, 1, Number(ptr(beneath)), 0));
  closeSync(fd);
  if (added !== 0) throw new ConfinementUnavailable(`Landlock rule failed for ${path}`);
}

export interface LauncherPaths { bun: string; helper: string; stage: string }

/** Stage 1. Call on the launcher's main thread, then spawn the worker from it. */
export function confineLauncher(paths: LauncherPaths): { landlockAbi: number } {
  const a = arch();
  const c = libc();
  const abi = Number(c.syscall(NR.landlockCreate, 0, 0, 1, 0));
  // ABI 3 is the first that controls truncate(2); without it a path outside the stage could be truncated.
  if (abi < 3) throw new ConfinementUnavailable(`Landlock ABI ${abi} is too old (need 3, Linux 6.2+)`);
  const handled = FS.v1 | FS.refer | FS.truncate | (abi >= 5 ? FS.ioctlDev : 0);
  const attr = Buffer.alloc(24);
  attr.writeBigUInt64LE(BigInt(handled), 0);
  if (abi >= 4) attr.writeBigUInt64LE(3n, 8); // BIND_TCP | CONNECT_TCP, no rules
  if (abi >= 6) attr.writeBigUInt64LE(3n, 16); // abstract UNIX sockets, signals
  const ruleset = Number(c.syscall(NR.landlockCreate, Number(ptr(attr)), abi >= 6 ? 24 : abi >= 4 ? 16 : 8, 0, 0));
  if (ruleset < 0) throw new ConfinementUnavailable('Landlock ruleset creation failed');
  addPathRule(c, ruleset, paths.bun, FS.execute | FS.readFile);
  // Bun resolves the entry script by listing its directory; the helper ships alone there.
  addPathRule(c, ruleset, dirname(paths.helper), FS.readFile | FS.readDir);
  // Bun's startup reads /proc and /dev/urandom. Landlock still refuses ptrace-mode
  // /proc access (environ, mem, fd) to processes outside the domain.
  addPathRule(c, ruleset, '/proc', FS.readFile | FS.readDir);
  addPathRule(c, ruleset, '/dev/urandom', FS.readFile);
  for (const dir of LIBRARY_DIRS) if (existsSync(dir)) addPathRule(c, ruleset, dir, FS.readFile | FS.readDir | FS.execute);
  if (existsSync(LOADER_CACHE)) addPathRule(c, ruleset, LOADER_CACHE, FS.readFile);
  addPathRule(c, ruleset, paths.stage, FS.writeFile | FS.readFile | FS.removeFile | FS.makeReg | FS.truncate);
  if (c.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) !== 0) throw new ConfinementUnavailable('no_new_privs failed');
  if (Number(c.syscall(NR.landlockRestrict, ruleset, 0, 0, 0)) !== 0) throw new ConfinementUnavailable('Landlock restrict failed');
  const { filter, prog } = program([
    ...header(a.audit),
    ...deny(a.socket), ...deny(NR.ioUringSetup),
    [RET, 0, 0, RET_ALLOW],
  ]);
  if (c.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ptr(prog), 0, 0) !== 0) throw new ConfinementUnavailable('seccomp filter failed');
  void filter; // keep the instructions alive until the kernel has copied them
  return { landlockAbi: abi };
}

/** Stage 2. Applies to every thread of the worker. */
export function lockDownWorker(): void {
  const a = arch();
  const c = libc();
  const pid = process.pid;
  const parent = process.ppid;
  if (c.prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0) !== 0) throw new ConfinementUnavailable('parent-death signal failed');
  if (process.ppid !== parent) process.exit(1); // launcher already gone
  const { filter, prog } = program([
    ...header(a.audit),
    // Stay in the supervisor's process group so its wall-clock kill reaches this process.
    ...deny(a.setsid), ...deny(a.setpgid),
    ...deny(a.execve), ...deny(a.execveat), ...deny(a.fork), ...deny(a.vfork),
    ...deny(NR.clone3, RET_ENOSYS), // libc falls back to clone, checked below
    ...deny(a.ptrace), ...deny(a.processVmReadv), ...deny(a.processVmWritev),
    ...deny(a.tkill), ...deny(NR.pidfdSendSignal), ...deny(a.socket), ...deny(NR.ioUringSetup),
    ...onlyWithArg(a.kill, 0, pid),
    ...onlyWithArg(a.tgkill, 0, pid),
    ...onlyWithArg(a.rtSigqueueinfo, 0, pid),
    ...onlyWithArg(a.rtTgsigqueueinfo, 0, pid),
    // clone: new threads only, never new processes.
    [JEQ, 0, 3, a.clone], [LD_ABS, 0, 0, 16], [JSET, 1, 0, CLONE_THREAD], [RET, 0, 0, RET_EPERM],
    [RET, 0, 0, RET_ALLOW],
  ]);
  if (Number(c.syscall(a.seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_TSYNC, Number(ptr(prog)), 0)) !== 0) {
    throw new ConfinementUnavailable('seccomp thread sync failed');
  }
  void filter;
}
