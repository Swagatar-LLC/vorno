/**
 * Linux self-confinement for the ZIP helper: Landlock for the filesystem
 * (and TCP where the kernel supports it), seccomp to refuse new sockets and
 * io_uring. Applied before any untrusted byte is read. Throws if either
 * mechanism cannot be applied, so the caller fails closed.
 */
import { dlopen, ptr } from 'bun:ffi';

const SYS = { x64: { arch: 0xc000003e, socket: 41 }, arm64: { arch: 0xc00000b7, socket: 198 } } as const;
const NR_LANDLOCK_CREATE_RULESET = 444;
const NR_LANDLOCK_ADD_RULE = 445;
const NR_LANDLOCK_RESTRICT_SELF = 446;
const NR_IO_URING_SETUP = 425;
const PR_SET_NO_NEW_PRIVS = 38;
const PR_SET_SECCOMP = 22;
const SECCOMP_MODE_FILTER = 2;
const EPERM = 1;

// Landlock filesystem rights by ABI version.
const FS_V1 = (1 << 13) - 1; // EXECUTE .. MAKE_SYM
const FS_REFER = 1 << 13;
const FS_TRUNCATE = 1 << 14;
const FS_IOCTL_DEV = 1 << 15;
const FS_WRITE_FILE = 1 << 1;
const FS_READ_FILE = 1 << 2;
const FS_REMOVE_FILE = 1 << 5;
const FS_MAKE_REG = 1 << 8;

export interface LinuxConfinement { landlockAbi: number; tcpDenied: boolean }

function libc() {
  const spec = {
    syscall: { args: ['i64', 'i64', 'i64', 'i64', 'i64'], returns: 'i64' },
    prctl: { args: ['i32', 'u64', 'u64', 'u64', 'u64'], returns: 'i32' },
  } as const;
  for (const name of ['libc.so.6', 'libc.musl-x86_64.so.1', 'libc.musl-aarch64.so.1']) {
    try { return dlopen(name, spec).symbols; } catch { /* try next */ }
  }
  throw new Error('libc not found');
}

function seccompFilter(arch: number, socketNr: number): Buffer {
  const insns: [number, number, number, number][] = [
    [0x20, 0, 0, 4], // ld arch
    [0x15, 1, 0, arch], // jeq arch
    [0x06, 0, 0, 0x80000000], // ret KILL_PROCESS
    [0x20, 0, 0, 0], // ld nr
    [0x35, 0, 1, 0x40000000], // jge x32 bit
    [0x06, 0, 0, 0x80000000],
    [0x15, 0, 1, socketNr],
    [0x06, 0, 0, 0x00050000 | EPERM],
    [0x15, 0, 1, NR_IO_URING_SETUP],
    [0x06, 0, 0, 0x00050000 | EPERM],
    [0x06, 0, 0, 0x7fff0000], // ret ALLOW
  ];
  const filter = Buffer.alloc(insns.length * 8);
  insns.forEach(([code, jt, jf, k], i) => {
    filter.writeUInt16LE(code, i * 8);
    filter[i * 8 + 2] = jt;
    filter[i * 8 + 3] = jf;
    filter.writeUInt32LE(k >>> 0, i * 8 + 4);
  });
  return filter;
}

/**
 * Restrict this process to writing regular files beneath `stageFd`.
 * Every other path access (read, write, execute) is refused. Open the input
 * and the stage directory before calling.
 */
export function confineLinux(stageFd: number): LinuxConfinement {
  const sys = SYS[process.arch as keyof typeof SYS];
  if (process.platform !== 'linux' || !sys) throw new Error(`no confinement backend for ${process.platform}/${process.arch}`);
  const c = libc();
  const abi = Number(c.syscall(NR_LANDLOCK_CREATE_RULESET, 0, 0, 1, 0));
  if (abi < 1) throw new Error('Landlock is unavailable');
  const fs = FS_V1 | (abi >= 2 ? FS_REFER : 0) | (abi >= 3 ? FS_TRUNCATE : 0) | (abi >= 5 ? FS_IOCTL_DEV : 0);
  const attr = Buffer.alloc(24);
  attr.writeBigUInt64LE(BigInt(fs), 0);
  if (abi >= 4) attr.writeBigUInt64LE(3n, 8); // BIND_TCP | CONNECT_TCP, no rules
  if (abi >= 6) attr.writeBigUInt64LE(3n, 16); // abstract UNIX sockets, signals
  const attrSize = abi >= 6 ? 24 : abi >= 4 ? 16 : 8;
  const ruleset = Number(c.syscall(NR_LANDLOCK_CREATE_RULESET, Number(ptr(attr)), attrSize, 0, 0));
  if (ruleset < 0) throw new Error('Landlock ruleset creation failed');
  const beneath = Buffer.alloc(12);
  beneath.writeBigUInt64LE(BigInt(FS_WRITE_FILE | FS_READ_FILE | FS_REMOVE_FILE | FS_MAKE_REG | (abi >= 3 ? FS_TRUNCATE : 0)), 0);
  beneath.writeInt32LE(stageFd, 8);
  if (Number(c.syscall(NR_LANDLOCK_ADD_RULE, ruleset, 1, Number(ptr(beneath)), 0)) !== 0) throw new Error('Landlock stage rule failed');
  if (c.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) !== 0) throw new Error('no_new_privs failed');
  if (Number(c.syscall(NR_LANDLOCK_RESTRICT_SELF, ruleset, 0, 0, 0)) !== 0) throw new Error('Landlock restrict failed');
  const filter = seccompFilter(sys.arch, sys.socket);
  const prog = Buffer.alloc(16);
  prog.writeUInt16LE(filter.length / 8, 0);
  prog.writeBigUInt64LE(BigInt(ptr(filter)), 8);
  if (c.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ptr(prog), 0, 0) !== 0) {
    throw new Error('seccomp filter failed');
  }
  return { landlockAbi: abi, tcpDenied: true };
}
