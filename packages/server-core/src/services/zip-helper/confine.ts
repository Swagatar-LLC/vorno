import { openSync } from 'node:fs';

/**
 * Open the only two paths the helper needs, then confine. On macOS the
 * supervisor has already applied the Seatbelt profile before exec; on Linux the
 * helper restricts itself here, before reading any input byte.
 */
export function enterConfinement(mode: 'darwin' | 'linux', inputPath: string, stageDir: string): { inputFd: number } {
  const inputFd = openSync(inputPath, 'r');
  if (mode === 'linux') {
    const stageFd = openSync(stageDir, 'r');
    // Loaded lazily so the macOS bundle never evaluates bun:ffi bindings.
    const { confineLinux } = require('./linux-confine') as typeof import('./linux-confine');
    confineLinux(stageFd);
  } else if (process.platform !== 'darwin') {
    throw new Error('confinement mode does not match platform');
  }
  return { inputFd };
}
