/**
 * Tests for BrowserPaneManager.
 *
 * Mocks Electron BrowserWindow and session modules to validate lifecycle,
 * session binding, and navigation behavior.
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test'
import { electronMockBase } from './electron-mock-base'
import type { BrowserInstanceInfo } from '../browser-pane-manager'

const createdWindows: any[] = []
const partitionSessions = new Map<string, any>()
let toolbarLoadFailuresRemaining = 0
const mockShellOpenExternal = mock(async () => {})
const mockIpcMainHandle = mock(() => {})

// Electron assigns every webContents a unique numeric id; the manager keys popup
// and page lookups on it, so the mock must too.
let nextMockWebContentsId = 1

function createMockWebContents() {
  const listeners: Record<string, Function[]> = {}
  let currentUrl = 'about:blank'
  return {
    id: nextMockWebContentsId++,
    userAgent: 'Mock Chrome Electron/99.0.0',
    session: {},
    isDestroyed: mock(() => false),
    on: (event: string, cb: Function) => {
      if (!listeners[event]) listeners[event] = []
      listeners[event].push(cb)
    },
    once: (event: string, cb: Function) => {
      const wrapped = (...args: any[]) => {
        listeners[event] = (listeners[event] || []).filter(fn => fn !== wrapped)
        cb(...args)
      }
      if (!listeners[event]) listeners[event] = []
      listeners[event].push(wrapped)
    },
    removeListener: (event: string, _cb: Function) => {
      // `once` wraps callbacks, so identity-based removal can't match the
      // original; tests only need removal not to throw.
      listeners[event] = listeners[event] || []
    },
    loadURL: mock(async (url: string) => {
      currentUrl = url
      const isToolbarUrl = typeof url === 'string' && url.includes('browser-toolbar.html')
      if (isToolbarUrl && toolbarLoadFailuresRemaining > 0) {
        toolbarLoadFailuresRemaining--
        throw new Error('mock toolbar load failure')
      }
    }),
    loadFile: mock(async (_path: string, _opts?: unknown) => {
      if (toolbarLoadFailuresRemaining > 0) {
        toolbarLoadFailuresRemaining--
        throw new Error('mock toolbar load failure')
      }
    }),
    getTitle: mock(() => 'Test Page'),
    getURL: mock(() => currentUrl),
    canGoBack: mock(() => false),
    canGoForward: mock(() => false),
    goBack: mock(() => {}),
    goForward: mock(() => {}),
    reload: mock(() => {}),
    stop: mock(() => {}),
    setUserAgent: mock(() => {}),
    setBackgroundColor: mock(() => {}),
    capturePage: mock(async () => {
      const img = {
        isEmpty: () => false,
        getSize: () => ({ width: 2400, height: 1800 }),
        resize: (_opts: any) => img,
        toPNG: () => Buffer.from('fake-png'),
        toJPEG: (_quality: number) => Buffer.from('fake-jpeg'),
      }
      return img
    }),
    // The paint probe (two animation frames) resolves at once; tests that need a page that isn't
    // painting override it.
    executeJavaScript: mock(async (expr: string) => (expr.includes('requestAnimationFrame') ? true : eval(expr))),
    setBackgroundThrottling: mock((_allowed: boolean) => {}),
    focus: mock(() => {}),
    setWindowOpenHandler: mock((_handler: any) => {}),
    send: mock((_channel: string, _payload?: unknown) => {}),
    debugger: {
      attach: mock(() => {}),
      detach: mock(() => {}),
      sendCommand: mock(async () => ({ nodes: [] })),
      on: mock(() => {}),
    },
    _listeners: listeners,
    _emit: (event: string, ...args: any[]) => {
      for (const cb of listeners[event] || []) cb({}, ...args)
    },
  }
}

/**
 * Electron's `did-create-window` handler signature is `(window, details)` with no
 * leading event object, unlike most webContents events, so it cannot go through
 * the mock's `_emit` (which prepends one).
 */
function emitDidCreateWindow(webContents: any, popupWindow: any, details: { url?: string }): void {
  for (const cb of webContents._listeners['did-create-window'] || []) cb(popupWindow, details)
}

function createMockBrowserView() {
  const webContents = createMockWebContents()
  return {
    webContents,
    setBounds: mock(() => {}),
    setAutoResize: mock(() => {}),
  }
}

function createMockWindow(opts?: { width?: number; height?: number; minWidth?: number; minHeight?: number }) {
  const listeners: Record<string, Function[]> = {}
  const webContents = createMockWebContents()
  let contentWidth = opts?.width ?? 1200
  let contentHeight = opts?.height ?? 900
  const minWidth = opts?.minWidth ?? 0
  const minHeight = opts?.minHeight ?? 0

  const win = {
    webContents,
    on: (event: string, cb: Function) => {
      if (!listeners[event]) listeners[event] = []
      listeners[event].push(cb)
    },
    once: (event: string, cb: Function) => {
      const wrapped = (...args: any[]) => {
        listeners[event] = (listeners[event] || []).filter(fn => fn !== wrapped)
        cb(...args)
      }
      if (!listeners[event]) listeners[event] = []
      listeners[event].push(wrapped)
    },
    _emit: (event: string, ...args: any[]) => {
      for (const cb of listeners[event] || []) cb(...args)
    },
    isDestroyed: mock(() => false),
    isMinimized: mock(() => false),
    restore: mock(() => {}),
    show: mock(() => {}),
    showInactive: mock(() => {}),
    moveTop: mock(() => {}),
    isFocused: mock(() => false),
    isVisible: mock(() => false), // windows are created hidden
    setParentWindow: mock((_parent: any) => {}),
    getOpacity: mock(() => 1),
    setOpacity: mock((_opacity: number) => {}),
    getBounds: mock(() => ({ x: 40, y: 60, width: contentWidth, height: contentHeight })),
    setBounds: mock((_bounds: { x: number; y: number; width: number; height: number }) => {}),
    setPosition: mock((_x: number, _y: number) => {}),
    setSkipTaskbar: mock((_skip: boolean) => {}),
    setIgnoreMouseEvents: mock((_ignore: boolean) => {}),
    setAlwaysOnTop: mock((_flag: boolean, _level?: string) => {}),
    setWindowButtonVisibility: mock((_visible: boolean) => {}),
    hide: mock(() => {
      win._emit('hide')
    }),
    focus: mock(() => {}),
    destroy: mock(() => {
      win._emit('closed')
    }),
    setBrowserView: mock((_view: any) => {}),
    addBrowserView: mock((_view: any) => {}),
    setTopBrowserView: mock((_view: any) => {}),
    getContentSize: mock(() => [contentWidth, contentHeight]),
    setContentSize: mock((width: number, height: number) => {
      contentWidth = Math.max(minWidth, Math.floor(width))
      contentHeight = Math.max(minHeight, Math.floor(height))
    }),
    loadURL: mock(async (_url: string) => {}),
  }
  createdWindows.push(win)
  return win
}

