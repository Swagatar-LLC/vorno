/**
 * ZIP staging capability (PLAN-060). Node-only: reads workspace config from
 * disk. Readable workspace configs default to enabled; missing or malformed
 * configs stay disabled.
 */
import { loadWorkspaceConfig } from './storage.ts';

export function getZipStagingSettings(workspaceRootPath: string | undefined) {
  if (!workspaceRootPath) return undefined;
  try {
    const config = loadWorkspaceConfig(workspaceRootPath);
    if (!config || typeof config !== 'object' || Array.isArray(config)) return undefined;
    const defaults = config.defaults;
    if (defaults !== undefined && (!defaults || typeof defaults !== 'object' || Array.isArray(defaults))) return undefined;
    const settings = defaults?.zipStaging;
    if (settings !== undefined && (!settings || typeof settings !== 'object' || Array.isArray(settings))) return undefined;
    return { ...settings, enabled: settings?.enabled === undefined || settings.enabled === true };
  } catch {
    return undefined;
  }
}

export function isZipStagingEnabled(workspaceRootPath: string | undefined): boolean {
  return getZipStagingSettings(workspaceRootPath)?.enabled === true;
}
