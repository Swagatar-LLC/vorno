/**
 * ZIP staging capability (PLAN-060). Node-only: reads workspace config from
 * disk. `defaults.zipStaging.enabled === true` is the sole authority; missing
 * or malformed config is disabled.
 */
import { loadWorkspaceConfig } from './storage.ts';

export function getZipStagingSettings(workspaceRootPath: string | undefined) {
  if (!workspaceRootPath) return undefined;
  try {
    return loadWorkspaceConfig(workspaceRootPath)?.defaults?.zipStaging;
  } catch {
    return undefined;
  }
}

export function isZipStagingEnabled(workspaceRootPath: string | undefined): boolean {
  return getZipStagingSettings(workspaceRootPath)?.enabled === true;
}