mock.module('electron', () => ({
  // Complete base first: bun module mocks are process-wide (see electron-mock-base.ts).
  ...electronMockBase(),
  app: {
    getPath: mock((name: string) => name === 'downloads' ? '/tmp/mock-downloads' : `/tmp/mock-${name}`),
  },
  BrowserWindow: class MockBrowserWindow {
    webContents: any
    constructor(opts?: any) {
      const win = createMockWindow(opts)
      this.webContents = win.webContents
      Object.assign(this, win)
      ;(this as any)._ctorOpts = opts
    }
  },
  BrowserView: class MockBrowserView {
    webContents: any
    constructor(opts?: any) {
      const view = createMockBrowserView()
      this.webContents = view.webContents
      Object.assign(this, view)
      ;(this as any)._ctorOpts = opts
    }
  },
  ipcMain: {
    handle: mockIpcMainHandle,
  },
  Menu: {
    buildFromTemplate: mock(() => ({
      popup: mock(() => {}),
    })),
  },
  nativeTheme: {
    shouldUseDarkColors: false,
  },
  screen: {
    getAllDisplays: mock(() => [
      { bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
      { bounds: { x: 1920, y: 0, width: 2560, height: 1440 } },
    ]),
  },
  shell: {
    openExternal: mockShellOpenExternal,
  },
  session: {
    fromPartition: mock((partition: string) => {
      // Electron memoizes sessions per partition name; the mock must too so
      // partition-isolation tests observe the same storage for the same name
      // and per-partition init tracking is observable per session object.
      let ses = partitionSessions.get(partition)
      if (!ses) {
        const cookieJar = new Map<string, string>()
        ses = {
          partition,
          cookies: {
            set: mock(async (opts: { name: string; value: string }) => {
              cookieJar.set(opts.name, opts.value)
            }),
            get: mock(async (filter?: { name?: string }) => {
              const out: Array<{ name: string; value: string }> = []
              for (const [name, value] of cookieJar) {
                if (!filter?.name || filter.name === name) out.push({ name, value })
              }
              return out
            }),
          },
          setPermissionCheckHandler: mock(() => {}),
          setPermissionRequestHandler: mock(() => {}),
          webRequest: {
            onBeforeRequest: mock((_cb: any) => {}),
            onCompleted: mock((_cb: any) => {}),
            onErrorOccurred: mock((_cb: any) => {}),
          },
          on: mock((_event: string, _cb: any) => {}),
        }
        partitionSessions.set(partition, ses)
      }
      return ses
    }),
  },
}))

const mockMainLogInfo = mock((..._args: any[]) => {})

mock.module('../logger', () => {
  const stubLog = { info: mockMainLogInfo, error: () => {}, warn: () => {}, debug: () => {} }
  return {
    mainLog: stubLog,
    sessionLog: stubLog,
    handlerLog: stubLog,
    windowLog: stubLog,
    agentLog: stubLog,
    searchLog: stubLog,
    isDebugMode: false,
    getLogFilePath: () => '/tmp/main.log',
  }
})

mock.module('../browser-cdp', () => ({
  BrowserCDP: class MockBrowserCDP {
    detach = mock(() => {})
    getAccessibilitySnapshot = mock(async () => ({
      url: 'https://example.com',
      title: 'Example',
      nodes: [],
    }))
    clickElement = mock(async () => ({
      ref: '@e1',
      box: { x: 0, y: 0, width: 10, height: 10 },
      clickPoint: { x: 5, y: 5 },
    }))
    fillElement = mock(async () => ({
      ref: '@e1',
      box: { x: 0, y: 0, width: 10, height: 10 },
      clickPoint: { x: 5, y: 5 },
    }))
    selectOption = mock(async () => ({
      ref: '@e1',
      box: { x: 0, y: 0, width: 10, height: 10 },
      clickPoint: { x: 5, y: 5 },
    }))
    renderTemporaryOverlay = mock(async () => {})
    clearTemporaryOverlay = mock(async () => {})
    getViewportMetrics = mock(async () => ({ width: 1200, height: 900, dpr: 2, scrollX: 0, scrollY: 0 }))
    getElementGeometry = mock(async () => ({
      ref: '@e1',
      box: { x: 0, y: 0, width: 10, height: 10 },
      clickPoint: { x: 5, y: 5 },
    }))
    getElementGeometryBySelector = mock(async () => ({
      ref: 'selector:div.card',
      box: { x: 5, y: 5, width: 20, height: 20 },
      clickPoint: { x: 15, y: 15 },
    }))
  },
}))

const { BrowserPaneManager, isSignInPopupUrl } = await import('../browser-pane-manager')

describe('BrowserPaneManager', () => {
  let manager: InstanceType<typeof BrowserPaneManager>

  beforeEach(() => {
    createdWindows.length = 0
    partitionSessions.clear()
    toolbarLoadFailuresRemaining = 0
    mockShellOpenExternal.mockClear()
    mockIpcMainHandle.mockClear()
    mockMainLogInfo.mockClear()
    manager = new BrowserPaneManager()
  })

  it('creates and lists instances', () => {
    const id = manager.createInstance('test-1')
    const list = manager.listInstances()
    expect(id).toBe('test-1')
    expect(list).toHaveLength(1)
    expect(list[0].id).toBe('test-1')
    expect(list[0].agentControlActive).toBe(false)
  })

  it('is idempotent when explicit ID already exists', () => {
    const first = manager.createInstance('same-id')
    const second = manager.createInstance('same-id')
    expect(first).toBe('same-id')
    expect(second).toBe('same-id')
    expect(manager.listInstances()).toHaveLength(1)
  })

  it('allows http(s) popups with shared browser partition', () => {
    manager.createInstance('popup-allow')
    const instance = (manager as any).instances.get('popup-allow')
    const openHandler = instance.pageView.webContents.setWindowOpenHandler.mock.calls[0][0]

    const result = openHandler({
      url: 'https://accounts.google.com/o/oauth2/v2/auth',
      disposition: 'new-popup',
      frameName: 'oauth-popup',
    })

    expect(result.action).toBe('allow')
    expect(result.overrideBrowserWindowOptions?.webPreferences?.partition).toBe('persist:browser-pane')
    expect(result.overrideBrowserWindowOptions?.webPreferences?.nodeIntegration).toBe(false)
    expect(result.overrideBrowserWindowOptions?.webPreferences?.contextIsolation).toBe(true)
  })

  it('denies app deep-link popups and forwards to deep-link handler', async () => {
    manager.createInstance('popup-deeplink')
    const instance = (manager as any).instances.get('popup-deeplink')
    const openHandler = instance.pageView.webContents.setWindowOpenHandler.mock.calls[0][0]

    const result = openHandler({
      url: 'craftagents://settings',
      disposition: 'new-popup',
      frameName: '',
    })

    expect(result).toEqual({ action: 'deny' })
    await Bun.sleep(0)
    expect(mockShellOpenExternal).toHaveBeenCalledWith('craftagents://settings')
  })

  it('destroys child popups when parent instance is destroyed', () => {
    manager.createInstance('popup-parent')
    const instance = (manager as any).instances.get('popup-parent')

    const popupWindow = createMockWindow({ width: 520, height: 720 })
    emitDidCreateWindow(instance.pageView.webContents, popupWindow, { url: 'https://accounts.google.com/signin' })

    expect((manager as any).popupWindowsByParentInstanceId.get('popup-parent')?.size).toBe(1)

    manager.destroyInstance('popup-parent')

    expect(popupWindow.destroy).toHaveBeenCalledTimes(1)
    expect((manager as any).popupWindowsByParentInstanceId.has('popup-parent')).toBe(false)
  })

  it('keeps browser windows and their popups out of the macOS Window menu', () => {
    manager.createInstance('window-menu')
    const instance = (manager as any).instances.get('window-menu')
    const popupWindow = createMockWindow({ width: 520, height: 720 })
    emitDidCreateWindow(instance.pageView.webContents, popupWindow, { url: 'https://accounts.google.com/signin' })

    // The property is macOS-only; elsewhere it is left unset.
    const expected = process.platform === 'darwin' ? true : undefined
    expect(instance.window.excludedFromShownWindowsMenu).toBe(expected)
    expect((popupWindow as any).excludedFromShownWindowsMenu).toBe(expected)
  })

  it('destroys instances', () => {
    manager.createInstance('d1')
    manager.destroyInstance('d1')
    expect(manager.listInstances()).toHaveLength(0)
  })

  it('destroys instance via toolbar destroy IPC handler', async () => {
    manager.createInstance('d-ipc-destroy')
    manager.registerToolbarIpc()

    const destroyRegistration = (
      mockIpcMainHandle.mock.calls as unknown as Array<[
        string,
        (_event: unknown, instanceId: string) => Promise<void>,
      ]>
    ).find(([channel]) => channel === 'browser-toolbar:destroy')

    expect(destroyRegistration).toBeTruthy()
    if (!destroyRegistration) throw new Error('Expected browser-toolbar:destroy IPC registration')

    const [, destroyHandler] = destroyRegistration
    await destroyHandler({}, 'd-ipc-destroy')

    expect(manager.listInstances()).toHaveLength(0)
  })

  it('emits removed callback exactly once when destroy triggers closed', () => {
    const removed: string[] = []
    manager.onRemoved((id) => removed.push(id))

    manager.createInstance('d-removed-once')
    manager.destroyInstance('d-removed-once')

    expect(removed).toEqual(['d-removed-once'])
    expect(manager.listInstances()).toHaveLength(0)
  })

  it('ignores late state events after instance was removed', () => {
    const states: string[] = []
    manager.onStateChange((info) => states.push(info.id))

    manager.createInstance('d-late-state')
    const instance = (manager as any).instances.get('d-late-state')
    states.length = 0

    manager.destroyInstance('d-late-state')
    const countAfterDestroy = states.length

    instance.window._emit('hide')
    instance.window._emit('show')

    expect(states.length).toBe(countAfterDestroy)
  })

  it('binds and unbinds sessions', () => {
    manager.createInstance('b1')
    manager.bindSession('b1', 'session-abc')
    expect(manager.listInstances()[0].boundSessionId).toBe('session-abc')
    expect(manager.listInstances()[0].ownerType).toBe('session')

    manager.unbindSession('b1')
    expect(manager.listInstances()[0].boundSessionId).toBeNull()
    expect(manager.listInstances()[0].ownerType).toBe('manual')
  })

  it('createForSession returns canonical bound instance', () => {
    const id1 = manager.createForSession('sess-1')
    const id2 = manager.createForSession('sess-1')
    const info = manager.listInstances()[0]

    expect(id1).toBe(id2)
    expect(info.ownerType).toBe('session')
    expect(info.ownerSessionId).toBe('sess-1')
    expect(manager.listInstances()).toHaveLength(1)
  })

  it('getOrCreateForSession reuses existing instance', () => {
    const id1 = manager.getOrCreateForSession('sess-1')
    const id2 = manager.getOrCreateForSession('sess-1')
    expect(id1).toBe(id2)
    expect(manager.listInstances()).toHaveLength(1)
  })

  it('createForSession reuses an unbound manual window before creating new', () => {
    manager.createInstance('manual-1')

    const id = manager.createForSession('sess-reuse')

    expect(id).toBe('manual-1')
    const info = manager.listInstances()[0]
    expect(info.ownerType).toBe('session')
    expect(info.ownerSessionId).toBe('sess-reuse')
    expect(info.boundSessionId).toBe('sess-reuse')
    expect(manager.listInstances()).toHaveLength(1)
  })

  describe('per-session storage partition (SUV-0041)', () => {
    it('creates session-owned windows on persist:browser-pane-<sessionId>', () => {
      const idA = manager.createForSession('sess-part-a')
      const idB = manager.createForSession('sess-part-b')

      const instA = (manager as any).instances.get(idA)
      const instB = (manager as any).instances.get(idB)
      expect(instA.partition).toBe('persist:browser-pane-sess-part-a')
      expect(instB.partition).toBe('persist:browser-pane-sess-part-b')
      expect(instA.partition).not.toBe(instB.partition)
    })

    it('manual windows keep the shared persist:browser-pane partition', () => {
      manager.createInstance('manual-shared-partition')
      const instance = (manager as any).instances.get('manual-shared-partition')
      expect(instance.partition).toBe('persist:browser-pane')
    })

    it('window and every view are constructed on the owner-derived partition and session', () => {
      // The isolation contract we own is that Electron receives distinct
      // partition names + session objects everywhere a webContents is
      // created — Electron guarantees the storage isolation from there.
      const id = manager.createForSession('sess-ctor', { workspaceId: 'ws-ctor' })
      const instance = (manager as any).instances.get(id)
      const expected = instance.partition
      expect(expected.startsWith('persist:browser-pane-')).toBe(true)

      const ses = partitionSessions.get(expected)
      expect(ses).toBeDefined()
      expect((instance.window as any)._ctorOpts?.webPreferences?.partition).toBe(expected)
      expect((instance.window as any)._ctorOpts?.webPreferences?.session).toBe(ses)
      for (const view of [instance.toolbarView, instance.pageView, instance.nativeOverlayView]) {
        expect((view as any)._ctorOpts?.webPreferences?.partition).toBe(expected)
        expect((view as any)._ctorOpts?.webPreferences?.session).toBe(ses)
      }
    })

    it('the same session id in two workspaces maps to two different partitions and windows', () => {
      // Session ids are only unique WITHIN a workspace (copied workspaces
      // preserve ids) — a bare-id partition would alias two sessions' storage.
      const idA = manager.createForSession('sess-dup', { workspaceId: 'ws-1' })
      const idB = manager.createForSession('sess-dup', { workspaceId: 'ws-2' })

      expect(idA).not.toBe(idB)
      const partA = (manager as any).instances.get(idA).partition
      const partB = (manager as any).instances.get(idB).partition
      expect(partA).not.toBe(partB)
    })

    it('a session never reclaims a same-id session\'s unbound window from another workspace', () => {
      const winA = manager.createForSession('sess-dup-reclaim', { workspaceId: 'ws-1' })
      manager.unbindAllForSession('sess-dup-reclaim')

      const winB = manager.getOrCreateForSession('sess-dup-reclaim', { workspaceId: 'ws-2' })
      expect(winB).not.toBe(winA)
      expect(manager.listInstances()).toHaveLength(2)
    })

    it('partition encoding is injective — a literal "_2f" cannot collide with an encoded "/"', () => {
      const id1 = manager.createForSession('a_2f')
      const id2 = manager.createForSession('a/')
      const part1 = (manager as any).instances.get(id1).partition
      const part2 = (manager as any).instances.get(id2).partition
      expect(part1).not.toBe(part2)
    })

    it('installs permission handlers and observers exactly once per partition', () => {
      // A session window gets its own fresh partition — its own init.
      // (Created first: an unbound manual window would otherwise be reused
      // for the session, and a reused window keeps its create-time partition.)
      manager.createForSession('sess-init')
      // Two manual windows share the same partition — one init, not two.
      manager.createInstance('manual-init-1')
      manager.createInstance('manual-init-2')

      const shared = partitionSessions.get('persist:browser-pane')
      const perSession = partitionSessions.get('persist:browser-pane-sess-init')
      expect(shared.setPermissionCheckHandler).toHaveBeenCalledTimes(1)
      expect(shared.setPermissionRequestHandler).toHaveBeenCalledTimes(1)
      expect(shared.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1)
      expect(shared.on).toHaveBeenCalledTimes(1)
      expect(perSession.setPermissionCheckHandler).toHaveBeenCalledTimes(1)
      expect(perSession.setPermissionRequestHandler).toHaveBeenCalledTimes(1)
      expect(perSession.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1)
      expect(perSession.on).toHaveBeenCalledTimes(1)
    })

    it('sanitizes remote owner keys into filesystem-safe partition names', async () => {
      // Remote sessions arrive through the capability dispatcher as owner
      // keys "remote:<workspaceId>:<sessionId>" — colons are invalid in the
      // on-disk partition directory name and must be encoded.
      const id = await (manager as any).dispatchCapability({
        v: 1,
        workspaceId: 'ws-remote',
        sessionId: 'sess-remote-1',
        method: 'getOrCreateForSession',
        args: ['sess-remote-1'],
      })

      const instance = (manager as any).instances.get(id)
      expect(instance.partition.startsWith('persist:browser-pane-')).toBe(true)
      // Exactly one colon — the one in the "persist:" scheme prefix.
      expect(instance.partition.split(':').length).toBe(2)
      expect(instance.sessionCreated).toBe(true)
      expect(instance.ownerSessionId).toBe('remote:ws-remote:sess-remote-1')
    })

    it('partition sanitization is deterministic per session', () => {
      const idA1 = manager.createForSession('remote:ws:a')
      manager.unbindAllForSession('remote:ws:a')
      const idA2 = manager.getOrCreateForSession('remote:ws:a')
      expect(idA2).toBe(idA1)

      const other = manager.createForSession('remote:ws:b')
      const partA = (manager as any).instances.get(idA1).partition
      const partB = (manager as any).instances.get(other).partition
      expect(partA).not.toBe(partB)
    })

    it('popups from a session window inherit the per-session partition', () => {
      const id = manager.createForSession('sess-popup')
      const instance = (manager as any).instances.get(id)
      const openHandler = instance.pageView.webContents.setWindowOpenHandler.mock.calls[0][0]

      const result = openHandler({
        url: 'https://accounts.google.com/o/oauth2/v2/auth',
        disposition: 'new-popup',
        frameName: 'oauth-popup',
      })

      expect(result.action).toBe('allow')
      expect(result.overrideBrowserWindowOptions?.webPreferences?.partition).toBe('persist:browser-pane-sess-popup')
    })
  })

  describe('workspaceId stamping', () => {
    it('createForSession with workspaceId stamps the field on a new instance', () => {
      const id = manager.createForSession('sess-ws', { workspaceId: 'ws-alpha' })
      const info = manager.listInstances().find((i) => i.id === id)
      expect(info?.workspaceId).toBe('ws-alpha')
    })

    it('createForSession without workspaceId defaults to null', () => {
      const id = manager.createForSession('sess-plain')
      const info = manager.listInstances().find((i) => i.id === id)
      expect(info?.workspaceId).toBeNull()
    })

    it('manual createInstance with no options leaves workspaceId null (unbound window)', () => {
      manager.createInstance('manual-ws')
      const info = manager.listInstances().find((i) => i.id === 'manual-ws')
      expect(info?.workspaceId).toBeNull()
    })

    it('manual createInstance accepts workspaceId option (TopBar manual open)', () => {
      // The browser-pane CREATE handler passes ctx.workspaceId so TopBar-
      // opened windows stay scoped to the workspace the user clicked from,
      // rather than being broadcast to every workspace.
      manager.createInstance('manual-scoped', { workspaceId: 'ws-toolbar' })
      const info = manager.listInstances().find((i) => i.id === 'manual-scoped')
      expect(info?.workspaceId).toBe('ws-toolbar')
    })

    it('reusing an unbound manual window adopts the new binder workspace', () => {
      manager.createInstance('manual-reuse')
      expect(manager.listInstances().find((i) => i.id === 'manual-reuse')?.workspaceId).toBeNull()

      const id = manager.createForSession('sess-reuse-ws', { workspaceId: 'ws-beta' })
      expect(id).toBe('manual-reuse')

      const info = manager.listInstances().find((i) => i.id === 'manual-reuse')
      expect(info?.workspaceId).toBe('ws-beta')
      expect(info?.ownerSessionId).toBe('sess-reuse-ws')
    })

    it('bindSession with workspaceId overwrites the instance workspaceId', () => {
      manager.createInstance('bind-ws')
      manager.bindSession('bind-ws', 'sess-bound', { workspaceId: 'ws-gamma' })
      const info = manager.listInstances().find((i) => i.id === 'bind-ws')
      expect(info?.workspaceId).toBe('ws-gamma')
      expect(info?.boundSessionId).toBe('sess-bound')
    })

    it('setAgentControl backfills workspaceId when previously null', () => {
      // Legacy path: instance was created without a workspace, then the overlay
      // path supplies it. Backfill should stamp it.
      manager.createInstance('legacy-overlay')
      manager.bindSession('legacy-overlay', 'sess-legacy')
      manager.setAgentControl('sess-legacy', { displayName: 'browser_navigate' }, { workspaceId: 'ws-delta' })

      const info = manager.listInstances().find((i) => i.id === 'legacy-overlay')
      expect(info?.workspaceId).toBe('ws-delta')
    })

    it('toInfo emits workspaceId on the DTO', () => {
      manager.createForSession('sess-dto', { workspaceId: 'ws-epsilon' })
      const dto = manager.listInstances().find((i) => i.ownerSessionId === 'sess-dto')
      expect(dto).toBeDefined()
      expect(dto).toHaveProperty('workspaceId', 'ws-epsilon')
    })

    describe('cross-workspace reuse', () => {
      it('does NOT reuse an unbound session window from another workspace', () => {
        // Session in workspace A opens a window, then its turn ends — the
        // unbind path sets ownerType='manual' and clears boundSessionId, but
        // workspaceId stays = A. A session in workspace B asking for a window
        // must NOT pick it up; that would "move" the window across workspaces.
        const wsA = manager.createForSession('sess-a', { workspaceId: 'ws-a' })
        manager.unbindAllForSession('sess-a')

        // Sanity: instance is now unbound + manual but retains workspaceId=A.
        const after = manager.listInstances().find((i) => i.id === wsA)
        expect(after?.boundSessionId).toBeNull()
        expect(after?.ownerType).toBe('manual')
        expect(after?.workspaceId).toBe('ws-a')

        const wsB = manager.createForSession('sess-b', { workspaceId: 'ws-b' })
        expect(wsB).not.toBe(wsA)
        expect(manager.listInstances()).toHaveLength(2)

        // Workspace-A's window still belongs to A.
        const stillA = manager.listInstances().find((i) => i.id === wsA)
        expect(stillA?.workspaceId).toBe('ws-a')
      })

      it('DOES reuse an unbound window for the same session next turn', () => {
        // The legitimate reuse: session-A ends a turn, leaves an unbound
        // window behind; session-A's next turn re-binds it. (Since SUV-0042
        // this is owner-scoped — another session in the same workspace no
        // longer qualifies; see the owner-scoped reuse suite.)
        const original = manager.createForSession('sess-a1', { workspaceId: 'ws-a' })
        manager.unbindAllForSession('sess-a1')

        const reused = manager.createForSession('sess-a1', { workspaceId: 'ws-a' })
        expect(reused).toBe(original)
        expect(manager.listInstances()).toHaveLength(1)
      })

      it('lets any workspace adopt a truly unbound (workspaceId=null) manual window', () => {
        manager.createInstance('manual-anyworkspace')
        expect(manager.listInstances().find((i) => i.id === 'manual-anyworkspace')?.workspaceId).toBeNull()

        const adopted = manager.createForSession('sess-c', { workspaceId: 'ws-c' })
        expect(adopted).toBe('manual-anyworkspace')
        expect(manager.listInstances().find((i) => i.id === 'manual-anyworkspace')?.workspaceId).toBe('ws-c')
      })

      it('does NOT reuse a workspaceId=null unbound window when allowReuseManual=false', () => {
        // Remote-bridge dispatcher path: every lifecycle call passes
        // allowReuseManual=false so a stale window from before workspace
        // stamping (workspaceId=null) cannot get hijacked by a remote agent
        // for an unrelated workspace.
        manager.createInstance('legacy-unstamped')
        expect(manager.listInstances().find((i) => i.id === 'legacy-unstamped')?.workspaceId).toBeNull()

        const fresh = manager.createForSession('sess-d', {
          workspaceId: 'ws-d',
          allowReuseManual: false,
        })
        expect(fresh).not.toBe('legacy-unstamped')
        // Legacy window is left untouched.
        expect(manager.listInstances().find((i) => i.id === 'legacy-unstamped')?.workspaceId).toBeNull()
        // A new instance was created for the remote session.
        expect(manager.listInstances().find((i) => i.id === fresh)?.ownerSessionId).toBe('sess-d')
      })
    })
  })

  describe('owner-scoped window reuse (SUV-0042)', () => {
    it('never hands session A\'s unbound window to session B in the same workspace', () => {
      // Regression for the pre-SUV-0042 cross-adoption: A's turn ends, the
      // window is unbound (ownerType='manual', ownerSessionId retained), and
      // B's getOrCreateForSession in the SAME workspace used to adopt it.
      const winA = manager.createForSession('sess-owner-a', { workspaceId: 'ws-shared' })
      manager.unbindAllForSession('sess-owner-a')

      const after = manager.listInstances().find((i) => i.id === winA)
      expect(after?.boundSessionId).toBeNull()
      expect(after?.ownerType).toBe('manual')
      expect(after?.ownerSessionId).toBe('sess-owner-a')

      const winB = manager.getOrCreateForSession('sess-owner-b', { workspaceId: 'ws-shared' })
      expect(winB).not.toBe(winA)
      expect(manager.listInstances()).toHaveLength(2)
      // A's window still remembers A as its last owner.
      expect(manager.listInstances().find((i) => i.id === winA)?.ownerSessionId).toBe('sess-owner-a')
    })

    it('a session re-binds the same instance id across alternating turns of two sessions', () => {
      const winA = manager.createForSession('sess-alt-a', { workspaceId: 'ws-alt' })
      const winB = manager.createForSession('sess-alt-b', { workspaceId: 'ws-alt' })
      expect(winA).not.toBe(winB)

      // Turn ends for both; both windows drop into the unbound pool.
      manager.unbindAllForSession('sess-alt-a')
      manager.unbindAllForSession('sess-alt-b')

      // Next turns re-bind each session's own former window regardless of order.
      expect(manager.getOrCreateForSession('sess-alt-b', { workspaceId: 'ws-alt' })).toBe(winB)
      expect(manager.getOrCreateForSession('sess-alt-a', { workspaceId: 'ws-alt' })).toBe(winA)
      expect(manager.listInstances()).toHaveLength(2)
    })

    it('a user-opened ownerless window is still adoptable by a session', () => {
      manager.createInstance('user-ownerless')
      const adopted = manager.createForSession('sess-adopt', { workspaceId: 'ws-any' })
      expect(adopted).toBe('user-ownerless')
    })

    it('prefers the session\'s own former window over an ownerless manual window', () => {
      const own = manager.createForSession('sess-prefer', { workspaceId: 'ws-p' })
      manager.unbindAllForSession('sess-prefer')
      manager.createInstance('ownerless-competitor')

      expect(manager.getOrCreateForSession('sess-prefer', { workspaceId: 'ws-p' })).toBe(own)
    })

    it('does not reclaim a destroyed former window; creates fresh instead', () => {
      const winA = manager.createForSession('sess-destroyed-own', { workspaceId: 'ws-x' })
      manager.unbindAllForSession('sess-destroyed-own')
      const instance = (manager as any).instances.get(winA)
      instance.window.isDestroyed = mock(() => true)

      const next = manager.getOrCreateForSession('sess-destroyed-own', { workspaceId: 'ws-x' })
      expect(next).not.toBe(winA)
    })
  })

  it('navigate normalizes hostnames to https', async () => {
    manager.createInstance('nav-1')
    await manager.navigate('nav-1', 'example.com')
    const instance = (manager as any).instances.get('nav-1')
    expect(instance.pageView.webContents.loadURL).toHaveBeenCalledWith('https://example.com')
  })

  it('navigate treats plain text as search query', async () => {
    manager.createInstance('nav-2')
    await manager.navigate('nav-2', 'craft agents browser tools')
    const instance = (manager as any).instances.get('nav-2')
    expect(instance.pageView.webContents.loadURL).toHaveBeenCalledWith(
      'https://duckduckgo.com/?q=craft%20agents%20browser%20tools'
    )
  })

  it('clears navigation timeout timer on success', async () => {
    manager.createInstance('nav-timeout')

    const originalClearTimeout = globalThis.clearTimeout
    const clearTimeoutSpy = mock((handle: Parameters<typeof clearTimeout>[0]) => originalClearTimeout(handle))
    ;(globalThis as any).clearTimeout = clearTimeoutSpy

    try {
      await manager.navigate('nav-timeout', 'https://example.com')
      expect(clearTimeoutSpy.mock.calls.length).toBeGreaterThan(0)
    } finally {
      ;(globalThis as any).clearTimeout = originalClearTimeout
    }
  })

  it('focus brings the instance window to front', () => {
    manager.createInstance('f1')
    manager.focus('f1')

    const instance = (manager as any).instances.get('f1')
    instance.window._emit('ready-to-show')

    expect(instance.window.show).toHaveBeenCalled()
    expect(instance.window.focus).toHaveBeenCalled()
  })

  it('dedupes repeated focus calls before ready-to-show', () => {
    manager.createInstance('f2')

    manager.focus('f2')
    manager.focus('f2')
    manager.focus('f2')

    const instance = (manager as any).instances.get('f2')
    instance.window._emit('ready-to-show')

    expect(instance.window.show.mock.calls.length).toBe(1)
    expect(instance.window.focus.mock.calls.length).toBe(1)
  })

  it('cancels deferred pre-ready focus when hide happens first', () => {
    manager.createInstance('f-hide-race')

    manager.focus('f-hide-race')
    manager.hide('f-hide-race')

    const instance = (manager as any).instances.get('f-hide-race')
    const showCallsBeforeReady = instance.window.show.mock.calls.length
    const focusCallsBeforeReady = instance.window.focus.mock.calls.length

    instance.window._emit('ready-to-show')

    expect(instance.window.show.mock.calls.length).toBe(showCallsBeforeReady)
    expect(instance.window.focus.mock.calls.length).toBe(focusCallsBeforeReady)
  })

  it('user close hides window and keeps instance alive', () => {
    manager.createInstance('h1')
    const instance = (manager as any).instances.get('h1')

    const closeEvent = { preventDefault: mock(() => {}) }
    instance.window._emit('close', closeEvent)

    expect(closeEvent.preventDefault).toHaveBeenCalled()
    expect(instance.window.hide).toHaveBeenCalled()
    expect(manager.listInstances()).toHaveLength(1)
    expect(manager.listInstances()[0].isVisible).toBe(false)
  })

  it('does not intercept close when destroy is explicit', () => {
    manager.createInstance('h-explicit-destroy')
    const instance = (manager as any).instances.get('h-explicit-destroy')

    ;(manager as any).destroyingIds.add('h-explicit-destroy')

    const closeEvent = { preventDefault: mock(() => {}) }
    instance.window._emit('close', closeEvent)

    expect(closeEvent.preventDefault).not.toHaveBeenCalled()
    expect(instance.window.hide).not.toHaveBeenCalled()
  })

  it('still destroys instance when cleanup throws', () => {
    manager.createInstance('destroy-cleanup-throw')
    const instance = (manager as any).instances.get('destroy-cleanup-throw')

    ;(manager as any).updateNativeOverlayState = () => {
      throw new Error('mock overlay cleanup failure')
    }

    expect(() => manager.destroyInstance('destroy-cleanup-throw')).not.toThrow()
    expect(instance.window.destroy).toHaveBeenCalledTimes(1)
    expect(manager.listInstances()).toHaveLength(0)
  })

  it('emits removed callback when window closes', () => {
    const removed: string[] = []
    manager.onRemoved((id) => removed.push(id))
    manager.createInstance('r1')

    const instance = (manager as any).instances.get('r1')
    instance.window._emit('closed')

    expect(removed).toEqual(['r1'])
    expect(manager.listInstances()).toHaveLength(0)
  })

  it('retries toolbar load and recovers', async () => {
    toolbarLoadFailuresRemaining = 2
    manager.createInstance('retry-toolbar')

    await Bun.sleep(1400)

    const toolbarWindow = createdWindows[0]
    const fileAttempts = toolbarWindow.webContents.loadFile.mock.calls.length
    const toolbarUrlAttempts = toolbarWindow.webContents.loadURL.mock.calls
      .filter((args: [string]) => args[0]?.includes('browser-toolbar.html')).length
    const totalAttempts = fileAttempts + toolbarUrlAttempts

    expect(totalAttempts).toBe(3)
    expect(toolbarWindow.webContents.loadURL).not.toHaveBeenCalledWith(expect.stringContaining('data:text/html'))
  })

  it('loads toolbar fallback page after retry exhaustion', async () => {
    toolbarLoadFailuresRemaining = 20
    manager.createInstance('fallback-toolbar')

    await Bun.sleep(3200)

    const toolbarWindow = createdWindows[0]
    const fileAttempts = toolbarWindow.webContents.loadFile.mock.calls.length
    const toolbarUrlAttempts = toolbarWindow.webContents.loadURL.mock.calls
      .filter((args: [string]) => args[0]?.includes('browser-toolbar.html')).length
    const totalAttempts = fileAttempts + toolbarUrlAttempts

    expect(totalAttempts).toBe(5)
    expect(toolbarWindow.webContents.loadURL).toHaveBeenCalledWith(expect.stringContaining('data:text/html'))
  })

  it('captures and filters console entries', () => {
    manager.createInstance('console-1')
    const instance = (manager as any).instances.get('console-1')
    // Off the app's empty-state page, whose console output is never logged
    instance.pageView.webContents._emit('did-start-navigation', 'https://example.com/', false, true)

    instance.pageView.webContents._emit('console-message', 2, 'warn message')
    instance.pageView.webContents._emit('console-message', 3, 'error message')

    const allEntries = manager.getConsoleLogs('console-1', { level: 'all', limit: 10 })
    expect(allEntries).toHaveLength(2)

    const warnEntries = manager.getConsoleLogs('console-1', { level: 'warn', limit: 10 })
    expect(warnEntries).toHaveLength(1)
    expect(warnEntries[0].message).toBe('warn message')
  })

  it('applies observer theme signal and skips regular console logging for it', () => {
    manager.createInstance('theme-signal')
    const instance = (manager as any).instances.get('theme-signal')
    instance.themeObserverToken = 'tok-1'

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-1:#123456')

    expect(manager.listInstances().find(i => i.id === 'theme-signal')?.themeColor).toBe('#123456')
    expect(manager.getConsoleLogs('theme-signal', { level: 'all', limit: 10 })).toHaveLength(0)
  })

  it('dedupes repeated observer theme signals', () => {
    manager.createInstance('theme-dedupe')
    const instance = (manager as any).instances.get('theme-dedupe')
    instance.themeObserverToken = 'tok-2'

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-2:#445566')
    const sendCallsAfterFirst = instance.window.webContents.send.mock.calls.length

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-2:#445566')
    const sendCallsAfterSecond = instance.window.webContents.send.mock.calls.length

    expect(sendCallsAfterSecond).toBe(sendCallsAfterFirst)
  })

  it('ignores observer theme signals from stale token', () => {
    manager.createInstance('theme-stale-token')
    const instance = (manager as any).instances.get('theme-stale-token')
    instance.themeObserverToken = 'tok-current'
    instance.themeColor = '#aaaaaa'

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-old:#bbccdd')

    expect(manager.listInstances().find(i => i.id === 'theme-stale-token')?.themeColor).toBe('#aaaaaa')
  })

  it('clears theme on explicit null sentinel signal', () => {
    manager.createInstance('theme-null')
    const instance = (manager as any).instances.get('theme-null')
    instance.themeObserverToken = 'tok-null'

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-null:#223344')
    expect(manager.listInstances().find(i => i.id === 'theme-null')?.themeColor).toBe('#223344')

    instance.pageView.webContents._emit('console-message', 1, '__craft_theme_color__:tok-null:__NULL__')
    expect(manager.listInstances().find(i => i.id === 'theme-null')?.themeColor).toBeNull()
  })

  it('replays toolbar state with theme color when window is shown', () => {
    manager.createInstance('theme-show-replay')
    const instance = (manager as any).instances.get('theme-show-replay')

    instance.currentUrl = 'https://example.com'
    instance.title = 'Example'
    instance.canGoBack = true
    instance.canGoForward = false
    instance.themeColor = '#123456'

    const sendsBeforeShow = instance.window.webContents.send.mock.calls.length
    instance.window._emit('show')

    const sendCallsAfterShow = instance.window.webContents.send.mock.calls.slice(sendsBeforeShow)
    expect(sendCallsAfterShow).toContainEqual([
      'browser-toolbar:state-update',
      {
        url: 'https://example.com',
        title: 'Example',
        isLoading: false,
        canGoBack: true,
        canGoForward: false,
        themeColor: '#123456',
      },
    ])
  })

  it('replays full toolbar state when toolbar renderer finishes loading', () => {
    toolbarLoadFailuresRemaining = 20
    manager.createInstance('toolbar-finish-load-replay')
    const instance = (manager as any).instances.get('toolbar-finish-load-replay')

    instance.currentUrl = 'https://craft.do'
    instance.title = 'Craft'
    instance.isLoading = true
    instance.canGoBack = true
    instance.canGoForward = true
    instance.themeColor = '#654321'

    instance.toolbarView.webContents.getURL = mock(() => 'http://localhost:5173/browser-toolbar.html?instanceId=toolbar-finish-load-replay')

    const sendsBeforeFinishLoad = instance.window.webContents.send.mock.calls.length
    instance.toolbarView.webContents._emit('did-finish-load')

    const sendCallsAfterFinishLoad = instance.window.webContents.send.mock.calls.slice(sendsBeforeFinishLoad)
    expect(sendCallsAfterFinishLoad).toContainEqual([
      'browser-toolbar:state-update',
      {
        url: 'https://craft.do',
        title: 'Craft',
        isLoading: true,
        canGoBack: true,
        canGoForward: true,
        themeColor: '#654321',
      },
    ])
  })

  it('does not mark toolbar ready for about:blank did-finish-load', () => {
    toolbarLoadFailuresRemaining = 20
    manager.createInstance('toolbar-ignore-about-blank')
    const instance = (manager as any).instances.get('toolbar-ignore-about-blank')

    instance.toolbarView.webContents.getURL = mock(() => 'about:blank')
    instance.toolbarView.webContents._emit('did-finish-load')

    expect(instance.toolbarReady).toBe(false)
  })

  it('marks toolbar ready for fallback data page did-finish-load', () => {
    toolbarLoadFailuresRemaining = 20
    manager.createInstance('toolbar-fallback-ready')
    const instance = (manager as any).instances.get('toolbar-fallback-ready')

    instance.toolbarView.webContents.getURL = mock(() => 'data:text/html;charset=UTF-8,%3Chtml%3E%3C%2Fhtml%3E')
    instance.toolbarView.webContents._emit('did-finish-load')

    expect(instance.toolbarReady).toBe(true)
  })

  it('keeps focus deferred until a valid toolbar document loads', () => {
    toolbarLoadFailuresRemaining = 20
    manager.createInstance('toolbar-focus-guard')
    const instance = (manager as any).instances.get('toolbar-focus-guard')

    manager.focus('toolbar-focus-guard')
    expect(instance.pendingShowOnReady).toBe(true)
    expect(instance.window.show).toHaveBeenCalledTimes(0)

    instance.toolbarView.webContents.getURL = mock(() => 'about:blank')
    instance.toolbarView.webContents._emit('did-finish-load')
    expect(instance.window.show).toHaveBeenCalledTimes(0)

    instance.toolbarView.webContents.getURL = mock(() => 'file:///mock/renderer/browser-toolbar.html')
    instance.toolbarView.webContents._emit('did-finish-load')

    expect(instance.toolbarReady).toBe(true)
    expect(instance.window.show).toHaveBeenCalledTimes(1)
    expect(instance.window.focus).toHaveBeenCalledTimes(1)
  })

  it('runs early theme extraction shortly after navigation', async () => {
    manager.createInstance('theme-early')
    const instance = (manager as any).instances.get('theme-early')
    instance.pageView.webContents.executeJavaScript = mock(async () => '#0f1e2d')

    instance.pageView.webContents._emit('did-navigate', 'https://example.com')

    await Bun.sleep(140)

    expect(manager.listInstances().find(i => i.id === 'theme-early')?.themeColor).toBe('#0f1e2d')
  })

  it('clears pending in-page theme timer on full navigation', async () => {
    manager.createInstance('theme-timer-clear')
    const instance = (manager as any).instances.get('theme-timer-clear')

    instance.pageView.webContents._emit('did-navigate-in-page', 'https://example.com/route-a')
    await Bun.sleep(0)
    expect(instance.inPageThemeTimer).not.toBeNull()

    instance.pageView.webContents._emit('did-navigate', 'https://example.com/full-nav')
    expect(instance.inPageThemeTimer).toBeNull()
  })

  it('throws when screenshot capture returns empty NativeImage', async () => {
    manager.createInstance('screenshot-empty-image')
    const instance = (manager as any).instances.get('screenshot-empty-image')
    instance.pageView.webContents.capturePage = mock(async () => ({
      isEmpty: () => true,
      getSize: () => ({ width: 0, height: 0 }),
      resize: function() { return this },
      toPNG: () => Buffer.from('ignored'),
      toJPEG: () => Buffer.from('ignored'),
    }))

    await expect(manager.screenshot('screenshot-empty-image')).rejects.toThrow('Failed to capture screenshot: empty image buffer')
  })

  it('throws when screenshot capture returns empty PNG buffer', async () => {
    manager.createInstance('screenshot-empty-png')
    const instance = (manager as any).instances.get('screenshot-empty-png')
    instance.pageView.webContents.capturePage = mock(async () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 2400, height: 1800 }),
      resize: function() { return this },
      toPNG: () => Buffer.alloc(0),
      toJPEG: () => Buffer.alloc(0),
    }))

    await expect(manager.screenshot('screenshot-empty-png')).rejects.toThrow('Failed to capture screenshot: empty image buffer')
  })

  it('recovers screenshot via non-disruptive inactive reveal and restores hidden state', async () => {
    manager.createInstance('screenshot-rescue-success')
    const instance = (manager as any).instances.get('screenshot-rescue-success')

    let captureCalls = 0
    instance.pageView.webContents.capturePage = mock(async () => {
      captureCalls += 1
      if (captureCalls <= 3) {
        return {
          isEmpty: () => true,
          getSize: () => ({ width: 0, height: 0 }),
          resize: function() { return this },
          toPNG: () => Buffer.alloc(0),
          toJPEG: () => Buffer.alloc(0),
        }
      }

      const img = {
        isEmpty: () => false,
        getSize: () => ({ width: 2400, height: 1800 }),
        resize: () => img,
        toPNG: () => Buffer.from('rescued-png'),
        toJPEG: (_q: number) => Buffer.from('rescued-jpeg'),
      }
      return img
    })

    const result = await manager.screenshot('screenshot-rescue-success', { includeMetadata: true })

    expect(result.imageBuffer.toString()).toBe('rescued-png')
    expect(instance.window.showInactive).toHaveBeenCalledTimes(1)
    expect(instance.window.focus).not.toHaveBeenCalled()
    expect(instance.window.hide).toHaveBeenCalled()
    expect(result.metadata?.warnings?.some((w: string) => w.includes('shown invisibly'))).toBe(true)
    // Invisible and click-through while shown, then restored
    expect(instance.window.setOpacity.mock.calls).toEqual([[0], [1]])
    expect(instance.window.setIgnoreMouseEvents.mock.calls).toEqual([[true], [false]])
    expect(instance.window.setAlwaysOnTop.mock.calls).toEqual([[true, 'floating'], [false]])
  })

  it('throws when region screenshot capture returns empty NativeImage', async () => {
    manager.createInstance('region-empty-image')
    const instance = (manager as any).instances.get('region-empty-image')
    instance.pageView.webContents.capturePage = mock(async () => ({
      isEmpty: () => true,
      getSize: () => ({ width: 0, height: 0 }),
      resize: function() { return this },
      toPNG: () => Buffer.from('ignored'),
      toJPEG: () => Buffer.from('ignored'),
    }))

    await expect(manager.screenshotRegion('region-empty-image', { x: 10, y: 20, width: 120, height: 80 })).rejects.toThrow(
      'Failed to capture region screenshot: empty image buffer'
    )
  })

  it('throws when region screenshot capture returns empty PNG buffer', async () => {
    manager.createInstance('region-empty-png')
    const instance = (manager as any).instances.get('region-empty-png')
    instance.pageView.webContents.capturePage = mock(async () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 2400, height: 1800 }),
      resize: function() { return this },
      toPNG: () => Buffer.alloc(0),
      toJPEG: () => Buffer.alloc(0),
    }))

    await expect(manager.screenshotRegion('region-empty-png', { x: 10, y: 20, width: 120, height: 80 })).rejects.toThrow(
      'Failed to capture region screenshot: empty image buffer'
    )
  })

  it('captures screenshot region from ref target', async () => {
    manager.createInstance('region-ref')
    const result = await manager.screenshotRegion('region-ref', { ref: '@e1' })

    expect(result.imageBuffer).toBeInstanceOf(Buffer)
    expect(result.metadata?.targetMode).toBe('ref')
  })

  it('captures screenshot region from selector target', async () => {
    manager.createInstance('region-selector')
    const result = await manager.screenshotRegion('region-selector', { selector: 'div.card', padding: 4 })

    expect(result.imageBuffer).toBeInstanceOf(Buffer)
    expect(result.metadata?.targetMode).toBe('selector')
  })

  it('throws for ambiguous screenshot region target modes', async () => {
    manager.createInstance('region-ambiguous')

    await expect(
      manager.screenshotRegion('region-ambiguous', { ref: '@e1', selector: 'div.card' })
    ).rejects.toThrow('Region screenshot target is ambiguous')
  })

  it('throws when selector target cannot be resolved', async () => {
    manager.createInstance('region-selector-missing')
    const instance = (manager as any).instances.get('region-selector-missing')
    instance.cdp.getElementGeometryBySelector = mock(async () => {
      throw new Error('No element found for selector "div.missing"')
    })

    await expect(
      manager.screenshotRegion('region-selector-missing', { selector: 'div.missing' })
    ).rejects.toThrow('No element found for selector "div.missing"')
  })

  it('throws when resolved region is outside viewport', async () => {
    manager.createInstance('region-oob')

    await expect(
      manager.screenshotRegion('region-oob', { x: 5000, y: 5000, width: 100, height: 100 })
    ).rejects.toThrow('Resolved screenshot region is outside the current viewport')
  })

  it('resizes browser window viewport and returns effective applied size', () => {
    manager.createInstance('resize-1')
    const resized = manager.windowResize('resize-1', 1280, 720)

    const instance = (manager as any).instances.get('resize-1')
    expect(instance.window.setContentSize).toHaveBeenCalledWith(1280, 768)
    expect(resized).toEqual({ width: 1280, height: 720 })
  })

  it('returns effective viewport size when min window constraints apply', () => {
    manager.createInstance('resize-min')
    const resized = manager.windowResize('resize-min', 200, 200)

    // BrowserWindow minHeight is 500, toolbar is 48, so effective viewport height is 452.
    expect(resized).toEqual({ width: 700, height: 452 })
  })

  // Found 2026-10-11: parallel sessions each opened their own Google sign-in popup, though all
  // browser windows share one cookie partition.
  describe('sign-in popups across browser windows', () => {
    const HANDLER = 'https://liza.firebaseapp.com/__/auth/handler?providerId=google.com'
    const openHandlerOf = (instance: any) => instance.pageView.webContents.setWindowOpenHandler.mock.calls[0][0]

    it('lets one open sign-in popup serve every window', () => {
      manager.createInstance('signin-a')
      manager.createInstance('signin-b')
      const a = (manager as any).instances.get('signin-a')
      const b = (manager as any).instances.get('signin-b')
      const popupWindow = createMockWindow({ width: 520, height: 720 })
      emitDidCreateWindow(a.pageView.webContents, popupWindow, { url: HANDLER })

      expect(openHandlerOf(b)({ url: HANDLER, disposition: 'new-popup' })).toEqual({ action: 'deny' })
      expect(popupWindow.moveTop).toHaveBeenCalledTimes(1)
      // Other popups, and the owner's own retries, still open.
      expect(openHandlerOf(b)({ url: 'https://example.com/share', disposition: 'new-popup' }).action).toBe('allow')
      expect(openHandlerOf(a)({ url: HANDLER, disposition: 'new-popup' }).action).toBe('allow')

      popupWindow.destroy() // closed: the next window may sign in itself
      expect(openHandlerOf(b)({ url: HANDLER, disposition: 'new-popup' }).action).toBe('allow')
    })

    it('tells the agent what a click did with popups', async () => {
      manager.createInstance('signin-owner')
      manager.createInstance('signin-click')
      const owner = (manager as any).instances.get('signin-owner')
      const clicker = (manager as any).instances.get('signin-click')
      const geometry = { ref: '@e1', box: { x: 0, y: 0, width: 10, height: 10 }, clickPoint: { x: 5, y: 5 }, via: 'mouse' }

      owner.cdp.clickElement = mock(async () => {
        emitDidCreateWindow(owner.pageView.webContents, createMockWindow(), { url: HANDLER })
        return geometry
      })
      const opened = await manager.clickElement('signin-owner', '@e1')
      // fork: an opened popup is a controllable child instance ("Popup opened: <id>" in the
      // runtime), so the manager never says browser_tool cannot control it.
      expect(opened.popup).toBeUndefined()

      clicker.cdp.clickElement = mock(async () => {
        openHandlerOf(clicker)({ url: HANDLER, disposition: 'new-popup' })
        return geometry
      })
      const joined = await manager.clickElement('signin-click', '@e1')
      expect(joined.popup).toContain('already open from another browser window (signin-owner)')

      clicker.cdp.clickElement = mock(async () => geometry)
      expect((await manager.clickElement('signin-click', '@e1')).popup).toBeUndefined()
    })

    it('does not share a sign-in popup across session partitions (D10)', () => {
      const aId = manager.createForSession('sess-signin-a', { workspaceId: 'ws-signin' })
      const bId = manager.createForSession('sess-signin-b', { workspaceId: 'ws-signin' })
      const a = (manager as any).instances.get(aId)
      const b = (manager as any).instances.get(bId)
      expect(a.partition).not.toBe(b.partition)
      const popupWindow = createMockWindow({ width: 520, height: 720 })
      emitDidCreateWindow(a.pageView.webContents, popupWindow, { url: HANDLER })

      // B cannot use A's cookies, so it must get its own sign-in window.
      expect(openHandlerOf(b)({ url: HANDLER, disposition: 'new-popup' }).action).toBe('allow')
      expect(popupWindow.moveTop).not.toHaveBeenCalled()
    })

    it('recognizes sign-in popup URLs', () => {
      expect(isSignInPopupUrl(HANDLER)).toBe(true)
      expect(isSignInPopupUrl('https://accounts.google.com/o/oauth2/v2/auth?x=1')).toBe(true)
      expect(isSignInPopupUrl('https://github.com/login/oauth/authorize')).toBe(true)
      expect(isSignInPopupUrl('https://app.example.com/login')).toBe(true)
      expect(isSignInPopupUrl('https://example.com/share?u=1')).toBe(false)
      expect(isSignInPopupUrl('https://example.com/authors')).toBe(false)
    })
  })

  // Found 2026-10-11: the network log of a site's window also held the app's own localhost:5173
  // requests (its empty-state page), and console entries from the previous site.
  describe('console and network logs', () => {
    const electron = () => require('electron') as any
    const observers = () => {
      const results = electron().session.fromPartition.mock.results
      for (let i = results.length - 1; i >= 0; i--) {
        const ses = results[i].value
        const before = ses.webRequest.onBeforeRequest.mock.calls[0]?.[0]
        if (before) return { before, completed: ses.webRequest.onCompleted.mock.calls[0][0] }
      }
      throw new Error('no partition observers registered')
    }

    it('skips the empty-state page and keeps only the current site', async () => {
      manager.createInstance('logs')
      const instance = (manager as any).instances.get('logs')
      const wc = instance.pageView.webContents
      const { before, completed } = observers()
      let id = 0
      const request = (url: string) => {
        const details = { id: ++id, url, webContentsId: wc.id, method: 'GET', statusCode: 200, resourceType: 'script' }
        before(details, () => {})
        completed(details)
      }
      const navigate = async (url: string) => {
        await Bun.sleep(2) // distinct millisecond timestamps
        wc._emit('did-start-navigation', url, false, true)
        await Bun.sleep(1)
        request(url)
        await wc.loadURL(url)
        wc._emit('did-navigate', url)
      }
      const urls = () => manager.getNetworkLogs('logs').map((entry: any) => entry.url)

      // The empty-state page (the Vite dev server in development) is loaded first.
      request('http://localhost:5173/@vite/client')
      wc._emit('console-message', 1, '[vite] connected.')
      expect(urls()).toEqual([])
      expect(manager.getConsoleLogs('logs')).toEqual([])

      await navigate('https://slack.com/invite')
      wc._emit('console-message', 2, 'slack warning')
      await navigate('https://slack.com/welcome') // same site: history kept
      expect(urls()).toEqual(['https://slack.com/invite', 'https://slack.com/welcome'])

      await navigate('https://platform.example.com/')
      request('https://platform.example.com/app.js')
      expect(urls()).toEqual(['https://platform.example.com/', 'https://platform.example.com/app.js'])
      expect(manager.getConsoleLogs('logs')).toEqual([])
    })
  })

  it('annotates the elements on screen, not the first ones in the document', async () => {
    manager.createInstance('annotate-viewport')
    const instance = (manager as any).instances.get('annotate-viewport')
    const box = (y: number, height = 20) => ({ x: 10, y, width: 100, height })
    const boxes: Record<string, { x: number; y: number; width: number; height: number }> = {
      '@e1': box(-200), // scrolled past
      '@e2': box(100),
      '@e3': box(2000), // below the fold
      '@e4': box(300, 0), // collapsed
    }
    instance.cdp.getAccessibilitySnapshot = mock(async () => ({ url: 'https://example.com', title: 'Example', nodes: Object.keys(boxes).map((ref) => ({ ref, role: 'button', name: ref })) }))
    instance.cdp.getElementGeometry = mock(async (ref: string) => ({ ref, box: boxes[ref], clickPoint: { x: 60, y: boxes[ref]!.y + 10 } }))
    instance.cdp.getViewportMetrics = mock(async () => ({ width: 1000, height: 800, dpr: 1, scrollX: 0, scrollY: 0 }))

    const result = await manager.screenshot('annotate-viewport', { annotate: true })

    expect((result.metadata?.targets as Array<{ ref: string }>).map((t) => t.ref)).toEqual(['@e2'])
  })

  // Found 2026-10-11: screenshots of a hidden window showed an old frame. A throttled background
  // page stops painting and capturePage copies its last composited frame.
  describe('captures of a hidden page', () => {
    const image = (label: string) => {
      const img = {
        isEmpty: () => false,
        getSize: () => ({ width: 2400, height: 1800 }),
        resize: () => img,
        toPNG: () => Buffer.from(label),
        toJPEG: (_q: number) => Buffer.from(label),
      }
      return img
    }
    /** The paint probe never resolves until `paints()` is called (a hidden, throttled page). */
    const paintProbe = (instance: any) => {
      let painting = false
      const original = instance.pageView.webContents.executeJavaScript
      instance.pageView.webContents.executeJavaScript = mock(async (expr: string) => {
        if (!expr.includes('requestAnimationFrame')) return original(expr)
        return painting ? true : new Promise(() => {})
      })
      return { paints: () => { painting = true } }
    }

    it('lets the page render for the capture and throttles it again afterwards', async () => {
      manager.createInstance('cap-throttle')
      const instance = (manager as any).instances.get('cap-throttle')

      await manager.screenshot('cap-throttle')

      expect(instance.pageView.webContents.setBackgroundThrottling.mock.calls).toEqual([[false], [true]])
      expect(instance.rendersWhileHidden).toBe(false)
    })

    it('keeps the page rendering while an agent controls the window', () => {
      manager.createInstance('cap-agent')
      manager.bindSession('cap-agent', 'sess-cap')
      const instance = (manager as any).instances.get('cap-agent')

      manager.setAgentControl('sess-cap', { displayName: 'Browser' })
      expect(instance.pageView.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(false)

      manager.clearAgentControl('sess-cap')
      expect(instance.pageView.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(true)
    })

    it('skips hidden captures of a page that is not painting and reveals it briefly instead', async () => {
      manager.createInstance('cap-stale')
      const instance = (manager as any).instances.get('cap-stale')
      const probe = paintProbe(instance)
      instance.window.showInactive = mock(() => { probe.paints() })
      instance.pageView.webContents.capturePage = mock(async (_rect: unknown, opts: unknown) => image(opts ? 'stale-hidden' : 'fresh'))

      const result = await manager.screenshot('cap-stale')

      expect(result.imageBuffer.toString()).toBe('fresh')
      expect(instance.pageView.webContents.capturePage).toHaveBeenCalledTimes(1)
      expect(instance.window.showInactive).toHaveBeenCalledTimes(1)
      expect(instance.window.hide).toHaveBeenCalled()
      // Raw screenshots report warnings without includeMetadata.
      expect(result.metadata?.warnings?.some((w: string) => w.includes('shown invisibly'))).toBe(true)
    })

    // setOpacity does nothing on Linux, so a transparent reveal would flash the window there.
    it('parks the window beyond every display on Linux instead of making it transparent', async () => {
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
      Object.defineProperty(process, 'platform', { value: 'linux' })
      try {
        manager.createInstance('cap-linux')
        const instance = (manager as any).instances.get('cap-linux')
        const probe = paintProbe(instance)
        instance.window.showInactive = mock(() => { probe.paints() })

        await manager.screenshot('cap-linux')

        expect(instance.window.setOpacity).not.toHaveBeenCalled()
        expect(instance.window.setPosition).toHaveBeenCalledWith(4580, 60) // right of both displays
        expect(instance.window.setSkipTaskbar.mock.calls).toEqual([[true], [false]])
        expect(instance.window.setBounds).toHaveBeenCalledWith({ x: 40, y: 60, width: 1200, height: 900 })
        expect(instance.window.hide).toHaveBeenCalled()
      } finally {
        Object.defineProperty(process, 'platform', platform)
      }
    })

    it('warns when even a reveal produced no new frame', async () => {
      manager.createInstance('cap-never')
      const instance = (manager as any).instances.get('cap-never')
      paintProbe(instance)

      const result = await manager.screenshot('cap-never')

      expect(result.metadata?.warnings).toContain('The page did not paint a new frame, so this capture may show an older one.')
    })
  })

  describe('agent control overlay', () => {
    it('setAgentControl activates native overlay on bound instance', async () => {
      manager.createInstance('ac-1')
      manager.bindSession('ac-1', 'sess-1')

      manager.setAgentControl('sess-1', { displayName: 'Navigate Page', intent: 'Loading example.com' })
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-1')
      expect(instance.agentControl).toEqual({
        active: true,
        sessionId: 'sess-1',
        displayName: 'Navigate Page',
        intent: 'Loading example.com',
      })
      expect(instance.nativeOverlayView.webContents.executeJavaScript).toHaveBeenCalled()
      expect(instance.nativeOverlayView.webContents.focus).not.toHaveBeenCalled()
      expect(manager.listInstances().find(i => i.id === 'ac-1')?.agentControlActive).toBe(true)
    })

    it('keeps native overlay visible for active session control', async () => {
      manager.createInstance('ac-idle')
      manager.bindSession('ac-idle', 'sess-idle')

      manager.setAgentControl('sess-idle', {
        displayName: 'Browser',
        intent: 'Session controls this window',
      })
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-idle')
      expect(instance.nativeOverlayView.setBounds).toHaveBeenCalledWith({ x: 0, y: 48, width: 1200, height: 852 })
      expect(instance.nativeOverlayView.webContents.focus).not.toHaveBeenCalled()
      expect(manager.listInstances().find(i => i.id === 'ac-idle')?.agentControlActive).toBe(true)
    })

    it('emits state change when agent control is set and cleared', () => {
      const stateEvents: any[] = []
      manager.onStateChange((info) => stateEvents.push(info))

      manager.createInstance('ac-state')
      manager.bindSession('ac-state', 'sess-state')

      manager.setAgentControl('sess-state', { displayName: 'Browser Snapshot' })
      manager.clearAgentControl('sess-state')

      const acStateEvents = stateEvents.filter((event) => event.id === 'ac-state')
      expect(acStateEvents.some((event) => event.agentControlActive === true)).toBe(true)
      expect(acStateEvents.some((event) => event.agentControlActive === false)).toBe(true)
    })

    it('reapplies native overlay after did-stop-loading while control is active', async () => {
      manager.createInstance('ac-reapply')
      manager.bindSession('ac-reapply', 'sess-reapply')

      manager.setAgentControl('sess-reapply', { displayName: 'Navigate Page', intent: 'Loading example.com' })
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-reapply')
      const callCountAfterSet = instance.nativeOverlayView.webContents.executeJavaScript.mock.calls.length

      instance.pageView.webContents._emit('did-stop-loading')
      await Promise.resolve()

      expect(instance.nativeOverlayView.webContents.executeJavaScript.mock.calls.length).toBeGreaterThan(callCountAfterSet)
    })

    it('reapplies native overlay after hide/show while control is active', async () => {
      manager.createInstance('ac-show-reapply')
      manager.bindSession('ac-show-reapply', 'sess-show-reapply')

      manager.setAgentControl('sess-show-reapply', { displayName: 'Click Button', intent: 'Clicking submit' })
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-show-reapply')
      const callCountAfterSet = instance.nativeOverlayView.webContents.executeJavaScript.mock.calls.length

      instance.window._emit('hide')
      instance.window._emit('show')
      await Promise.resolve()

      expect(instance.nativeOverlayView.webContents.executeJavaScript.mock.calls.length).toBeGreaterThan(callCountAfterSet)
    })

    it('setAgentControl uses fallback label when no intent', async () => {
      manager.createInstance('ac-2')
      manager.bindSession('ac-2', 'sess-2')

      manager.setAgentControl('sess-2', { displayName: 'Browser Snapshot' })
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-2')
      const calls = instance.nativeOverlayView.webContents.executeJavaScript.mock.calls
      expect(calls.length).toBeGreaterThan(0)
      expect(String(calls[calls.length - 1][0])).toContain('Browser Snapshot')
    })

    it('setAgentControl uses default label when no metadata', async () => {
      manager.createInstance('ac-3')
      manager.bindSession('ac-3', 'sess-3')

      manager.setAgentControl('sess-3', {})
      await Promise.resolve()

      const instance = (manager as any).instances.get('ac-3')
      const calls = instance.nativeOverlayView.webContents.executeJavaScript.mock.calls
      expect(calls.length).toBeGreaterThan(0)
      expect(String(calls[calls.length - 1][0])).toContain('Agent is working…')
    })

    it('clearAgentControl dismisses native overlay', () => {
      manager.createInstance('ac-4')
      manager.bindSession('ac-4', 'sess-4')

      manager.setAgentControl('sess-4', { displayName: 'Click Button', intent: 'Clicking submit' })
      manager.clearAgentControl('sess-4')

      const instance = (manager as any).instances.get('ac-4')
      expect(instance.agentControl).toBeNull()
      expect(instance.nativeOverlayView.setBounds).toHaveBeenCalledWith({ x: 0, y: 0, width: 0, height: 0 })
    })

    it('clearAgentControl is a no-op when not active', () => {
      manager.createInstance('ac-5')
      manager.bindSession('ac-5', 'sess-5')

      manager.clearAgentControl('sess-5')

      const instance = (manager as any).instances.get('ac-5')
      expect(instance.nativeOverlayView.webContents.executeJavaScript).not.toHaveBeenCalled()
    })

    it('clearVisualsForSession resets agent control state', async () => {
      manager.createInstance('ac-6')
      manager.bindSession('ac-6', 'sess-6')

      manager.setAgentControl('sess-6', { displayName: 'Fill Input', intent: 'Typing email' })
      await manager.clearVisualsForSession('sess-6')

      const instance = (manager as any).instances.get('ac-6')
      expect(instance.agentControl).toBeNull()
      expect(instance.nativeOverlayView.setBounds).toHaveBeenCalledWith({ x: 0, y: 0, width: 0, height: 0 })
    })

    it('setAgentControl ignores unbound sessions', () => {
      manager.createInstance('ac-7')

      manager.setAgentControl('nonexistent-session', { displayName: 'Test' })

      const instance = (manager as any).instances.get('ac-7')
      expect(instance.agentControl).toBeNull()
      expect(instance.nativeOverlayView.webContents.executeJavaScript).not.toHaveBeenCalled()
    })

    it('navigate does not trigger overlay by itself', async () => {
      manager.createInstance('ac-8')
      manager.bindSession('ac-8', 'sess-8')

      await manager.navigate('ac-8', 'https://example.com')

      const instance = (manager as any).instances.get('ac-8')
      expect(instance.agentControl).toBeNull()
      expect(instance.nativeOverlayView.webContents.executeJavaScript).not.toHaveBeenCalled()
    })
  })

  describe('idle TTL reaper (SUV-0044)', () => {
    const HOUR = 60 * 60_000

    function armReaper(ttlByWorkspace: Record<string, number> | number) {
      manager.startIdleReaper((workspaceId) =>
        typeof ttlByWorkspace === 'number'
          ? ttlByWorkspace
          : (ttlByWorkspace[workspaceId ?? ''] ?? 60))
      manager.stopIdleReaper() // resolver stays; no live timer during tests
    }

    it('destroys a hidden unbound session-created window past the TTL', () => {
      armReaper(60)
      const id = manager.createForSession('sess-reap', { workspaceId: 'ws-r' })
      manager.unbindAllForSession('sess-reap')
      const instance = (manager as any).instances.get(id)

      // Precondition pins the predicate: after turn-end unbind BOTH mutable
      // ownership fields say "manual window that once belonged to a session".
      expect(instance.ownerType).toBe('manual')
      expect(instance.ownerSessionId).toBe('sess-reap')
      expect(instance.sessionCreated).toBe(true)
      expect(instance.isVisible).toBe(false)

      instance.lastActivityAt = Date.now() - HOUR - 60_000
      const reaped = (manager as any).sweepIdleBrowserInstances()

      expect(reaped).toEqual([id])
      expect(manager.listInstances()).toHaveLength(0)
    })

    it('never reaps a user-opened window — even after a session adopted and released it', () => {
      armReaper(60)
      manager.createInstance('user-window')
      // A session adopts the ownerless user window, then its turn ends.
      const adopted = manager.createForSession('sess-adopter', { workspaceId: 'ws-r' })
      expect(adopted).toBe('user-window')
      manager.unbindAllForSession('sess-adopter')

      const instance = (manager as any).instances.get('user-window')
      // The mutable ownership fields now look exactly like a former session
      // window — ownerSessionId is stamped. Only sessionCreated tells the truth.
      expect(instance.ownerSessionId).toBe('sess-adopter')
      expect(instance.ownerType).toBe('manual')
      expect(instance.sessionCreated).toBe(false)

      instance.lastActivityAt = Date.now() - 10 * HOUR
      const reaped = (manager as any).sweepIdleBrowserInstances()

      expect(reaped).toEqual([])
      expect(manager.listInstances()).toHaveLength(1)
    })

    it('TTL 0 disables reaping', () => {
      armReaper(0)
      const id = manager.createForSession('sess-ttl0')
      manager.unbindAllForSession('sess-ttl0')
      ;(manager as any).instances.get(id).lastActivityAt = Date.now() - 100 * HOUR

      expect((manager as any).sweepIdleBrowserInstances()).toEqual([])
      expect(manager.listInstances()).toHaveLength(1)
    })

    it('bound windows survive the sweep regardless of idle time', () => {
      armReaper(60)
      const id = manager.createForSession('sess-bound-survive')
      const instance = (manager as any).instances.get(id)
      expect(instance.boundSessionId).toBe('sess-bound-survive')
      instance.lastActivityAt = Date.now() - 10 * HOUR

      expect((manager as any).sweepIdleBrowserInstances()).toEqual([])
    })

    it('visible windows survive the sweep', () => {
      armReaper(60)
      const id = manager.createForSession('sess-visible-survive')
      manager.unbindAllForSession('sess-visible-survive')
      const instance = (manager as any).instances.get(id)
      instance.isVisible = true
      instance.lastActivityAt = Date.now() - 10 * HOUR

      expect((manager as any).sweepIdleBrowserInstances()).toEqual([])
    })

    it('mid-command windows (in-flight op count > 0) survive the sweep', async () => {
      armReaper(60)
      const id = manager.createForSession('sess-midcmd')
      manager.unbindAllForSession('sess-midcmd')
      const instance = (manager as any).instances.get(id)
      instance.lastActivityAt = Date.now() - 10 * HOUR

      let resolveOp!: () => void
      instance.cdp.getAccessibilitySnapshot = mock(
        () => new Promise((resolve) => { resolveOp = () => resolve({ url: '', title: '', nodes: [] }) }),
      )
      const pending = manager.getAccessibilitySnapshot(id)
      expect(instance.inFlightOps).toBe(1)

      expect((manager as any).sweepIdleBrowserInstances()).toEqual([])
      expect(manager.listInstances()).toHaveLength(1)

      resolveOp()
      await pending
      expect(instance.inFlightOps).toBe(0)
    })

    it('a completed operation resets the idle clock', async () => {
      armReaper(60)
      const id = manager.createForSession('sess-op-resets')
      manager.unbindAllForSession('sess-op-resets')
      const instance = (manager as any).instances.get(id)
      instance.lastActivityAt = Date.now() - 10 * HOUR

      instance.pageView.webContents.executeJavaScript = mock(async () => 'ok')
      await manager.evaluate(id, '1 + 1')

      expect((manager as any).sweepIdleBrowserInstances()).toEqual([])
    })

    it('active-download windows survive the sweep', () => {
      armReaper(60)
      const id = manager.createForSession('sess-download')
      manager.unbindAllForSession('sess-download')
      const instance = (manager as any).instances.get(id)
      instance.lastActivityAt = Date.now() - 10 * HOUR
      instance.downloads.push({
        id: 'dl-active', timestamp: Date.now(), url: 'https://example.com/big.zip',
        filename: 'big.zip', state: 'started', bytesReceived: 10, totalBytes: 100,
        mimeType: 'application/zip',
      })

      expect((manager as any).sweepIdleBrowserInstances()).toEqual([])
    })

    it('network-active windows survive the sweep', () => {
      armReaper(60)
      const id = manager.createForSession('sess-network')
      manager.unbindAllForSession('sess-network')
      const instance = (manager as any).instances.get(id)
      instance.lastActivityAt = Date.now() - 10 * HOUR
      instance.pageView.webContents.id = 777
      instance.pageWebContentsId = 777
      ;(manager as any).inFlightRequestIdsByWebContentsId.set(777, new Set([1, 2]))

      expect((manager as any).sweepIdleBrowserInstances()).toEqual([])
    })

    it('resolves the TTL per workspace', () => {
      armReaper({ 'ws-never': 0, 'ws-short': 30 })
      const keep = manager.createForSession('sess-ws-never', { workspaceId: 'ws-never' })
      const reap = manager.createForSession('sess-ws-short', { workspaceId: 'ws-short' })
      manager.unbindAllForSession('sess-ws-never')
      manager.unbindAllForSession('sess-ws-short')
      ;(manager as any).instances.get(keep).lastActivityAt = Date.now() - HOUR
      ;(manager as any).instances.get(reap).lastActivityAt = Date.now() - HOUR

      const reaped = (manager as any).sweepIdleBrowserInstances()
      expect(reaped).toEqual([reap])
      expect(manager.listInstances().map((i) => i.id)).toEqual([keep])
    })

    it('the reap log names the instance and reason', () => {
      armReaper(60)
      const id = manager.createForSession('sess-reap-log')
      manager.unbindAllForSession('sess-reap-log')
      ;(manager as any).instances.get(id).lastActivityAt = Date.now() - 2 * HOUR

      expect((manager as any).sweepIdleBrowserInstances()).toEqual([id])

      const reapLine = mockMainLogInfo.mock.calls
        .map((c) => String(c[0]))
        .find((line) => line.includes('idle-reap destroying'))
      expect(reapLine).toBeDefined()
      expect(reapLine).toContain(`instance=${id}`)
      expect(reapLine).toContain('reason=idle-ttl')
    })

    it('an invalid persisted TTL never reaps (fail-safe), even with the idle window expired', () => {
      // Workspace config.json is user-editable and loaded through a type
      // assertion — a string TTL would make the idle comparison NaN-false.
      ;(manager as any).idleReaperTtlResolver = () => 'never' as unknown as number
      const id = manager.createForSession('sess-bad-ttl')
      manager.unbindAllForSession('sess-bad-ttl')
      ;(manager as any).instances.get(id).lastActivityAt = Date.now() - 100 * HOUR

      expect((manager as any).sweepIdleBrowserInstances()).toEqual([])
      expect(manager.listInstances()).toHaveLength(1)
    })

    it('a completed network request resets the idle clock, and redirects leave no in-flight residue', () => {
      armReaper(60)
      const id = manager.createForSession('sess-net-reset', { workspaceId: 'ws-net' })
      manager.unbindAllForSession('sess-net-reset')
      const instance = (manager as any).instances.get(id)
      instance.pageView.webContents.id = 4242
      instance.pageWebContentsId = 4242
      // Off the app's empty-state page: its requests are internal and never logged.
      instance.onInternalPage = false

      const ses = partitionSessions.get(instance.partition)
      const onBeforeRequest = ses.webRequest.onBeforeRequest.mock.calls[0][0]
      const onCompleted = ses.webRequest.onCompleted.mock.calls[0][0]

      instance.lastActivityAt = Date.now() - 10 * HOUR

      // A redirect chain re-fires onBeforeRequest for the SAME request id.
      onBeforeRequest({ webContentsId: 4242, id: 7 }, () => {})
      onBeforeRequest({ webContentsId: 4242, id: 7 }, () => {})
      expect((manager as any).sweepIdleBrowserInstances()).toEqual([]) // network-active

      // One terminal completion must fully drain the tracking (id-set, not a
      // counter) AND start a new idle period.
      onCompleted({ webContentsId: 4242, id: 7, method: 'GET', url: 'https://example.com/x', statusCode: 200, resourceType: 'xhr' })
      expect((manager as any).inFlightRequestIdsByWebContentsId.get(4242)?.size ?? 0).toBe(0)
      expect(Date.now() - instance.lastActivityAt).toBeLessThan(5_000)
      expect((manager as any).sweepIdleBrowserInstances()).toEqual([]) // fresh idle clock

      // Once genuinely idle again, the window IS reaped — no permanent residue.
      instance.lastActivityAt = Date.now() - 2 * HOUR
      expect((manager as any).sweepIdleBrowserInstances()).toEqual([id])
    })

    it('sweep is a no-op before startIdleReaper wires a TTL resolver', () => {
      const id = manager.createForSession('sess-unarmed')
      manager.unbindAllForSession('sess-unarmed')
      ;(manager as any).instances.get(id).lastActivityAt = Date.now() - 100 * HOUR

      expect((manager as any).sweepIdleBrowserInstances()).toEqual([])
    })
  })

  describe('destroyed-window guards (SUV-0043)', () => {
    it('command dispatched against a destroyed window returns the clear closed error', async () => {
      manager.createInstance('guard-destroyed')
      const instance = (manager as any).instances.get('guard-destroyed')
      instance.window.isDestroyed = mock(() => true)

      await expect(manager.navigate('guard-destroyed', 'https://example.com'))
        .rejects.toThrow('Browser window was closed (instance: guard-destroyed)')
      // Stale entry is dropped from the map.
      expect((manager as any).instances.has('guard-destroyed')).toBe(false)
    })

    it('window destroyed WHILE a command is in flight surfaces the closed error, not the raw Electron text', async () => {
      manager.createInstance('guard-midflight')
      const instance = (manager as any).instances.get('guard-midflight')
      instance.cdp.clickElement = mock(async () => {
        instance.window.isDestroyed = mock(() => true)
        throw new TypeError('Object has been destroyed')
      })

      await expect(manager.clickElement('guard-midflight', '@e1'))
        .rejects.toThrow('Browser window was closed (instance: guard-midflight)')
    })

    it('translates a raw "Object has been destroyed" rejection even when the destroy flag lags', async () => {
      manager.createInstance('guard-raw-error')
      const instance = (manager as any).instances.get('guard-raw-error')
      instance.pageView.webContents.executeJavaScript = mock(async () => {
        throw new Error('Object has been destroyed')
      })

      await expect(manager.evaluate('guard-raw-error', 'document.title'))
        .rejects.toThrow('Browser window was closed (instance: guard-raw-error)')
    })

    it('screenshotRegion on a destroyed window throws the closed error (was previously unguarded)', async () => {
      manager.createInstance('guard-region')
      const instance = (manager as any).instances.get('guard-region')
      instance.window.isDestroyed = mock(() => true)

      await expect(manager.screenshotRegion('guard-region', { x: 0, y: 0, width: 10, height: 10 }))
        .rejects.toThrow('Browser window was closed (instance: guard-region)')
    })

    it('waitFor bails with the closed error instead of polling a dead window to timeout', async () => {
      manager.createInstance('guard-wait')
      const instance = (manager as any).instances.get('guard-wait')

      const wait = manager.waitFor('guard-wait', { kind: 'url', value: 'never-matches', timeoutMs: 5_000 })
      instance.window.isDestroyed = mock(() => true)

      const started = Date.now()
      await expect(wait).rejects.toThrow('Browser window was closed (instance: guard-wait)')
      expect(Date.now() - started).toBeLessThan(2_000)
    })

    it('does not bind a session to a destroyed window and drops the stale entry', () => {
      manager.createInstance('guard-bind')
      const instance = (manager as any).instances.get('guard-bind')
      instance.window.isDestroyed = mock(() => true)

      manager.bindSession('guard-bind', 'sess-guard')

      expect((manager as any).instances.has('guard-bind')).toBe(false)
    })

    it('detectSecurityChallenge on a destroyed window throws the closed error, not a benign result', async () => {
      manager.createInstance('guard-challenge')
      const instance = (manager as any).instances.get('guard-challenge')
      instance.window.isDestroyed = mock(() => true)

      await expect(manager.detectSecurityChallenge('guard-challenge'))
        .rejects.toThrow('Browser window was closed (instance: guard-challenge)')
    })

    it('detectSecurityChallenge does not swallow a mid-probe teardown', async () => {
      manager.createInstance('guard-challenge-mid')
      const instance = (manager as any).instances.get('guard-challenge-mid')
      instance.currentUrl = 'https://example.com/'
      instance.pageView.webContents.isLoading = mock(() => false)
      instance.pageView.webContents.executeJavaScript = mock(async () => {
        throw new Error('Object has been destroyed')
      })

      await expect(manager.detectSecurityChallenge('guard-challenge-mid'))
        .rejects.toThrow('Browser window was closed (instance: guard-challenge-mid)')
    })

    it('window destroyed during a click navigation wait rejects with the closed error and keeps the op in flight until then', async () => {
      manager.createInstance('guard-navwait')
      const instance = (manager as any).instances.get('guard-navwait')

      const pending = manager.clickElement('guard-navwait', '@e1', { waitFor: 'navigation', timeoutMs: 30_000 })
      await Bun.sleep(0)
      // The whole command — click plus wait — counts as one in-flight op.
      expect(instance.inFlightOps).toBe(1)

      instance.pageView.webContents._emit('destroyed')
      await expect(pending).rejects.toThrow('Browser window was closed (instance: guard-navwait)')
      expect(instance.inFlightOps).toBe(0)
    })

    it('waitFor holds the in-flight op count for its entire duration', async () => {
      manager.createInstance('guard-wait-op')
      const instance = (manager as any).instances.get('guard-wait-op')

      const pending = manager.waitFor('guard-wait-op', { kind: 'url', value: 'target', timeoutMs: 2_000, pollMs: 25 })
      await Bun.sleep(60)
      expect(instance.inFlightOps).toBe(1)

      instance.currentUrl = 'https://example.com/target'
      await pending
      expect(instance.inFlightOps).toBe(0)
    })

    it('non-destroy errors pass through untranslated', async () => {
      manager.createInstance('guard-passthrough')
      const instance = (manager as any).instances.get('guard-passthrough')
      instance.cdp.clickElement = mock(async () => { throw new Error('No element found for ref @e404') })

      await expect(manager.clickElement('guard-passthrough', '@e404'))
        .rejects.toThrow('No element found for ref @e404')
    })
  })

  describe('security challenge detection', () => {
    const NONE = { detected: false, provider: 'none', signals: [], suspected: false }
    const ordinaryPage = {
      readyState: 'complete',
      title: 'Example',
      cfChallengeOptions: false,
      challengeForm: false,
      challengeStage: false,
      text: 'Welcome',
      frames: [],
      turnstile: [],
      pxCaptcha: null,
      overlayOpen: false,
    }
    const interstitial = { ...ordinaryPage, title: 'Just a moment...', cfChallengeOptions: true }

    /** A settled page whose page script returns `pages` in turn; the confirm delay is stubbed out. */
    function setUpPage(id: string, pages: unknown[], options: { loading?: boolean } = {}) {
      manager.createInstance(id)
      const instance = (manager as any).instances.get(id)
      instance.currentUrl = 'https://example.com/'
      instance.pageView.webContents.isLoading = mock(() => options.loading ?? false)
      let call = 0
      instance.pageView.webContents.executeJavaScript = mock(async () => pages[Math.min(call++, pages.length - 1)])
      const sleep = mock(async (_ms: number) => {})
      ;(manager as any).sleep = sleep
      return { instance, sleep }
    }

    it('gives no verdict while the page is loading', async () => {
      const { instance, sleep } = setUpPage('sc-loading', [interstitial], { loading: true })

      expect(await manager.detectSecurityChallenge('sc-loading')).toEqual(NONE)
      expect(instance.pageView.webContents.executeJavaScript).not.toHaveBeenCalled()
      expect(sleep).not.toHaveBeenCalled()
    })

    it('does not flag a sparse page that shows no challenge', async () => {
      const { instance, sleep } = setUpPage('sc-sparse', [{ ...ordinaryPage, text: 'Invalid connect link' }])
      instance.cdp.getAccessibilitySnapshot = mock(async () => ({
        url: 'https://example.com/',
        title: 'Example',
        nodes: [
          { ref: '@e1', role: 'heading', name: 'Invalid connect link' },
          { ref: '@e2', role: 'paragraph', name: 'Ask for a new one.' },
          { ref: '@e3', role: 'link', name: 'Home' },
        ],
      }))

      expect(await manager.detectSecurityChallenge('sc-sparse')).toEqual({ ...NONE, signals: ['ax:near-empty(1/3)'] })
      expect(sleep).not.toHaveBeenCalled()
    })

    it('reports a challenge only after a second look confirms it', async () => {
      const { SECURITY_CHALLENGE_CONFIRM_DELAY_MS } = await import('../security-challenge')
      const { instance, sleep } = setUpPage('sc-confirmed', [interstitial, interstitial])

      const verdict = await manager.detectSecurityChallenge('sc-confirmed')

      expect(verdict).toEqual({ detected: true, provider: 'cloudflare', signals: ['js:cf-chl-opt', 'title:just-a-moment'], suspected: false })
      expect(sleep).toHaveBeenCalledTimes(1)
      expect(sleep).toHaveBeenCalledWith(SECURITY_CHALLENGE_CONFIRM_DELAY_MS)
      expect(instance.pageView.webContents.executeJavaScript).toHaveBeenCalledTimes(2)
    })

    it('drops a verdict that does not hold on the second look', async () => {
      const { sleep } = setUpPage('sc-passed', [interstitial, ordinaryPage])

      expect(await manager.detectSecurityChallenge('sc-passed')).toEqual(NONE)
      expect(sleep).toHaveBeenCalledTimes(1)
    })

    it('gives no verdict when the URL changes while facts are collected', async () => {
      const { instance } = setUpPage('sc-moved', [])
      instance.pageView.webContents.executeJavaScript = mock(async () => {
        instance.currentUrl = 'https://example.com/next'
        return interstitial
      })

      expect(await manager.detectSecurityChallenge('sc-moved')).toEqual(NONE)
    })

    it('gives no verdict when the page script fails or the instance is gone', async () => {
      const { instance } = setUpPage('sc-script-error', [])
      instance.pageView.webContents.executeJavaScript = mock(async () => { throw new Error('Script failed to execute') })

      expect(await manager.detectSecurityChallenge('sc-script-error')).toEqual(NONE)
      // fork (SUV-0043): a missing instance is a command error, not a benign "no challenge".
      await expect(manager.detectSecurityChallenge('sc-missing')).rejects.toThrow(/not found|closed/)
    })
  })

  describe('failed interaction tracking', () => {
    it('clickElement records failed lastAction on error', async () => {
      manager.createInstance('fail-click')
      const instance = (manager as any).instances.get('fail-click')
      instance.cdp.clickElement = mock(async () => { throw new Error('click failed') })

      await expect(manager.clickElement('fail-click', '@e1')).rejects.toThrow('click failed')

      expect(instance.lastAction).toMatchObject({
        tool: 'browser_click',
        ref: '@e1',
        status: 'failed',
      })
    })

    it('fillElement records failed lastAction on error', async () => {
      manager.createInstance('fail-fill')
      const instance = (manager as any).instances.get('fail-fill')
      instance.cdp.fillElement = mock(async () => { throw new Error('fill failed') })

      await expect(manager.fillElement('fail-fill', '@e2', 'hello')).rejects.toThrow('fill failed')

      expect(instance.lastAction).toMatchObject({
        tool: 'browser_fill',
        ref: '@e2',
        status: 'failed',
      })
    })

    it('selectOption records failed lastAction on error', async () => {
      manager.createInstance('fail-select')
      const instance = (manager as any).instances.get('fail-select')
      instance.cdp.selectOption = mock(async () => { throw new Error('select failed') })

      await expect(manager.selectOption('fail-select', '@e3', 'opt-1')).rejects.toThrow('select failed')

      expect(instance.lastAction).toMatchObject({
        tool: 'browser_select',
        ref: '@e3',
        status: 'failed',
      })
    })
  })
})

