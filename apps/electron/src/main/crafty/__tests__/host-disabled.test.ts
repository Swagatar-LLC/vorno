import { beforeEach, describe, expect, it, mock } from 'bun:test'

// Native surfaces Crafty would touch when it starts. Every one must stay untouched when Crafty is
// off on this host, even with `craftyEnabled: true` stored.
const handlers = new Map<string, (...args: unknown[]) => unknown>()
const nativeCalls: string[] = []
const record = (name: string) => (..._args: unknown[]) => { nativeCalls.push(name); return true }

mock.module('electron', () => ({
  // `on`/`once`: bun's module mocks are process-wide, and electron-log (loaded by sibling test
  // files) subscribes through ipcMain.on when it first loads.
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { handlers.set(channel, fn) }, on: () => {}, once: () => {}, removeListener: () => {} },
  globalShortcut: { register: record('globalShortcut.register'), unregister: record('globalShortcut.unregister'), isRegistered: () => false },
  utilityProcess: { fork: record('utilityProcess.fork') },
  systemPreferences: {
    isTrustedAccessibilityClient: record('systemPreferences.isTrustedAccessibilityClient'),
    getMediaAccessStatus: (..._a: unknown[]) => { nativeCalls.push('systemPreferences.getMediaAccessStatus'); return 'granted' },
  },
  shell: { openExternal: record('shell.openExternal') },
  app: { isPackaged: false, getPath: () => '/tmp', focus: record('app.focus'), on: () => {}, getName: () => 'Vorno', getVersion: () => '0.0.0' },
  screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1, height: 1 } }) },
  BrowserWindow: class { constructor() { nativeCalls.push('BrowserWindow') } },
  // Imported (not called) by modules the controller pulls in
  nativeImage: { createFromPath: () => ({}), createFromBuffer: () => ({}), createEmpty: () => ({}) },
  clipboard: { readText: () => '', writeText: () => {} },
  dialog: {}, Menu: class {}, Tray: class {}, Notification: class {}, nativeTheme: {}, powerMonitor: { on: () => {} },
  webContents: { fromId: () => null, getAllWebContents: () => [] }, session: {}, net: {}, protocol: {},
}))

const persisted: boolean[] = []
const realConfig = await import('@craft-agent/shared/config')
mock.module('@craft-agent/shared/config', () => ({
  ...realConfig,
  getPersistedCraftyEnabled: () => true, // stored craftyEnabled: true
  setPersistedCraftyEnabled: (value: boolean) => { persisted.push(value) },
}))

const { initCrafty, CRAFTY_DISABLED_MESSAGE } = await import('../index')
const { CRAFTY_AVAILABLE } = await import('@craft-agent/core/host-capabilities')

const deps = {} as Parameters<typeof initCrafty>[0]
const event = { sender: { id: 1 } }
const invoke = (channel: string, ...args: unknown[]) => {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`no handler for ${channel}`)
  return fn(event, ...args)
}

describe('Crafty with CRAFTY_AVAILABLE=false', () => {
  beforeEach(() => {
    handlers.clear()
    nativeCalls.length = 0
    persisted.length = 0
  })

  it('the build constant is off', () => {
    expect(CRAFTY_AVAILABLE).toBe(false)
  })

  it('starts nothing native with craftyEnabled stored true (default argument)', () => {
    const controller = initCrafty(deps)
    expect(controller).toBeNull()
    expect(nativeCalls).toEqual([])
  })

  it('still registers the Settings channels so the renderer degrades', async () => {
    initCrafty(deps, false)
    for (const channel of ['crafty:getStatus', 'crafty:setEnabled', 'crafty:setFollow', 'crafty:setDoubleTap', 'crafty:setOpenWith', 'crafty:setTarget', 'crafty:openPermissionSettings', 'crafty:requestAccessibility', 'crafty:nextEvent', 'crafty:insert']) {
      expect(handlers.has(channel)).toBe(true)
    }
    const status = await invoke('crafty:getStatus') as { enabled: boolean; running: boolean; supported: boolean; unavailableReason?: string }
    expect(status.enabled).toBe(false)
    expect(status.running).toBe(false)
    expect(status.supported).toBe(false)
    expect(status.unavailableReason).toBe(CRAFTY_DISABLED_MESSAGE)
    expect(nativeCalls).toEqual([])
  })

  it('setEnabled(true) reports false, persists nothing and starts nothing', async () => {
    initCrafty(deps, false)
    const status = await invoke('crafty:setEnabled', true) as { enabled: boolean; running: boolean }
    expect(status.enabled).toBe(false)
    expect(status.running).toBe(false)
    expect(persisted).toEqual([])
    expect(nativeCalls).toEqual([])
  })

  it('permission IPCs refuse without prompting', async () => {
    initCrafty(deps, false)
    expect(() => invoke('crafty:requestAccessibility')).toThrow(CRAFTY_DISABLED_MESSAGE)
    expect(() => invoke('crafty:openPermissionSettings', 'accessibility')).toThrow(CRAFTY_DISABLED_MESSAGE)
    expect(() => invoke('crafty:openPermissionSettings', 'screen')).toThrow(CRAFTY_DISABLED_MESSAGE)
    expect(() => invoke('crafty:insert', { invocationId: 'x', text: 'y' })).toThrow(CRAFTY_DISABLED_MESSAGE)
    expect(nativeCalls).toEqual([])
  })

  it('control: the harness sees native work when the gate is bypassed', () => {
    // Proves the empty nativeCalls above is meaningful: the enabled path with craftyEnabled stored
    // true does reach native surfaces through these mocks.
    const liveDeps = { sessionManager: {}, windowManager: { getWorkspaceForWindow: () => null } } as unknown as Parameters<typeof initCrafty>[0]
    try { initCrafty(liveDeps, true) } catch { /* partial deps; native calls before a crash still count */ }
    if (process.platform !== 'darwin') return // the controller refuses to start off macOS
    expect(nativeCalls).toContain('globalShortcut.register')
  })
})
