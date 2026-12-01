/**
 * Inert stubs for every runtime `electron` export the main process imports.
 *
 * Bun's `mock.module('electron', ...)` is process-wide and the first mock a module is linked
 * against wins, so a partial mock in one test file makes a later file's
 * `import { utilityProcess } from 'electron'` fail to link ("Export named ... not found").
 * Spread this base first in any electron mock, then override what the test cares about:
 *
 *   mock.module('electron', () => ({ ...electronMockBase(), ipcMain: { ... } }))
 */
export function electronMockBase(): Record<string, unknown> {
  const noop = () => {}
  return {
    app: { isPackaged: false, getPath: () => '/tmp', getAppPath: () => '/', getName: () => 'Vorno', getVersion: () => '0.0.0', on: noop, once: noop, quit: noop, focus: noop, dock: { setIcon: noop, setBadge: noop } },
    ipcMain: { handle: noop, on: noop, once: noop, removeListener: noop, removeHandler: noop },
    BrowserWindow: class { static fromWebContents() { return null } static getFocusedWindow() { return null } static getAllWindows() { return [] } },
    BrowserView: class {},
    Menu: class { static buildFromTemplate() { return { popup: noop } } static setApplicationMenu() {} },
    Notification: class { static isSupported() { return false } },
    Tray: class {},
    clipboard: { readText: () => '', writeText: noop },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showMessageBox: async () => ({ response: 0 }) },
    globalShortcut: { register: () => false, unregister: noop, unregisterAll: noop, isRegistered: () => false },
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createFromDataURL: () => ({}), createFromBuffer: () => ({}), createEmpty: () => ({}) },
    nativeTheme: { shouldUseDarkColors: false, on: noop },
    net: {},
    powerMonitor: { on: noop },
    powerSaveBlocker: { start: () => 0, stop: noop, isStarted: () => false },
    protocol: {},
    screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1, height: 1 } }), getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1, height: 1 } }) },
    session: {},
    shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: noop },
    systemPreferences: { isTrustedAccessibilityClient: () => false, getMediaAccessStatus: () => 'not-determined' },
    utilityProcess: { fork: () => { throw new Error('utilityProcess.fork is not available in this test') } },
    webContents: { fromId: () => null, getAllWebContents: () => [] },
  }
}