// Regression for OSS #1059: closing a popup destroys its BrowserWindow, after
// which reading `webContents` throws "Object has been destroyed". Cleanup used
// to read it, so the popup stayed registered, the parent's teardown threw before
// removing the instance, and every later browser_tool call hit the dead window.
describe('BrowserPaneManager popup teardown after the popup window was destroyed', () => {
  let manager: InstanceType<typeof BrowserPaneManager>

  beforeEach(() => {
    createdWindows.length = 0
    toolbarLoadFailuresRemaining = 0
    manager = new BrowserPaneManager()
  })

  /** Make a mock window behave like a destroyed Electron BrowserWindow. */
  function markDestroyed(win: any): void {
    win.isDestroyed = mock(() => true)
    Object.defineProperty(win, 'webContents', {
      configurable: true,
      get() {
        throw new Error('Object has been destroyed')
      },
    })
  }

  function openPopup(parentId: string) {
    const instance = (manager as any).instances.get(parentId)
    const popupWindow = createMockWindow({ width: 520, height: 720 })
    emitDidCreateWindow(instance.pageView.webContents, popupWindow, { url: 'https://accounts.google.com/signin' })
    return popupWindow
  }

  it('unregisters a popup whose window is already destroyed when closed fires', () => {
    manager.createInstance('popup-closed')
    const popupWindow = openPopup('popup-closed')
    const popupWcId = popupWindow.webContents.id
    expect((manager as any).popupParentByWebContentsId.get(popupWcId)).toBe('popup-closed')

    markDestroyed(popupWindow)
    expect(() => popupWindow._emit('closed')).not.toThrow()

    expect((manager as any).popupParentByWebContentsId.has(popupWcId)).toBe(false)
    expect((manager as any).popupWindowsByParentInstanceId.has('popup-closed')).toBe(false)
  })

  it('terminating the parent after closing a popup removes the instance and allows a fresh one', () => {
    const removed: string[] = []
    manager.onRemoved((id) => removed.push(id))
    manager.createInstance('popup-then-terminate')
    const popupWindow = openPopup('popup-then-terminate')

    markDestroyed(popupWindow)
    popupWindow._emit('closed')

    expect(() => manager.destroyInstance('popup-then-terminate')).not.toThrow()
    expect(manager.listInstances()).toHaveLength(0)
    // The pop-up is an instance of its own, removed when it closed.
    expect(removed).toHaveLength(2)
    expect(removed[0]).toMatch(/^popup-then-terminate-popup-\d+$/)
    expect(removed[1]).toBe('popup-then-terminate')

    // The next browser_tool open must get a working window.
    manager.createInstance('popup-then-terminate')
    expect(manager.listInstances()).toHaveLength(1)
  })

  it('tears down a parent whose still-registered popup was destroyed out of band', () => {
    manager.createInstance('popup-stale')
    const popupWindow = openPopup('popup-stale')
    // Destroyed without `closed` reaching us (e.g. crash of the popup renderer).
    markDestroyed(popupWindow)

    expect(() => manager.destroyInstance('popup-stale')).not.toThrow()
    expect(manager.listInstances()).toHaveLength(0)
    expect(popupWindow.destroy).not.toHaveBeenCalled()
    expect((manager as any).popupWindowsByParentInstanceId.has('popup-stale')).toBe(false)
  })

  it('removes the instance even when a teardown step throws', () => {
    const removed: string[] = []
    manager.onRemoved((id) => removed.push(id))
    manager.createInstance('teardown-throws')
    const instance = (manager as any).instances.get('teardown-throws')
    instance.cdp.detach = mock(() => {
      throw new Error('Object has been destroyed')
    })

    expect(() => manager.destroyInstance('teardown-throws')).not.toThrow()
    expect(manager.listInstances()).toHaveLength(0)
    expect(removed).toEqual(['teardown-throws'])
  })

  it('resolves instances by page webContents id without touching destroyed webContents', () => {
    manager.createInstance('lookup-safe')
    const instance = (manager as any).instances.get('lookup-safe')
    const wcId = instance.pageWebContentsId
    Object.defineProperty(instance.pageView, 'webContents', {
      configurable: true,
      get() {
        throw new Error('Object has been destroyed')
      },
    })
    expect((manager as any).findInstanceByPageWebContentsId(wcId)).toBe(instance)
    expect((manager as any).findInstanceByPageWebContentsId(wcId + 1000)).toBeUndefined()
  })
})

// Pop-ups a page opens with window.open become child instances of the session
// that owns the opener: listed with a parent, targeted after `focus`, gone
// (with targeting back on the opener) once closed, and never offered to
// another session.
describe('BrowserPaneManager page pop-ups as child instances', () => {
  let manager: InstanceType<typeof BrowserPaneManager>

  beforeEach(() => {
    createdWindows.length = 0
    partitionSessions.clear()
    toolbarLoadFailuresRemaining = 0
    manager = new BrowserPaneManager()
  })

  /** Simulate the page calling window.open: Electron creates the window and fires did-create-window. */
  function openPopupFrom(instanceId: string, url = 'https://example.com/popup') {
    const opener = (manager as any).instances.get(instanceId)
    const popupWindow = createMockWindow({ width: 520, height: 720 })
    emitDidCreateWindow(opener.pageWebContents, popupWindow, { url })
    const popupInfo = manager.listInstances().find((w) => w.parentInstanceId === instanceId && w.url === url)
    if (!popupInfo) throw new Error('pop-up was not registered')
    return { popupWindow, popupId: popupInfo.id }
  }

  it('registers a pop-up as a listed child instance owned by the opener session', () => {
    const openerId = manager.createForSession('sess-a', { workspaceId: 'ws-1' })
    const { popupId } = openPopupFrom(openerId)

    const list = manager.listInstances()
    expect(list).toHaveLength(2)
    const popup = list.find((w) => w.id === popupId)!
    expect(popupId).toMatch(new RegExp(`^${openerId}-popup-\\d+$`))
    expect(popup.parentInstanceId).toBe(openerId)
    expect(popup.url).toBe('https://example.com/popup')
    expect(popup.boundSessionId).toBe('sess-a')
    expect(popup.ownerSessionId).toBe('sess-a')
    expect(popup.workspaceId).toBe('ws-1')
    expect(list.find((w) => w.id === openerId)!.parentInstanceId).toBeNull()

    const opener = (manager as any).instances.get(openerId)
    const popupInstance = (manager as any).instances.get(popupId)
    expect(popupInstance.partition).toBe(opener.partition)
  })

  // CBR-372 (2026-12-10): browser windows came on screen and took keyboard focus while an agent
  // browsed in the background. Reproduced in Electron 39.2.7: a pop-up created visible, or shown
  // while it is a child of a hidden window, puts that hidden window on screen with it.
  describe('background work stays off screen', () => {
    const openHandlerOf = (instance: any) => instance.pageWebContents.setWindowOpenHandler.mock.calls[0][0]
    const markReady = (instance: any) => {
      instance.toolbarView.webContents.getURL = mock(() => 'file:///mock/renderer/browser-toolbar.html')
      instance.toolbarView.webContents._emit('did-finish-load')
    }

    it('creates every pop-up hidden and without a native parent', () => {
      const openerId = manager.createForSession('sess-a')
      const opener = (manager as any).instances.get(openerId)
      const result = openHandlerOf(opener)({ url: 'https://example.com/viewer', disposition: 'new-window', frameName: 'View_DocImage' })

      expect(result.action).toBe('allow')
      expect(result.overrideBrowserWindowOptions.show).toBe(false)
      expect('parent' in result.overrideBrowserWindowOptions).toBe(false)
    })

    it('keeps the pop-up of a hidden opener hidden', () => {
      const openerId = manager.createForSession('sess-a')
      const { popupWindow, popupId } = openPopupFrom(openerId)

      expect(popupWindow.show).not.toHaveBeenCalled()
      expect(popupWindow.showInactive).not.toHaveBeenCalled()
      expect(popupWindow.setParentWindow).not.toHaveBeenCalled()
      expect(manager.listInstances().find((w) => w.id === popupId)!.isVisible).toBe(false)
    })

    it('shows a sign-in pop-up of a hidden opener without keyboard focus', () => {
      const openerId = manager.createForSession('sess-a')
      const { popupWindow, popupId } = openPopupFrom(openerId, 'https://accounts.google.com/o/oauth2/v2/auth')

      expect(popupWindow.showInactive).toHaveBeenCalledTimes(1)
      expect(popupWindow.show).not.toHaveBeenCalled()
      expect(popupWindow.focus).not.toHaveBeenCalled()
      expect(popupWindow.setParentWindow).not.toHaveBeenCalled()
      expect(manager.listInstances().find((w) => w.id === popupId)!.isVisible).toBe(true)
    })

    it('shows the pop-up of a visible opener, focused only when the user is in the opener', () => {
      const openerId = manager.createInstance('user-window')
      const opener = (manager as any).instances.get(openerId)
      opener.isVisible = true

      const background = openPopupFrom(openerId, 'https://example.com/one')
      expect(background.popupWindow.showInactive).toHaveBeenCalledTimes(1)
      expect(background.popupWindow.show).not.toHaveBeenCalled()
      expect(background.popupWindow.setParentWindow).toHaveBeenCalledWith(opener.window)

      opener.window.isFocused = mock(() => true)
      const foreground = openPopupFrom(openerId, 'https://example.com/two')
      expect(foreground.popupWindow.show).toHaveBeenCalledTimes(1)
    })

    it('moves the command target without showing a window when asked not to show', () => {
      const openerId = manager.createForSession('sess-a')
      const { popupWindow, popupId } = openPopupFrom(openerId)
      const opener = (manager as any).instances.get(openerId)

      manager.focus(popupId, { show: 'none' })
      expect(manager.createForSession('sess-a')).toBe(popupId)
      manager.focus(openerId, { show: 'none' })
      expect(manager.createForSession('sess-a')).toBe(openerId)

      for (const window of [popupWindow, opener.window]) {
        expect(window.show).not.toHaveBeenCalled()
        expect(window.showInactive).not.toHaveBeenCalled()
        expect(window.focus).not.toHaveBeenCalled()
      }
      expect(opener.pendingShowOnReady).toBe(false)
    })

    it("shows an agent's foreground open without keyboard focus", () => {
      const openerId = manager.focusBoundForSession('sess-a')
      const opener = (manager as any).instances.get(openerId)
      markReady(opener)

      expect(opener.window.showInactive).toHaveBeenCalledTimes(1)
      expect(opener.window.show).not.toHaveBeenCalled()
      expect(opener.window.focus).not.toHaveBeenCalled()
      expect(opener.isVisible).toBe(true)

      // Already on screen: a second foreground open leaves it where it is.
      manager.focusBoundForSession('sess-a')
      expect(opener.window.showInactive).toHaveBeenCalledTimes(1)
      expect(opener.window.focus).not.toHaveBeenCalled()
    })

    it("gives the user's own focus request keyboard focus, also over a waiting agent request", () => {
      const openerId = manager.focusBoundForSession('sess-a')
      const opener = (manager as any).instances.get(openerId)
      manager.focus(openerId) // the user clicks the window's tab before the toolbar is ready
      markReady(opener)

      expect(opener.window.show).toHaveBeenCalledTimes(1)
      expect(opener.window.focus).toHaveBeenCalledTimes(1)
      expect(opener.window.showInactive).not.toHaveBeenCalled()
    })

    it('never gives a remote agent keyboard focus', async () => {
      const request = (method: string, args: unknown[]) => (manager as any).dispatchCapability({
        v: 1, method, args, sessionId: 'remote-sess', workspaceId: 'ws-remote',
      })
      const openerId = await request('createForSession', ['remote-sess', { show: false }])
      const opener = (manager as any).instances.get(openerId)
      markReady(opener)

      await request('focus', [openerId, { show: 'none' }])
      expect(opener.window.showInactive).not.toHaveBeenCalled()
      // A caller that predates the option still gets the window, without focus.
      await request('focus', [openerId])
      expect(opener.window.showInactive).toHaveBeenCalledTimes(1)
      expect(opener.window.show).not.toHaveBeenCalled()
      expect(opener.window.focus).not.toHaveBeenCalled()
    })

    it('cuts a pop-up loose from its hidden opener before showing it', () => {
      const openerId = manager.createInstance('user-window')
      const opener = (manager as any).instances.get(openerId)
      opener.isVisible = true
      const { popupWindow, popupId } = openPopupFrom(openerId)
      popupWindow.hide()
      opener.isVisible = false

      manager.focus(popupId)
      expect(popupWindow.setParentWindow.mock.calls).toEqual([[opener.window], [null]])
    })
  })

  it('targets the pop-up after focus and returns to the opener on focus or close', async () => {
    const removed: string[] = []
    manager.onRemoved((id) => removed.push(id))
    const openerId = manager.createForSession('sess-a')
    const { popupWindow, popupId } = openPopupFrom(openerId)
    const opener = (manager as any).instances.get(openerId)
    const popup = (manager as any).instances.get(popupId)

    // Opening alone does not move the target.
    expect(manager.createForSession('sess-a')).toBe(openerId)

    manager.focus(popupId)
    expect(popupWindow.show).toHaveBeenCalled()
    const target = manager.createForSession('sess-a')
    expect(target).toBe(popupId)

    // Commands resolved for the session act on the pop-up's own page.
    await manager.getAccessibilitySnapshot(target)
    expect(popup.cdp.getAccessibilitySnapshot).toHaveBeenCalledTimes(1)
    expect(opener.cdp.getAccessibilitySnapshot).not.toHaveBeenCalled()
    await manager.clickElement(target, '@e1')
    expect(popup.cdp.clickElement).toHaveBeenCalledTimes(1)
    expect(opener.cdp.clickElement).not.toHaveBeenCalled()
    expect(await manager.evaluate(target, '6 * 7')).toBe(42)
    expect(popupWindow.webContents.executeJavaScript).toHaveBeenCalledWith('6 * 7')
    await manager.navigate(target, 'https://example.com/next')
    expect(popupWindow.webContents.loadURL).toHaveBeenCalledWith('https://example.com/next')
    const shot = await manager.screenshot(target)
    expect(shot.imageBuffer.length).toBeGreaterThan(0)
    expect(popupWindow.webContents.capturePage).toHaveBeenCalled()
    expect(await manager.getDownloads(target)).toEqual([])

    // Focusing the opener targets it again; focusing the pop-up again re-selects it.
    manager.focus(openerId)
    expect(manager.createForSession('sess-a')).toBe(openerId)
    manager.focus(popupId)
    expect(manager.createForSession('sess-a')).toBe(popupId)

    // The page closes its pop-up: it is removed and commands return to the opener.
    popupWindow.destroy()
    expect(removed).toEqual([popupId])
    expect(manager.listInstances().map((w) => w.id)).toEqual([openerId])
    expect(manager.createForSession('sess-a')).toBe(openerId)
  })

  // A1 D10: a pop-up instance has `pageView: null`; every command must use `pageWebContents`.
  it('sends keys to a pop-up instance through CDP and the native fallback (pageView null)', async () => {
    const openerId = manager.createForSession('sess-a')
    const { popupWindow, popupId } = openPopupFrom(openerId)
    const opener = (manager as any).instances.get(openerId)
    const popup = (manager as any).instances.get(popupId)
    expect(popup.pageView).toBeNull()

    popup.cdp.pressKey = mock(async () => true)
    opener.cdp.pressKey = mock(async () => true)
    await manager.sendKey(popupId, { key: 'Enter' })
    expect(popup.cdp.pressKey).toHaveBeenCalledWith('Enter', [])
    expect(opener.cdp.pressKey).not.toHaveBeenCalled()

    // CDP declines (unknown key or shortcut): native input events go to the pop-up's own page.
    popup.cdp.pressKey = mock(async () => false)
    const sendInputEvent = mock((_e: unknown) => {})
    ;(popupWindow.webContents as unknown as { sendInputEvent: typeof sendInputEvent }).sendInputEvent = sendInputEvent
    await manager.sendKey(popupId, { key: 'F13', modifiers: ['shift'] })
    expect(sendInputEvent.mock.calls.map((c: any[]) => c[0].type)).toEqual(['keyDown', 'keyUp'])
  })

  it('takes agent-mode and region screenshots of a pop-up instance (pageView null)', async () => {
    const openerId = manager.createForSession('sess-a')
    const { popupWindow, popupId } = openPopupFrom(openerId)
    const opener = (manager as any).instances.get(openerId)
    expect((manager as any).instances.get(popupId).pageView).toBeNull()

    const agentShot = await manager.screenshot(popupId, { mode: 'agent' })
    expect(agentShot.imageBuffer.length).toBeGreaterThan(0)
    const region = await manager.screenshotRegion(popupId, { x: 10, y: 20, width: 120, height: 80 })
    expect(region.imageBuffer.length).toBeGreaterThan(0)
    expect(popupWindow.webContents.capturePage).toHaveBeenCalled()
    expect(opener.pageWebContents.capturePage).not.toHaveBeenCalled()
  })

  it('closing a focused pop-up through destroyInstance also returns targeting to the opener', () => {
    const openerId = manager.createForSession('sess-a')
    const { popupId } = openPopupFrom(openerId)
    manager.focus(popupId)

    manager.destroyInstance(popupId)

    expect(manager.listInstances().map((w) => w.id)).toEqual([openerId])
    expect(manager.createForSession('sess-a')).toBe(openerId)
  })

  it('a pop-up opened from a pop-up is a child of it; closing it falls back to its opener pop-up', () => {
    const openerId = manager.createForSession('sess-a')
    const { popupId: firstId } = openPopupFrom(openerId, 'https://example.com/search')
    const { popupWindow: secondWindow, popupId: secondId } = openPopupFrom(firstId, 'https://example.com/image')

    expect(manager.listInstances().find((w) => w.id === secondId)!.parentInstanceId).toBe(firstId)
    manager.focus(secondId)
    expect(manager.createForSession('sess-a')).toBe(secondId)

    secondWindow.destroy()
    expect(manager.createForSession('sess-a')).toBe(firstId)

    // Destroying the top-level opener closes the whole chain.
    manager.destroyInstance(openerId)
    expect(manager.listInstances()).toHaveLength(0)
  })

  it('pop-ups follow their opener through turn-end unbind and the next turn rebind', () => {
    const openerId = manager.createForSession('sess-a')
    const { popupId } = openPopupFrom(openerId)
    manager.focus(popupId)

    manager.unbindAllForSession('sess-a')
    expect(manager.listInstances().every((w) => w.boundSessionId === null)).toBe(true)

    // Next turn: the session reclaims its window and the pop-up it had focused.
    expect(manager.createForSession('sess-a')).toBe(popupId)
    const popup = manager.listInstances().find((w) => w.id === popupId)!
    expect(popup.boundSessionId).toBe('sess-a')
  })

  it('focusing a pop-up after turn-end unbind rebinds its opener so remote commands stay on the pop-up', async () => {
    const req = { v: 1, workspaceId: 'ws-r', sessionId: 'sess-r1' }
    const openerId = await (manager as any).dispatchCapability({ ...req, method: 'createForSession', args: ['sess-r1'] })
    const { popupId: firstId } = openPopupFrom(openerId, 'https://example.com/first')
    const { popupId: nestedId } = openPopupFrom(firstId, 'https://example.com/nested')

    // ponytail: dispatchCapability is private; this cast exercises the actual
    // remote dispatcher without adding a production-only testing API.
    await (manager as any).dispatchCapability({ ...req, method: 'unbindAllForSession', args: ['sess-r1'] })
    expect(manager.listInstances().every((w) => w.boundSessionId === null)).toBe(true)

    // SessionManager's focus command: bindSession on the selected pop-up, then focus.
    await (manager as any).dispatchCapability({ ...req, method: 'bindSession', args: [nestedId, 'sess-r1'] })
    await (manager as any).dispatchCapability({ ...req, method: 'focus', args: [nestedId] })

    const list = await (manager as any).dispatchCapability({ ...req, method: 'listInstances', args: [] }) as BrowserInstanceInfo[]
    for (const id of [openerId, firstId, nestedId]) {
      expect(list.find((w) => w.id === id)!.boundSessionId).toBe('sess-r1')
    }
    // Remote createForSession runs with allowReuseManual:false; it must find the
    // rebound opener and resolve to the focused pop-up, not open a new window.
    const target = await (manager as any).dispatchCapability({ ...req, method: 'createForSession', args: ['sess-r1'] })
    expect(target).toBe(nestedId)
    expect(manager.listInstances()).toHaveLength(3)
  })

  it('reports the live selected pop-up on the opener, locally and over remote listInstances', async () => {
    const openerId = manager.createForSession('sess-a', { workspaceId: 'ws-1' })
    const { popupId, popupWindow } = openPopupFrom(openerId)
    const opener = () => manager.listInstances().find((w) => w.id === openerId)!

    expect(opener().activePopupId).toBeNull()
    manager.focus(popupId)
    expect(opener().activePopupId).toBe(popupId)
    expect(manager.listInstances().find((w) => w.id === popupId)!.activePopupId).toBeNull()

    popupWindow.isDestroyed = mock(() => true)
    expect(opener().activePopupId).toBeNull()

    manager.focus(openerId)
    expect(opener().activePopupId).toBeNull()
  })

  it('carries the selected pop-up over remote listInstances', async () => {
    const req = { v: 1, workspaceId: 'ws-r', sessionId: 'sess-r1' }
    const openerId = await (manager as any).dispatchCapability({ ...req, method: 'createForSession', args: ['sess-r1'] })
    const { popupId } = openPopupFrom(openerId)
    await (manager as any).dispatchCapability({ ...req, method: 'focus', args: [popupId] })

    const remote = await (manager as any).dispatchCapability({ ...req, method: 'listInstances', args: [] }) as BrowserInstanceInfo[]
    expect(remote.find((w) => w.id === openerId)!.activePopupId).toBe(popupId)
  })

  it('never hands a pop-up to another session', async () => {
    const openerId = manager.createForSession('sess-a')
    const { popupId } = openPopupFrom(openerId)
    manager.focus(popupId)

    const otherId = manager.createForSession('sess-b')
    expect(otherId).not.toBe(popupId)
    expect(otherId).not.toBe(openerId)
    expect(manager.createForSession('sess-a')).toBe(popupId)

    // An ownerless (user-opened) window's pop-up is not adoptable on its own.
    manager.createInstance('manual-1')
    const { popupId: manualPopupId } = openPopupFrom('manual-1')
    expect(manager.createForSession('sess-c')).toBe('manual-1')
    expect(manager.listInstances().find((w) => w.id === manualPopupId)!.boundSessionId).toBe('sess-c')
  })

  it('remote sessions only see and focus pop-ups of windows they own', async () => {
    const ownerReq = { v: 1, workspaceId: 'ws-r', sessionId: 'sess-r1' }
    const openerId = await (manager as any).dispatchCapability({ ...ownerReq, method: 'createForSession', args: ['sess-r1'] })
    const { popupId } = openPopupFrom(openerId)

    const ownList = await (manager as any).dispatchCapability({ ...ownerReq, method: 'listInstances', args: [] })
    expect(ownList.map((w: any) => w.id).sort()).toEqual([openerId, popupId].sort())
    expect(ownList.find((w: any) => w.id === popupId).parentInstanceId).toBe(openerId)

    await (manager as any).dispatchCapability({ ...ownerReq, method: 'focus', args: [popupId] })
    expect(await (manager as any).dispatchCapability({ ...ownerReq, method: 'createForSession', args: ['sess-r1'] })).toBe(popupId)

    const otherReq = { v: 1, workspaceId: 'ws-r', sessionId: 'sess-r2' }
    const otherList = await (manager as any).dispatchCapability({ ...otherReq, method: 'listInstances', args: [] })
    expect(otherList.some((w: any) => w.id === popupId)).toBe(false)
    await expect((manager as any).dispatchCapability({ ...otherReq, method: 'focus', args: [popupId] }))
      .rejects.toThrow(/not owned/)
  })
})

describe('BrowserPaneManager security-challenge labels', () => {
  const page = (overrides: Record<string, unknown>) => ({
    readyState: 'complete',
    title: 'Example',
    cfChallengeOptions: false,
    challengeForm: false,
    challengeStage: false,
    text: 'Welcome',
    frames: [],
    turnstile: [],
    pxCaptcha: null,
    overlayOpen: false,
    ...overrides,
  })

  function setUp(manager: InstanceType<typeof BrowserPaneManager>, id: string, facts: unknown) {
    manager.createInstance(id)
    const instance = (manager as any).instances.get(id)
    instance.currentUrl = 'https://example.com/Forbidden.aspx'
    instance.pageWebContents.isLoading = mock(() => false)
    instance.pageWebContents.executeJavaScript = mock(async () => facts)
    ;(manager as any).sleep = mock(async (_ms: number) => {})
    return instance
  }

  it("labels a site's own refusal page access-denied, not a verification check", async () => {
    const manager = new BrowserPaneManager()
    const instance = setUp(manager, 'denied', page({ title: 'Access Denied', text: 'Access Denied\nYou do not have permission.' }))
    instance.cdp.getAccessibilitySnapshot = mock(async () => ({
      url: 'https://example.com/Forbidden.aspx',
      title: 'Access Denied',
      nodes: [{ ref: '@e1', role: 'heading', name: 'Access Denied' }, { ref: '@e2', role: 'link', name: 'Home' }],
    }))

    const result = await manager.detectSecurityChallenge('denied')
    expect(result.detected).toBe(false)
    expect(result.provider).toBe('access-denied')
    expect(result.signals).toContain('text:access-denied')
  })

  it('still reports a real challenge when refusal text appears alongside verification signals', async () => {
    const manager = new BrowserPaneManager()
    setUp(manager, 'challenge', page({ title: 'Access denied', text: 'Access denied', challengeForm: true }))

    const result = await manager.detectSecurityChallenge('challenge')
    expect(result.detected).toBe(true)
    expect(result.provider).toBe('cloudflare')
  })
})
