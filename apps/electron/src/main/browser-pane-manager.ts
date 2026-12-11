/**
 * BrowserPaneManager
 *
 * Owns browser instances as dedicated BrowserWindow objects.
 * Each instance maps 1:1 to a full native window while preserving
 * shared session/cookie partition and CDP automation support.
 */

import { join, parse as parsePath } from 'path'
import { existsSync, mkdirSync } from 'fs'
import { validateFilePath, getWorkspaceAllowedDirs } from '@craft-agent/server-core/handlers'
import { BrowserView, BrowserWindow, app, ipcMain, nativeTheme, screen, session, shell, type Session as ElectronSession, type WebContents } from 'electron'
import { mainLog } from './logger'
import type { WindowManager } from './window-manager'
import { BrowserCDP, type AccessibilitySnapshot, type ElementGeometry } from './browser-cdp'
import {
  SECURITY_CHALLENGE_CONFIRM_DELAY_MS,
  SECURITY_CHALLENGE_PAGE_SCRIPT,
  classifySecurityChallenge,
  countActionableAxNodes,
  noSecurityChallenge,
  type BrowserSecurityChallenge,
  type SecurityChallengeFacts,
} from './security-challenge'
import {
  type BrowserEmptyStateLaunchPayload,
  type BrowserEmptyStateLaunchResult,
  type BrowserInstanceInfo,
} from '../shared/types'
import { DEFAULT_THEME, loadAppTheme, getAllowRemoteEvaluate } from '@craft-agent/shared/config'
import { CodedError } from '@craft-agent/shared/protocol'
import { getBrowserLiveFxCornerRadii } from '../shared/browser-live-fx'
import type {
  IBrowserPaneManager,
  BrowserInstanceSnapshot,
  BrowserClickResult,
} from '@craft-agent/server-core/handlers'
import type {
  BrowserCapabilityRequest,
  ScreenshotResultWire,
} from '@craft-agent/server-core/transport'

export type { BrowserInstanceInfo }

const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL
const TOOLBAR_LOAD_MAX_RETRIES = 4
const TOOLBAR_LOAD_RETRY_DELAY_MS = 500
const TOOLBAR_HEIGHT = 48
const MAX_CONSOLE_LOG_ENTRIES = 500
const MAX_NETWORK_LOG_ENTRIES = 500
const MAX_DOWNLOAD_LOG_ENTRIES = 200
const DEFAULT_WAIT_TIMEOUT_MS = 10_000
const DEFAULT_WAIT_POLL_MS = 100
const SCREENSHOT_HIDDEN_CAPTURE_ATTEMPTS = 3
const SCREENSHOT_RETRY_DELAY_MS = 120
/** How long a capture waits for the page to paint (two animation frames) before calling it stale. */
const SCREENSHOT_FRAME_TIMEOUT_MS = 400
const SCREENSHOT_RESCUE_FRAME_TIMEOUT_MS = 1_000
const STALE_FRAME_WARNING = 'The page did not paint a new frame, so this capture may show an older one.'
const SCREENSHOT_NETWORK_IDLE_TIMEOUT_MS = 1_000
const SCREENSHOT_NETWORK_IDLE_MS = 300
const THEME_COLOR_SIGNAL_PREFIX = '__craft_theme_color__:'
const THEME_COLOR_NULL_SENTINEL = '__NULL__'
const THEME_OBSERVER_MIN_INTERVAL_MS = 120
const EARLY_THEME_EXTRACTION_DELAY_MS = 100
const BROWSER_EMPTY_STATE_PAGE = 'browser-empty-state.html'

const CRAFT_DEEPLINK_SCHEME_PREFIX = `${process.env.CRAFT_DEEPLINK_SCHEME || 'craftagents'}://`

/** A URL's origin ("null" for opaque ones such as about:blank and file:). */
function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return 'null'
  }
}

/** How `focus()` puts a window on screen. */
export type BrowserFocusShow = 'focused' | 'inactive' | 'none'

const SIGN_IN_HOSTS = /(^|\.)(accounts\.google\.com|login\.microsoftonline\.com|login\.live\.com|appleid\.apple\.com|github\.com|auth0\.com|okta\.com|onelogin\.com|amazoncognito\.com|slack\.com)$/i
const SIGN_IN_PATH = /(^|\/)(__\/auth|oauth2?|auth|authorize|login|signin|sign-in|sso)(\/|$)/i

/** Whether a popup URL looks like a sign-in window (an identity provider, or an auth/login path). */
export function isSignInPopupUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return SIGN_IN_HOSTS.test(parsed.hostname) || SIGN_IN_PATH.test(parsed.pathname)
  } catch {
    return false
  }
}

/**
 * Keep a browser window or popup out of the macOS Window menu, which lists the app windows
 * (`menu.ts`). These windows carry no title of their own, so they would show as "Craft Agents".
 */
function excludeFromWindowsMenu(window: BrowserWindow): void {
  if (process.platform === 'darwin') window.excludedFromShownWindowsMenu = true
}

const THEME_COLOR_EXTRACTOR_FN = String.raw`
() => {
  const toHex = (r, g, b) => '#' + [r, g, b].map(c => c.toString(16).padStart(2, '0')).join('');

  const parseColor = (str) => {
    if (!str) return null;
    str = str.trim();
    const hm = /^#([0-9a-f]{3,8})$/i.exec(str);
    if (hm) {
      const h = hm[1];
      let r, g, b;
      if (h.length === 3) { r = parseInt(h[0]+h[0],16); g = parseInt(h[1]+h[1],16); b = parseInt(h[2]+h[2],16); }
      else if (h.length >= 6) { r = parseInt(h.slice(0,2),16); g = parseInt(h.slice(2,4),16); b = parseInt(h.slice(4,6),16); }
      else return null;
      return toHex(r, g, b);
    }
    const rm = str.match(/rgba?[\(]\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/);
    if (rm) return toHex(+rm[1], +rm[2], +rm[3]);
    return null;
  };

  const parseBg = (el) => {
    if (!el) return null;
    const bg = getComputedStyle(el).backgroundColor;
    if (!bg || bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)') return null;
    return parseColor(bg);
  };

  // 1. theme-color meta — respect media attribute for light/dark
  const metas = document.querySelectorAll('meta[name="theme-color"]');
  for (const m of metas) {
    const media = m.getAttribute('media');
    if (media && !window.matchMedia(media).matches) continue;
    const c = parseColor(m.content);
    if (c) return c;
  }

  // 2. Safari-like approach: sample fixed/sticky elements at viewport top-center
  const els = document.elementsFromPoint(window.innerWidth / 2, 4);
  for (const el of els) {
    if (el === document.documentElement || el === document.body) continue;
    const style = getComputedStyle(el);
    const pos = style.position;
    if (pos !== 'fixed' && pos !== 'sticky') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < window.innerWidth * 0.8) continue;
    const c = parseBg(el);
    if (c) return c;
  }

  // 3. Fallback: body then html
  return parseBg(document.body) || parseBg(document.documentElement) || null;
}
`

/** IPC channels for the browser toolbar preload */
const TOOLBAR_CHANNELS = {
  NAVIGATE: 'browser-toolbar:navigate',
  GO_BACK: 'browser-toolbar:go-back',
  GO_FORWARD: 'browser-toolbar:go-forward',
  RELOAD: 'browser-toolbar:reload',
  STOP: 'browser-toolbar:stop',
  MENU_GEOMETRY: 'browser-toolbar:menu-geometry',
  FORCE_CLOSE_MENU: 'browser-toolbar:force-close-menu',
  HIDE: 'browser-toolbar:hide',
  DESTROY: 'browser-toolbar:destroy',
  STATE_UPDATE: 'browser-toolbar:state-update',
  THEME_COLOR: 'browser-toolbar:theme-color',
} as const
export const BROWSER_PANE_SESSION_PARTITION = 'persist:browser-pane'
const SESSION_PARTITION = BROWSER_PANE_SESSION_PARTITION

/**
 * Injective filesystem-safe encoding for partition-name components. Electron
 * uses the partition name (sans `persist:`) as an on-disk directory under
 * userData/Partitions, so it must be filesystem-safe — and it must be
 * injective, or two different identities could share a cookie jar. `_` is the
 * escape character and is itself always encoded (`_5f`), so a literal "_2f"
 * in an id can never collide with an encoded "/".
 */
function encodePartitionComponent(value: string): string {
  return value.replace(/[^a-zA-Z0-9.-]/g, (c) => `_${c.charCodeAt(0).toString(16)}`)
}

/**
 * fork: a site's own refusal page ("cannot be opened directly", Access Denied) is sparse like a
 * challenge page but is not one: nothing for a person to clear. Report it under its own label
 * and leave control with the agent. Applies only when the classifier found no challenge evidence.
 */
const ACCESS_DENIED_PATTERN = /cannot be opened directly|access denied|403 forbidden|^\s*forbidden\b/im

export function classifyAccessDenied(facts: SecurityChallengeFacts, verdict: BrowserSecurityChallenge): BrowserSecurityChallenge {
  if (verdict.detected || verdict.suspected || !facts.page) return verdict
  if (facts.loading || facts.urlChanged || facts.page.readyState !== 'complete') return verdict
  const text = `${facts.page.text ?? ''}\n${facts.page.title ?? ''}`
  if (!ACCESS_DENIED_PATTERN.test(text)) return verdict
  return { detected: false, provider: 'access-denied', signals: ['text:access-denied', ...verdict.signals], suspected: false }
}

/**
 * Storage partition for a browser window, derived at create time.
 *
 * Session-owned windows get a private partition so cookies/logins/storage are
 * isolated per session (PLAN-047, SUV-0041). The identity includes the
 * workspace when known: session ids are only unique WITHIN a workspace
 * (`generateSessionId` checks the target workspace's sessions dir only, and a
 * copied workspace preserves ids), so a bare session id could alias two
 * different sessions' storage across workspaces. Manual (user-opened) windows
 * keep the shared partition — their behavior is an explicit PLAN-047
 * non-goal. Consequence: a session's browser starts logged out; auth
 * hand-off from the manual browser is deliberately out of scope here.
 */
function partitionForOwner(
  ownerType: 'session' | 'manual',
  ownerSessionId: string | null,
  workspaceId: string | null,
): string {
  if (ownerType === 'session' && ownerSessionId) {
    const identity = workspaceId ? `${workspaceId}:${ownerSessionId}` : ownerSessionId
    return `${SESSION_PARTITION}-${encodePartitionComponent(identity)}`
  }
  return SESSION_PARTITION
}

interface AgentControlState {
  active: boolean
  sessionId: string
  displayName?: string
  intent?: string
}

interface AgentControlLockState {
  active: boolean
  previousResizable: boolean
}

interface BrowserInstance {
  id: string
  /**
   * Storage partition this window's views were created on. Immutable — a
   * window adopted by a session later (bindSession) keeps its create-time
   * partition; only windows created FOR a session get a private one.
   */
  partition: string
  window: BrowserWindow
  /**
   * Toolbar, page and overlay views exist only on top-level instances. A
   * pop-up instance (`parentInstanceId` set) is the page's own native child
   * window: its page is `window.webContents` and it has no Vorno chrome.
   */
  toolbarView: BrowserView | null
  pageView: BrowserView | null
  /** The page's webContents: `pageView.webContents`, or the pop-up window's own. */
  pageWebContents: WebContents
  /**
   * Set when this instance is a pop-up the page opened with `window.open`: the
   * id of the instance whose page opened it. A pop-up inherits its opener's
   * partition and session ownership and closes with it.
   */
  parentInstanceId: string | null
  /**
   * Top-level instances only: the pop-up the owning session selected with
   * `focus`, which session-resolved commands then act on. Null targets this
   * instance. Cleared when that pop-up closes or the opener is focused.
   */
  activePopupId: string | null
  /**
   * `pageView.webContents.id`, captured at creation. Lookups and teardown use
   * this copy because reading `webContents` on a destroyed window throws
   * "Object has been destroyed" (OSS #1059).
   */
  pageWebContentsId: number
  nativeOverlayView: BrowserView | null
  cdp: BrowserCDP
  currentUrl: string
  title: string
  favicon: string | null
  isLoading: boolean
  canGoBack: boolean
  canGoForward: boolean
  boundSessionId: string | null
  ownerType: 'session' | 'manual'
  ownerSessionId: string | null
  /**
   * Create-time origin: true iff this window was created FOR a session
   * (SUV-0044). Immutable — set once in createInstance and never rewritten
   * by bind/unbind. Neither mutable ownership field can carry this: turn-end
   * unbinding flips `ownerType` to 'manual' while retaining `ownerSessionId`,
   * and `bindSession` stamps `ownerSessionId` onto a user-opened window a
   * session adopts. The idle reaper keys on this flag so former session
   * windows are reapable and adopted user windows never are.
   */
  sessionCreated: boolean
  /**
   * Number of browser commands currently in flight against this instance
   * (SUV-0044). Incremented/decremented by guardInstanceOp around every
   * dispatched command; the idle reaper never destroys a window mid-command
   * (destroy-during-command is the exact race SUV-0043 removes).
   */
  inFlightOps: number
  /** Idle clock for the reaper: last create/bind/unbind/op-completion time. */
  lastActivityAt: number
  /**
   * Workspace this instance is associated with, or `null` for unbound manual
   * windows. Renderers in other workspaces filter such entries out of the tab
   * strip / status badge. Stamped at create-time (or first bind) — once non-null,
   * subsequent rebinds may overwrite it with the new binder's workspace.
   */
  workspaceId: string | null
  isVisible: boolean
  isHiding: boolean
  keepAliveOnWindowClose: boolean
  toolbarReady: boolean
  toolbarMenuOpen: boolean
  toolbarMenuHeight: number
  toolbarMenuOverlayActive: boolean
  showOnCreate: boolean
  pendingShowOnReady: boolean
  /** The deferred show is an agent's: on screen without keyboard focus. */
  pendingShowInactive: boolean
  pendingShowToken: number
  lastAction: LastBrowserAction | null
  agentControl: AgentControlState | null
  lockState: AgentControlLockState
  nativeOverlayReady: boolean
  themeColor: string | null
  inPageThemeTimer: ReturnType<typeof setTimeout> | null
  themeObserverToken: string | null
  consoleLogs: BrowserConsoleEntry[]
  networkLogs: BrowserNetworkEntry[]
  downloads: BrowserDownloadEntry[]
  lastLaunchToken: string | null
  /** Background throttling is off: the hidden page keeps painting (agent control, or a capture). */
  rendersWhileHidden: boolean
  /**
   * The page shows (or is loading) the app's own empty-state page, whose requests (the Vite dev
   * server in development) and console output are not the site's and are never logged.
   */
  onInternalPage: boolean
  /** Origin and start time of the main-frame navigation in progress, for scoping logs to one site. */
  pendingNavigation: { origin: string; startedAt: number } | null
  /** Origin of the committed page the console and network logs belong to. */
  logOrigin: string | null
  /** When the navigation to that site started: requests started earlier belong to the previous site. */
  logScopeStartedAt: number
  /** Popups the page opened, or was refused because another window's sign-in was open (newest last). */
  popupEvents: PopupEvent[]
}

interface PopupEvent {
  seq: number
  kind: 'opened' | 'joined'
  url: string
  /** For `joined`: the browser window whose sign-in popup is already open. */
  ownerInstanceId?: string
}

const MAX_POPUP_EVENTS = 20

interface CreateBrowserInstanceOptions {
  show?: boolean
  ownerType?: 'session' | 'manual'
  ownerSessionId?: string
  workspaceId?: string | null
}

export interface BrowserScreenshotOptions {
  mode?: 'raw' | 'agent'
  refs?: string[]
  includeLastAction?: boolean
  includeMetadata?: boolean
  /** Annotate screenshot with @eN labels on all interactive elements from accessibility tree */
  annotate?: boolean
  format?: 'png' | 'jpeg'
  jpegQuality?: number
}

export interface BrowserConsoleEntry {
  timestamp: number
  level: 'log' | 'info' | 'warn' | 'error'
  message: string
}

export interface BrowserConsoleOptions {
  level?: 'all' | BrowserConsoleEntry['level']
  limit?: number
}

export interface BrowserScreenshotRegionTarget {
  x?: number
  y?: number
  width?: number
  height?: number
  ref?: string
  selector?: string
  padding?: number
  format?: 'png' | 'jpeg'
  jpegQuality?: number
}

export interface BrowserNetworkEntry {
  timestamp: number
  method: string
  url: string
  status: number
  resourceType: string
  ok: boolean
}

export interface BrowserNetworkOptions {
  limit?: number
  status?: 'all' | 'failed' | '2xx' | '3xx' | '4xx' | '5xx'
  method?: string
  resourceType?: string
}

export interface BrowserWaitArgs {
  kind: 'selector' | 'text' | 'url' | 'network-idle'
  value?: string
  timeoutMs?: number
  pollMs?: number
  idleMs?: number
}

export interface BrowserWaitResult {
  ok: true
  kind: BrowserWaitArgs['kind']
  elapsedMs: number
  detail: string
}

export interface BrowserKeyArgs {
  key: string
  modifiers?: Array<'shift' | 'control' | 'alt' | 'meta'>
}

export interface BrowserDownloadEntry {
  id: string
  timestamp: number
  url: string
  filename: string
  state: 'started' | 'completed' | 'interrupted' | 'cancelled'
  bytesReceived: number
  totalBytes: number
  mimeType: string
  savePath?: string
}

export interface BrowserDownloadOptions {
  action?: 'list' | 'wait'
  limit?: number
  timeoutMs?: number
}

export interface BrowserScreenshotResult {
  imageBuffer: Buffer
  imageFormat: 'png' | 'jpeg'
  metadata?: {
    mode: 'raw' | 'agent'
    viewport?: {
      width: number
      height: number
      dpr: number
      scrollX: number
      scrollY: number
    }
    targets?: Array<{
      ref: string
      role?: string
      name?: string
      box: { x: number; y: number; width: number; height: number }
      clickPoint: { x: number; y: number }
    }>
    action?: {
      tool: string
      ref?: string
      status: 'succeeded' | 'failed'
      timestamp: number
    }
    annotationPartial?: boolean
    warnings?: string[]
    region?: {
      x: number
      y: number
      width: number
      height: number
    }
    targetMode?: 'coords' | 'ref' | 'selector'
  }
}

interface LastBrowserAction {
  tool: string
  ref?: string
  status: 'succeeded' | 'failed'
  geometry?: ElementGeometry
  timestamp: number
}

let instanceCounter = 0
let popupCounter = 0

export class BrowserPaneManager implements IBrowserPaneManager {
  private instances: Map<string, BrowserInstance> = new Map()
  private destroyingIds: Set<string> = new Set()
  private stateChangeCallback: ((info: BrowserInstanceInfo) => void) | null = null
  private removedCallback: ((id: string) => void) | null = null
  private interactedCallback: ((id: string) => void) | null = null
  /**
   * Per-partition-name init tracking (SUV-0041). With per-session partitions,
   * each new partition's Electron session needs its permission handlers and
   * webRequest/download observers installed exactly once — a boolean would
   * initialize only the first partition ever seen.
   */
  private permissionsInitializedPartitions = new Set<string>()
  private observersInitializedPartitions = new Set<string>()
  /**
   * Active webRequest ids per webContents. A Set keyed on `details.id` (not a
   * counter): a redirect chain re-fires onBeforeRequest for the SAME request
   * id with only one terminal completion, so callback counting leaks a
   * positive residue that would exempt the window from the idle reaper
   * forever and stall network-idle waits.
   */
  private inFlightRequestIdsByWebContentsId = new Map<number, Set<number>>()
  /** Requests started by the internal empty-state page; they complete (or abort) unlogged. */
  private internalRequestIds = new Set<number>()
  /** When each in-flight page request started, and the start time behind each logged entry. */
  private requestStartedAt = new Map<number, number>()
  private networkEntryStartedAt = new WeakMap<BrowserNetworkEntry, number>()
  private lastNetworkActivityByWebContentsId = new Map<number, number>()
  private popupWindowsByParentInstanceId = new Map<string, Set<BrowserWindow>>()
  private popupParentByWebContentsId = new Map<number, string>()
  /** Origin of the URL each popup was opened with (e.g. a Firebase auth handler before its redirect). */
  private popupOpenedOriginByWebContentsId = new Map<number, string>()
  private popupEventSeq = 0
  // Popup webContents ids captured at registration: a closed popup's `webContents`
  // getter throws, so cleanup must never read it (OSS #1059).
  private popupWebContentsIdByWindow = new WeakMap<BrowserWindow, number>()
  private windowManager: WindowManager | null = null
  private sessionPathResolver: ((sessionId: string) => string | null) | null = null

  setWindowManager(windowManager: WindowManager): void {
    this.windowManager = windowManager
  }

  setSessionPathResolver(fn: (sessionId: string) => string | null): void {
    this.sessionPathResolver = fn
  }

  onStateChange(callback: (info: BrowserInstanceInfo) => void): void {
    this.stateChangeCallback = callback
  }

  onRemoved(callback: (id: string) => void): void {
    this.removedCallback = callback
  }

  onInteracted(callback: (id: string) => void): void {
    this.interactedCallback = callback
  }

  createInstance(id?: string, options?: CreateBrowserInstanceOptions): string {
    const instanceId = id || `browser-${++instanceCounter}`
    const shouldShow = options?.show ?? false
    const ownerType = options?.ownerType ?? 'manual'
    const ownerSessionId = ownerType === 'session' ? (options?.ownerSessionId ?? null) : null
    const workspaceId = options?.workspaceId ?? null

    if (this.instances.has(instanceId)) {
      mainLog.warn(`[browser-pane] Instance already exists, reusing: ${instanceId}`)
      return instanceId
    }

    const partition = partitionForOwner(ownerType, ownerSessionId, workspaceId)
    const ses = session.fromPartition(partition)
    this.setupSessionPermissions(ses, partition)
    this.setupSessionObservers(ses, partition)

    // Match background to current OS theme to prevent black/white flash on open
    const bgColor = nativeTheme.shouldUseDarkColors ? '#2b292e' : '#fafafb'

    const window = new BrowserWindow({
      width: 1200,
      height: 900,
      minWidth: 700,
      minHeight: 500,
      show: false, // Always hidden until toolbar is painted (ready-to-show)
      backgroundColor: bgColor,
      // Fully chromeless — toolbar is rendered in a dedicated BrowserView
      frame: false,
      webPreferences: {
        partition,
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    excludeFromWindowsMenu(window)

    const toolbarView = new BrowserView({
      webPreferences: {
        preload: join(__dirname, 'browser-toolbar-preload.cjs'),
        partition,
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    })

    const pageView = new BrowserView({
      webPreferences: {
        partition,
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

    const supportsMultiView = typeof window.addBrowserView === 'function' && typeof window.setTopBrowserView === 'function'
    if (!supportsMultiView) {
      throw new Error('[browser-pane] Native overlay requires BrowserWindow.addBrowserView + setTopBrowserView')
    }

    const nativeOverlayView = new BrowserView({
      webPreferences: {
        partition,
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

    // Set BrowserView backgrounds to match theme so about:blank doesn't flash white
    const toolbarWcWithBg = toolbarView.webContents as typeof toolbarView.webContents & { setBackgroundColor?: (color: string) => void }
    toolbarWcWithBg.setBackgroundColor?.('#00000000')
    const pageWcWithBg = pageView.webContents as typeof pageView.webContents & { setBackgroundColor?: (color: string) => void }
    pageWcWithBg.setBackgroundColor?.(bgColor)
    const overlayWcWithBg = nativeOverlayView.webContents as typeof nativeOverlayView.webContents & { setBackgroundColor?: (color: string) => void }
    overlayWcWithBg.setBackgroundColor?.('#00000000')

    const cdp = new BrowserCDP(pageView.webContents)

    const instance: BrowserInstance = {
      id: instanceId,
      partition,
      window,
      toolbarView,
      pageView,
      pageWebContents: pageView.webContents,
      parentInstanceId: null,
      activePopupId: null,
      nativeOverlayView,
      cdp,
      currentUrl: 'about:blank',
      title: 'New Tab',
      favicon: null,
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      boundSessionId: ownerSessionId,
      ownerType,
      ownerSessionId,
      sessionCreated: ownerType === 'session',
      inFlightOps: 0,
      lastActivityAt: Date.now(),
      workspaceId,
      isVisible: false,
      isHiding: false,
      keepAliveOnWindowClose: true,
      toolbarReady: false,
      toolbarMenuOpen: false,
      toolbarMenuHeight: 0,
      toolbarMenuOverlayActive: false,
      showOnCreate: shouldShow,
      pendingShowOnReady: false,
      pendingShowInactive: false,
      pendingShowToken: 0,
      lastAction: null,
      agentControl: null,
      lockState: {
        active: false,
        previousResizable: this.getWindowResizable(window),
      },
      nativeOverlayReady: false,
      themeColor: null,
      inPageThemeTimer: null,
      themeObserverToken: null,
      consoleLogs: [],
      networkLogs: [],
      downloads: [],
      lastLaunchToken: null,
      pageWebContentsId: pageView.webContents.id,
      rendersWhileHidden: false,
      onInternalPage: true, // the empty-state page loads first
      pendingNavigation: null,
      logOrigin: null,
      logScopeStartedAt: 0,
      popupEvents: [],
    }

    const defaultUa = pageView.webContents.userAgent || ''
    const sanitizedUa = defaultUa.replace(/\sElectron\/[^\s]+/g, '')
    if (sanitizedUa && sanitizedUa !== defaultUa) {
      pageView.webContents.setUserAgent(sanitizedUa)
    }

    window.addBrowserView(pageView)
    window.addBrowserView(nativeOverlayView)
    window.addBrowserView(toolbarView)
    window.setTopBrowserView(toolbarView)
    void this.loadNativeOverlayPage(instance)

    this.layoutAllViews(instance)

    this.setupWindowListeners(instance)
    this.instances.set(instanceId, instance)
    this.emitStateChange(instance)
    mainLog.info(`[browser-pane] toolbar version: v4-react-chromeless`)
    mainLog.info(`[browser-pane] Created instance: ${instanceId} (show=${shouldShow}, ownerType=${ownerType}, ownerSessionId=${ownerSessionId ?? 'none'}, partition=${partition})`)

    void this.loadToolbarPage(instance)
      .finally(() => {
        // Safety net: if Electron never fires ready-to-show, still unblock focus/show behavior.
        if (!instance.toolbarReady) {
          this.markToolbarReady(instance, 'toolbar-load-finalized')
        }
      })
    void this.loadEmptyStatePage(instance).catch((error) => {
      mainLog.warn(`[browser-pane] empty-state load failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
      void pageView.webContents.loadURL('about:blank')
    })

    return instanceId
  }

  destroyInstance(id: string): void {
    const instance = this.instances.get(id)
    if (!instance) {
      mainLog.info(`[browser-pane] destroy requested for missing instance id=${id}`)
      return
    }

    const destroyedBefore = instance.window.isDestroyed()
    mainLog.info(`[browser-pane] destroy requested id=${id} destroyedBefore=${destroyedBefore} keepAlive=${instance.keepAliveOnWindowClose}`)

    // Clear pending timers before destroying the window
    if (instance.inPageThemeTimer) {
      clearTimeout(instance.inPageThemeTimer)
      instance.inPageThemeTimer = null
    }
    instance.themeObserverToken = null
    instance.pendingShowOnReady = false
    instance.pendingShowToken += 1

    // Clean up in-flight network tracking for this instance's webContents
    const wcId = instance.pageWebContentsId
    this.inFlightRequestIdsByWebContentsId.delete(wcId)
    this.lastNetworkActivityByWebContentsId.delete(wcId)

    this.runCleanupStep(id, 'closePopupsForParent', () => this.closePopupsForParent(instance.id, 'parent_destroy'))
    this.runCleanupStep(id, 'applyAgentControlLock', () => this.applyAgentControlLock(instance, false))
    this.runCleanupStep(id, 'updateNativeOverlayState', () => this.updateNativeOverlayState(instance))

    try {
      if (!instance.window.isDestroyed()) {
        this.destroyingIds.add(id)
        instance.window.destroy()
      }
    } catch (error) {
      mainLog.warn(`[browser-pane] destroy failed id=${id} error=${error instanceof Error ? error.message : String(error)}`)
    } finally {
      // Finalize synchronously in case closed does not fire (or fires later).
      this.finalizeDestroyedInstance(instance, 'destroy')
      mainLog.info(`[browser-pane] destroy completed id=${id} removed=${!this.instances.has(id)}`)
    }
  }

  getInstance(id: string): BrowserInstance | undefined {
    return this.instances.get(id)
  }

  private cleanupDestroyedInstance(instance: BrowserInstance, reason: string): void {
    this.finalizeDestroyedInstance(instance, 'closed')
    mainLog.info(`[browser-pane] cleaned up stale instance ${instance.id}: ${reason}`)
  }

  /**
   * Get an instance that is confirmed alive (window not destroyed).
   * Throws a clear error if the instance is missing or its window was closed.
   * Automatically cleans up stale entries from the instance map.
   */
  private requireAliveInstance(id: string): BrowserInstance {
    const instance = this.instances.get(id)
    if (!instance) throw new Error(`Browser instance not found: ${id}`)
    if (instance.window.isDestroyed()) {
      this.cleanupDestroyedInstance(instance, `lookup by id ${id}`)
      throw new Error(`Browser window was closed (instance: ${id})`)
    }
    return instance
  }

  private closedWindowError(id: string): Error {
    return new Error(`Browser window was closed (instance: ${id})`)
  }

  /**
   * Run an async operation against an alive-checked instance, translating
   * mid-command teardown into the same clear error `requireAliveInstance`
   * throws (SUV-0043). Electron surfaces a window destroyed while a command
   * is in flight as a raw "Object has been destroyed" TypeError — that text
   * must never reach a tool result. Any rejection that coincides with the
   * window being gone (destroyed, or already finalized out of the map) is
   * reported as the window closing, since that is what the caller needs to
   * know; other errors pass through untouched.
   */
  private async guardInstanceOp<T>(instance: BrowserInstance, op: () => Promise<T>): Promise<T> {
    instance.inFlightOps += 1
    try {
      return await op()
    } catch (error) {
      if (error instanceof Error && /object has been destroyed/i.test(error.message)) {
        throw this.closedWindowError(instance.id)
      }
      if (!this.instances.has(instance.id)) {
        throw this.closedWindowError(instance.id)
      }
      if (instance.window.isDestroyed()) {
        this.cleanupDestroyedInstance(instance, 'operation raced window teardown')
        throw this.closedWindowError(instance.id)
      }
      throw error
    } finally {
      instance.inFlightOps = Math.max(0, instance.inFlightOps - 1)
      // Every completed operation resets the idle clock (SUV-0044).
      instance.lastActivityAt = Date.now()
    }
  }

  async handleEmptyStateLaunchFromRenderer(
    senderWebContentsId: number,
    payload: BrowserEmptyStateLaunchPayload,
  ): Promise<BrowserEmptyStateLaunchResult> {
    const instance = this.findInstanceByPageWebContentsId(senderWebContentsId)
    if (!instance) {
      mainLog.warn(`[browser-pane] empty-state launch ignored: sender not mapped senderWebContentsId=${senderWebContentsId}`)
      return { ok: false, handled: false, reason: 'instance_not_found' }
    }

    const route = payload.route?.trim()
    if (!route) {
      mainLog.warn(`[browser-pane] empty-state launch missing route id=${instance.id}`)
      return { ok: false, handled: false, reason: 'missing_route' }
    }

    const token = payload.token ?? null
    const handled = await this.triggerEmptyStateRouteLaunch(instance, route, token, 'ipc')
    return {
      ok: true,
      handled,
      reason: handled ? undefined : 'duplicate',
    }
  }

  private findInstanceByPageWebContentsId(senderWebContentsId: number): BrowserInstance | undefined {
    for (const instance of this.instances.values()) {
      if (instance.pageWebContentsId === senderWebContentsId) {
        return instance
      }
    }
    return undefined
  }

  private resolveLaunchWorkspaceId(): string | null {
    if (!this.windowManager) return null

    const focusedWindow = this.windowManager.getFocusedWindow()
    if (focusedWindow) {
      const focusedWorkspaceId = this.windowManager.getWorkspaceForWindow(focusedWindow.webContents.id)
      if (focusedWorkspaceId) {
        return focusedWorkspaceId
      }
    }

    const managedWindows = this.windowManager.getAllWindows()
    return managedWindows[0]?.workspaceId ?? null
  }

  private buildDeepLinkFromRoute(route: string): string {
    const queryStart = route.indexOf('?')
    const routePath = queryStart >= 0 ? route.slice(0, queryStart) : route
    const routeQuery = queryStart >= 0 ? route.slice(queryStart + 1) : ''
    let normalizedPath = routePath.replace(/^\/+/, '')

    const workspaceId = this.resolveLaunchWorkspaceId()
    if (workspaceId && !normalizedPath.startsWith('workspace/')) {
      normalizedPath = `workspace/${encodeURIComponent(workspaceId)}/${normalizedPath}`
    }

    return `${CRAFT_DEEPLINK_SCHEME_PREFIX}${normalizedPath}${routeQuery ? `?${routeQuery}` : ''}`
  }

  private async triggerEmptyStateRouteLaunch(
    instance: BrowserInstance,
    route: string,
    token: string | null,
    source: 'hash' | 'ipc',
  ): Promise<boolean> {
    const dedupeToken = token ?? route
    if (dedupeToken && instance.lastLaunchToken === dedupeToken) {
      mainLog.info(`[browser-pane] ignoring duplicate empty-state launch id=${instance.id} source=${source} token=${dedupeToken}`)
      return false
    }

    instance.lastLaunchToken = dedupeToken
    const deepLink = this.buildDeepLinkFromRoute(route)
    mainLog.info(`[browser-pane] handling empty-state launch id=${instance.id} source=${source} route=${route} deepLink=${deepLink}`)

    await this.handleDeepLinkUrl(deepLink)
    return true
  }

  listInstances(): BrowserInstanceInfo[] {
    const infos: BrowserInstanceInfo[] = []
    for (const instance of this.instances.values()) {
      if (instance.window.isDestroyed()) {
        this.cleanupDestroyedInstance(instance, 'listInstances')
        continue
      }
      infos.push(this.toInfo(instance))
    }
    return infos
  }

  async listInstancesAsync(): Promise<BrowserInstanceInfo[]> {
    return this.listInstances()
  }

  async getInstanceAsync(id: string): Promise<BrowserInstanceSnapshot | undefined> {
    return this.getInstance(id)
  }

  async createForSessionAsync(
    sessionId: string,
    options?: { show?: boolean; workspaceId?: string | null },
  ): Promise<string> {
    return this.createForSession(sessionId, options)
  }

  async getOrCreateForSessionAsync(
    sessionId: string,
    options?: { workspaceId?: string | null },
  ): Promise<string> {
    return this.getOrCreateForSession(sessionId, options)
  }

  async focusBoundForSessionAsync(
    sessionId: string,
    options?: { workspaceId?: string | null },
  ): Promise<string> {
    return this.focusBoundForSession(sessionId, options)
  }

  getWindowCount(): number {
    return this.instances.size
  }

  getBrowserWindows(): BrowserWindow[] {
    return Array.from(this.instances.values())
      .map((instance) => instance.window)
      .filter((win) => !win.isDestroyed())
  }

  async navigate(id: string, url: string): Promise<{ url: string; title: string }> {
    const instance = this.requireAliveInstance(id)

    let normalizedUrl = url.trim()
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(normalizedUrl)
    const isAbout = normalizedUrl.startsWith('about:')
    if (!hasScheme && !isAbout) {
      const looksLikeHost = /^(localhost|\d{1,3}(?:\.\d{1,3}){3}|[\w-]+(?:\.[\w-]+)+)(?::\d+)?(?:\/|$)/i.test(normalizedUrl)
      if (looksLikeHost) {
        normalizedUrl = `https://${normalizedUrl}`
      } else {
        normalizedUrl = `https://duckduckgo.com/?q=${encodeURIComponent(normalizedUrl)}`
      }
    }

    const timeoutMs = 30_000
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null

    try {
      return await this.guardInstanceOp(instance, async () => {
        const loaded = instance.pageWebContents.loadURL(normalizedUrl)
        const timeout = new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error(`Navigation to "${normalizedUrl}" timed out after ${timeoutMs / 1000}s`)), timeoutMs)
        })
        await Promise.race([loaded, timeout])
        this.pushToolbarState(instance)

        return { url: instance.currentUrl, title: instance.title }
      })
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle)
      }
    }
  }

  async goBack(id: string): Promise<void> {
    const instance = this.requireAliveInstance(id)
    return this.guardInstanceOp(instance, async () => {
      if (instance.pageWebContents.canGoBack()) {
        instance.pageWebContents.goBack()
      }
    })
  }

  async goForward(id: string): Promise<void> {
    const instance = this.requireAliveInstance(id)
    return this.guardInstanceOp(instance, async () => {
      if (instance.pageWebContents.canGoForward()) {
        instance.pageWebContents.goForward()
      }
    })
  }

  reload(id: string): void {
    const instance = this.instances.get(id)
    if (!instance || instance.window.isDestroyed()) return
    instance.pageWebContents.reload()
  }

  stop(id: string): void {
    const instance = this.instances.get(id)
    if (!instance || instance.window.isDestroyed()) return
    instance.pageWebContents.stop()
  }

  /**
   * Make a window the command target and put it on screen. `show` says how:
   * - `focused` (default): the user asked for it, so it takes keyboard focus.
   * - `inactive`: an agent asked for it, so it comes on screen without taking
   *   keyboard focus from whatever the user is working in.
   * - `none`: only the command target moves; a hidden window stays hidden.
   */
  focus(id: string, options?: { show?: BrowserFocusShow }): void {
    const instance = this.instances.get(id)
    if (!instance) return

    const win = instance.window
    if (win.isDestroyed()) return

    // Focusing a pop-up makes it the session's command target; focusing a
    // top-level window targets that window itself again.
    const root = this.rootInstanceOf(instance)
    root.activePopupId = root === instance ? null : instance.id

    const show = options?.show ?? 'focused'
    if (show === 'none') {
      this.emitStateChange(instance)
      return
    }

    // If toolbar hasn't painted yet, defer showing until markToolbarReady runs.
    // Token guard prevents stale deferred focus from showing after hide/destroy.
    if (!instance.toolbarReady) {
      if (instance.pendingShowOnReady) {
        // The user's request outranks an agent's that is still waiting.
        if (show === 'focused') instance.pendingShowInactive = false
        return
      }
      instance.pendingShowOnReady = true
      instance.pendingShowInactive = show === 'inactive'
      const token = ++instance.pendingShowToken
      mainLog.info(`[browser-pane] focus deferred until ready id=${instance.id} token=${token} show=${show}`)
      return
    }

    this.showWindow(instance, show)
    this.emitStateChange(instance)
  }

  /** Put a window on screen, with keyboard focus (`focused`) or without it (`inactive`). */
  private showWindow(instance: BrowserInstance, show: 'focused' | 'inactive'): void {
    const win = instance.window
    this.detachFromHiddenOpener(instance)
    if (show === 'focused') {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    } else {
      // A window the user minimized, or one already on screen, is left where it is.
      if (win.isMinimized() || instance.isVisible) return
      win.showInactive()
    }
    instance.isVisible = true
  }

  /**
   * Showing a child window puts its hidden parent on screen with it, even when the child is shown
   * transparent for a capture. So a pop-up is tied to its opener's window only while the opener
   * is visible, and is cut loose before it is shown on its own.
   */
  private detachFromHiddenOpener(instance: BrowserInstance): void {
    if (!instance.parentInstanceId) return
    const opener = this.instances.get(instance.parentInstanceId)
    if (opener?.isVisible && !opener.window.isDestroyed()) return
    try {
      if (!instance.window.isDestroyed()) instance.window.setParentWindow(null)
    } catch {
      // closing
    }
  }

  hide(id: string): void {
    const instance = this.instances.get(id)
    if (!instance) return

    // Re-entrancy guard: bail if a hide is already in progress. Prevents the
    // 'close' listener from re-entering hide() during teardown, which can crash
    // Chromium's compositor when the BrowserView is mid-load.
    if (instance.isHiding) return

    const win = instance.window
    if (win.isDestroyed()) return

    instance.isHiding = true

    // Cancel any deferred show request queued before toolbar was ready.
    if (instance.pendingShowOnReady) {
      instance.pendingShowOnReady = false
      instance.pendingShowInactive = false
      instance.pendingShowToken += 1
    }

    this.forceCloseToolbarMenu(instance, 'window-hide')

    // Cancel an in-flight page load before hiding. Hiding the window while the
    // BrowserView is still loading can trigger a Chromium compositor assertion
    // and kill the main process.
    if (instance.isLoading) {
      try {
        const pageWc = instance.pageWebContents
        if (!pageWc.isDestroyed()) pageWc.stop()
      } catch (error) {
        mainLog.warn(`[browser-pane] failed to stop page load before hide id=${id}: ${(error as Error)?.message ?? error}`)
      }
    }

    win.hide()

    instance.isVisible = false

    // Defer the state-change callback so native window teardown completes before
    // listeners (which may touch BrowserView/Chromium internals) run.
    queueMicrotask(() => {
      instance.isHiding = false
      this.emitStateChange(instance)
    })
  }

  async getAccessibilitySnapshot(id: string): Promise<AccessibilitySnapshot> {
    const instance = this.requireAliveInstance(id)
    return this.guardInstanceOp(instance, () => instance.cdp.getAccessibilitySnapshot())
  }

  async clickAtCoordinates(id: string, x: number, y: number): Promise<void> {
    const instance = this.requireAliveInstance(id)

    try {
      await this.guardInstanceOp(instance, () => instance.cdp.clickAtCoordinates(x, y))
      instance.lastAction = {
        tool: 'browser_click_at',
        status: 'succeeded',
        timestamp: Date.now(),
      }
    } catch (error) {
      instance.lastAction = {
        tool: 'browser_click_at',
        status: 'failed',
        timestamp: Date.now(),
      }
      throw error
    }
  }

  async drag(id: string, x1: number, y1: number, x2: number, y2: number): Promise<void> {
    const instance = this.requireAliveInstance(id)

    try {
      await this.guardInstanceOp(instance, () => instance.cdp.drag(x1, y1, x2, y2))
      instance.lastAction = {
        tool: 'browser_drag',
        status: 'succeeded',
        timestamp: Date.now(),
      }
    } catch (error) {
      instance.lastAction = {
        tool: 'browser_drag',
        status: 'failed',
        timestamp: Date.now(),
      }
      throw error
    }
  }

  async typeText(id: string, text: string): Promise<void> {
    const instance = this.requireAliveInstance(id)

    try {
      await this.guardInstanceOp(instance, () => instance.cdp.typeText(text))
      instance.lastAction = {
        tool: 'browser_type',
        status: 'succeeded',
        timestamp: Date.now(),
      }
    } catch (error) {
      instance.lastAction = {
        tool: 'browser_type',
        status: 'failed',
        timestamp: Date.now(),
      }
      throw error
    }
  }

  async setClipboard(id: string, text: string): Promise<void> {
    const instance = this.requireAliveInstance(id)
    await this.guardInstanceOp(instance, () => instance.cdp.setClipboard(text))
  }

  async getClipboard(id: string): Promise<string> {
    const instance = this.requireAliveInstance(id)
    return this.guardInstanceOp(instance, () => instance.cdp.getClipboard())
  }

  async clickElement(
    id: string,
    ref: string,
    options?: { waitFor?: 'none' | 'navigation' | 'network-idle'; timeoutMs?: number }
  ): Promise<BrowserClickResult> {
    const instance = this.requireAliveInstance(id)
    // window.open runs inside the click handler, so popups it opens (or that were refused) are recorded by the time the click returns.
    const popupMark = this.popupEventSeq

    // One guard owns the ENTIRE command lifetime — click AND the optional
    // navigation/network wait — so the in-flight op count covers the whole
    // dispatched action (the reaper must never see this window as idle
    // mid-wait) and a window closed during the wait surfaces as the clear
    // closed error, not a navigation timeout.
    return this.guardInstanceOp(instance, async () => {
      try {
        const { via, note, point: _point, ...geometry } = await instance.cdp.clickElement(ref)
        instance.lastAction = {
          tool: 'browser_click',
          ref,
          status: 'succeeded',
          geometry,
          timestamp: Date.now(),
        }

        const waitFor = options?.waitFor ?? 'none'
        if (waitFor === 'navigation') {
          const timeoutMs = Math.max(100, options?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)
          await new Promise<void>((resolve, reject) => {
            const pageWc = instance.pageWebContents

            const timer = setTimeout(() => {
              cleanup()
              reject(new Error(
                `Click navigation wait timed out after ${timeoutMs}ms (no navigation event observed). `
                + `Tip: retry with "click ${ref}" (no navigation wait), then use "wait url <pattern>" or "wait network-idle".`
              ))
            }, timeoutMs)

            const onNav = () => {
              cleanup()
              resolve()
            }

            // The event-based wait would otherwise dangle until timeout when
            // the window dies mid-wait — reject promptly with the teardown
            // signal (the outer guard translates it to the closed error).
            const onDestroyed = () => {
              cleanup()
              reject(this.closedWindowError(instance.id))
            }

            const cleanup = () => {
              clearTimeout(timer)
              // Touching a destroyed webContents here would throw inside the
              // timer callback.
              if (!pageWc.isDestroyed()) {
                pageWc.removeListener('did-navigate', onNav)
                pageWc.removeListener('did-navigate-in-page', onNav)
                pageWc.removeListener('destroyed', onDestroyed)
              }
            }

            pageWc.once('did-navigate', onNav)
            pageWc.once('did-navigate-in-page', onNav)
            pageWc.once('destroyed', onDestroyed)
          })
        } else if (waitFor === 'network-idle') {
          await this.waitFor(id, { kind: 'network-idle', timeoutMs: options?.timeoutMs })
        }
        const popup = this.describePopupEvents(instance, popupMark)
        return { via, ...(note ? { note } : {}), ...(popup ? { popup } : {}) }
      } catch (error) {
        instance.lastAction = {
          tool: 'browser_click',
          ref,
          status: 'failed',
          timestamp: Date.now(),
        }
        throw error
      }
    })
  }

  async fillElement(id: string, ref: string, value: string): Promise<void> {
    const instance = this.requireAliveInstance(id)

    try {
      const geometry = await this.guardInstanceOp(instance, () => instance.cdp.fillElement(ref, value))
      instance.lastAction = {
        tool: 'browser_fill',
        ref,
        status: 'succeeded',
        geometry,
        timestamp: Date.now(),
      }
    } catch (error) {
      instance.lastAction = {
        tool: 'browser_fill',
        ref,
        status: 'failed',
        timestamp: Date.now(),
      }
      throw error
    }
  }

  async selectOption(id: string, ref: string, value: string): Promise<void> {
    const instance = this.requireAliveInstance(id)

    try {
      const geometry = await this.guardInstanceOp(instance, () => instance.cdp.selectOption(ref, value))
      instance.lastAction = {
        tool: 'browser_select',
        ref,
        status: 'succeeded',
        geometry,
        timestamp: Date.now(),
      }
    } catch (error) {
      instance.lastAction = {
        tool: 'browser_select',
        ref,
        status: 'failed',
        timestamp: Date.now(),
      }
      throw error
    }
  }

  private suspendOverlayForCapture(instance: BrowserInstance): boolean {
    const shouldSuspend = !!instance.agentControl?.active
      && instance.nativeOverlayReady

    if (!shouldSuspend || !instance.nativeOverlayView) return false

    instance.nativeOverlayView.setBounds({ x: 0, y: 0, width: 0, height: 0 })
    return true
  }

  private restoreOverlayAfterCapture(instance: BrowserInstance, suspended: boolean): void {
    if (!suspended) return
    this.updateNativeOverlayState(instance)
  }

  async screenshot(id: string, options?: BrowserScreenshotOptions): Promise<BrowserScreenshotResult> {
    const instance = this.requireAliveInstance(id)
    return this.guardInstanceOp(instance, () => this.screenshotImpl(instance, options))
  }

  private async screenshotImpl(instance: BrowserInstance, options?: BrowserScreenshotOptions): Promise<BrowserScreenshotResult> {
    // Hide native agent overlay so it doesn't appear in captures
    const suspendedOverlay = this.suspendOverlayForCapture(instance)

    try {
      // When annotating, force agent mode and gather refs from accessibility tree
      const annotate = !!options?.annotate
      const mode = (annotate || options?.mode === 'agent') ? 'agent' : 'raw'

      if (mode === 'raw') {
        const viewport = await instance.cdp.getViewportMetrics()
        const captured = await this.capturePageWithRecovery(instance, {
          mode,
          errorPrefix: 'screenshot',
          dpr: viewport.dpr,
          format: options?.format,
          jpegQuality: options?.jpegQuality,
        })

        // Warnings (a stale frame, a reveal) always reach the agent, metadata or not.
        return {
          imageBuffer: captured.imageBuffer,
          imageFormat: captured.imageFormat,
          metadata: options?.includeMetadata || captured.warnings.length > 0
            ? {
              mode: 'raw',
              warnings: captured.warnings.length > 0 ? captured.warnings : undefined,
            }
            : undefined,
        }
      }

      const warnings: string[] = []
      const geometries: ElementGeometry[] = []

      const MAX_ANNOTATED_REFS = 100
      let refs = options?.refs ?? []

      if (annotate) {
        try {
          const snapshot = await instance.cdp.getAccessibilitySnapshot()
          refs = snapshot.nodes.map((node) => node.ref)
        } catch (error) {
          warnings.push(`Accessibility snapshot for annotation failed: ${error instanceof Error ? error.message : String(error)}`)
          refs = []
        }
      }

      const settled = await Promise.allSettled(
        refs.map((ref) => instance.cdp.getElementGeometry(ref)),
      )

      for (let i = 0; i < settled.length; i++) {
        const result = settled[i]!
        if (result.status === 'fulfilled') {
          geometries.push(result.value)
        } else if (!annotate) {
          const reason = result.reason instanceof Error ? result.reason.message : String(result.reason)
          warnings.push(`Could not resolve ref ${refs[i]}: ${reason}`)
        }
      }

      if (annotate) {
        // The snapshot lists the whole page in document order; label what the image shows.
        const viewport = await instance.cdp.getViewportMetrics()
        const onScreen = geometries.filter(({ box }) => box.width > 0 && box.height > 0
          && box.x < viewport.width && box.y < viewport.height && box.x + box.width > 0 && box.y + box.height > 0)
        if (onScreen.length > MAX_ANNOTATED_REFS) {
          warnings.push(`Annotation capped at ${MAX_ANNOTATED_REFS} of ${onScreen.length} on-screen elements`)
        }
        geometries.splice(0, geometries.length, ...onScreen.slice(0, MAX_ANNOTATED_REFS))
      }

      if (options?.includeLastAction && instance.lastAction?.geometry) {
        geometries.push(instance.lastAction.geometry)
      }

      const metadataText = instance.lastAction
        ? `${instance.lastAction.tool} • ${instance.lastAction.status} • ${new Date(instance.lastAction.timestamp).toISOString()}`
        : `browser_screenshot • ${new Date().toISOString()}`

      let annotationPartial = false

      try {
        if (geometries.length > 0 || options?.includeMetadata) {
          await instance.cdp.renderTemporaryOverlay({
            geometries,
            includeMetadata: !!options?.includeMetadata,
            metadataText,
            includeClickPoints: true,
          })
        }
      } catch (error) {
        annotationPartial = true
        warnings.push(`Annotation overlay failed: ${error instanceof Error ? error.message : String(error)}`)
      }

      try {
        const viewport = await instance.cdp.getViewportMetrics()
        const captured = await this.capturePageWithRecovery(instance, {
          mode,
          errorPrefix: 'screenshot',
          dpr: viewport.dpr,
          format: options?.format,
          jpegQuality: options?.jpegQuality,
        })

        if (captured.warnings.length > 0) {
          warnings.push(...captured.warnings)
        }

        return {
          imageBuffer: captured.imageBuffer,
          imageFormat: captured.imageFormat,
          metadata: {
            mode: 'agent',
            viewport,
            targets: geometries.map((g) => ({
              ref: g.ref,
              role: g.role,
              name: g.name,
              box: g.box,
              clickPoint: g.clickPoint,
            })),
            action: instance.lastAction
              ? {
                tool: instance.lastAction.tool,
                ref: instance.lastAction.ref,
                status: instance.lastAction.status,
                timestamp: instance.lastAction.timestamp,
              }
              : undefined,
            annotationPartial,
            warnings: warnings.length > 0 ? warnings : undefined,
          },
        }
      } finally {
        try {
          await instance.cdp.clearTemporaryOverlay()
        } catch {
          // ignore cleanup errors
        }
      }
    } finally {
      this.restoreOverlayAfterCapture(instance, suspendedOverlay)
    }
  }

  async screenshotRegion(id: string, target: BrowserScreenshotRegionTarget): Promise<BrowserScreenshotResult> {
    const instance = this.requireAliveInstance(id)
    return this.guardInstanceOp(instance, () => this.screenshotRegionImpl(instance, target))
  }

  private async screenshotRegionImpl(instance: BrowserInstance, target: BrowserScreenshotRegionTarget): Promise<BrowserScreenshotResult> {
    const hasCoords = [target.x, target.y, target.width, target.height].every((v) => typeof v === 'number')
    const hasRef = typeof target.ref === 'string' && target.ref.length > 0
    const hasSelector = typeof target.selector === 'string' && target.selector.length > 0

    const modeCount = [hasCoords, hasRef, hasSelector].filter(Boolean).length
    if (modeCount === 0) {
      throw new Error('Region screenshot requires either coordinates, ref, or selector')
    }
    if (modeCount > 1) {
      throw new Error('Region screenshot target is ambiguous. Provide only one of coordinates, ref, or selector')
    }

    const suspendedOverlay = this.suspendOverlayForCapture(instance)

    try {
      let box: { x: number; y: number; width: number; height: number }

      if (hasRef) {
        const geometry = await instance.cdp.getElementGeometry(String(target.ref))
        box = { ...geometry.box }
      } else if (hasSelector) {
        const geometry = await instance.cdp.getElementGeometryBySelector(String(target.selector))
        box = { ...geometry.box }
      } else {
        box = {
          x: Number(target.x),
          y: Number(target.y),
          width: Number(target.width),
          height: Number(target.height),
        }
      }

      const padding = Math.max(0, Number(target.padding ?? 0))
      box = {
        x: box.x - padding,
        y: box.y - padding,
        width: box.width + padding * 2,
        height: box.height + padding * 2,
      }

      const viewport = await instance.cdp.getViewportMetrics()

      const clippedX = Math.max(0, Math.floor(box.x))
      const clippedY = Math.max(0, Math.floor(box.y))
      const maxWidth = Math.max(0, Math.floor(viewport.width - clippedX))
      const maxHeight = Math.max(0, Math.floor(viewport.height - clippedY))
      const clippedWidth = Math.min(Math.max(1, Math.floor(box.width)), maxWidth)
      const clippedHeight = Math.min(Math.max(1, Math.floor(box.height)), maxHeight)

      if (maxWidth <= 0 || maxHeight <= 0 || clippedWidth <= 0 || clippedHeight <= 0) {
        throw new Error('Resolved screenshot region is outside the current viewport')
      }

      const captured = await this.capturePageWithRecovery(instance, {
        mode: 'region',
        errorPrefix: 'region screenshot',
        rect: {
          x: clippedX,
          y: clippedY,
          width: clippedWidth,
          height: clippedHeight,
        },
        dpr: viewport.dpr,
        format: target.format,
        jpegQuality: target.jpegQuality,
      })

      return {
        imageBuffer: captured.imageBuffer,
        imageFormat: captured.imageFormat,
        metadata: {
          mode: 'raw',
          viewport,
          region: {
            x: clippedX,
            y: clippedY,
            width: clippedWidth,
            height: clippedHeight,
          },
          targetMode: hasRef ? 'ref' : hasSelector ? 'selector' : 'coords',
          warnings: captured.warnings.length > 0 ? captured.warnings : undefined,
        },
      }
    } finally {
      this.restoreOverlayAfterCapture(instance, suspendedOverlay)
    }
  }

  private async capturePageWithRecovery(
    instance: BrowserInstance,
    options: {
      mode: 'raw' | 'agent' | 'region'
      errorPrefix: 'screenshot' | 'region screenshot'
      rect?: { x: number; y: number; width: number; height: number }
      dpr?: number
      format?: 'png' | 'jpeg'
      jpegQuality?: number
    },
  ): Promise<{ imageBuffer: Buffer; imageFormat: 'png' | 'jpeg'; warnings: string[] }> {
    // A hidden page stops painting. Captured while its surface lingers, it gave its last frame,
    // which agents took for the current page (found 2026-10-11); later the surface is gone and
    // capturePage fails. Unthrottled it keeps painting while it can; hidden captures are used only
    // once it has painted, otherwise the window is shown invisibly for the capture.
    const unthrottledForCapture = !instance.rendersWhileHidden
    if (unthrottledForCapture) this.setRendersWhileHidden(instance, true)
    try {
      return await this.capturePageWhenPainted(instance, options)
    } finally {
      if (unthrottledForCapture && !instance.agentControl?.active) this.setRendersWhileHidden(instance, false)
    }
  }

  private async capturePageWhenPainted(
    instance: BrowserInstance,
    options: {
      mode: 'raw' | 'agent' | 'region'
      errorPrefix: 'screenshot' | 'region screenshot'
      rect?: { x: number; y: number; width: number; height: number }
      dpr?: number
      format?: 'png' | 'jpeg'
      jpegQuality?: number
    },
  ): Promise<{ imageBuffer: Buffer; imageFormat: 'png' | 'jpeg'; warnings: string[] }> {
    let rescueUsed = false
    let sawDisplaySurfaceUnavailable = false
    const warnings: string[] = []
    const imageOpts = { dpr: options.dpr, format: options.format, jpegQuality: options.jpegQuality }

    const painting = await this.pageIsPainting(instance, SCREENSHOT_FRAME_TIMEOUT_MS)
    if (!painting) {
      mainLog.warn(`[browser-pane] ${options.errorPrefix} page not painting instance=${instance.id} visible=${instance.isVisible} url=${instance.currentUrl}`)
    }

    for (let attempt = 1; painting && attempt <= SCREENSHOT_HIDDEN_CAPTURE_ATTEMPTS; attempt += 1) {
      let result: { buffer: Buffer; format: 'png' | 'jpeg' } | null = null
      try {
        result = await this.capturePageImage(instance, {
          rect: options.rect,
          useHiddenCaptureOptions: true,
          ...imageOpts,
        })
      } catch (error) {
        if (this.isDisplaySurfaceUnavailableError(error)) {
          sawDisplaySurfaceUnavailable = true
          mainLog.warn(
            `[browser-pane] ${options.errorPrefix} display surface unavailable instance=${instance.id} mode=${options.mode} attempt=${attempt}/${SCREENSHOT_HIDDEN_CAPTURE_ATTEMPTS} visible=${instance.isVisible} url=${instance.currentUrl}`,
          )
        } else {
          throw error
        }
      }

      if (result) {
        if (attempt > 1) {
          warnings.push(`Capture recovered after ${attempt} hidden attempt${attempt === 1 ? '' : 's'}.`)
        }
        return { imageBuffer: result.buffer, imageFormat: result.format, warnings }
      }

      mainLog.warn(
        `[browser-pane] ${options.errorPrefix} empty capture attempt instance=${instance.id} mode=${options.mode} attempt=${attempt}/${SCREENSHOT_HIDDEN_CAPTURE_ATTEMPTS} visible=${instance.isVisible} isLoading=${instance.isLoading} url=${instance.currentUrl}`,
      )

      if (attempt < SCREENSHOT_HIDDEN_CAPTURE_ATTEMPTS) {
        await this.waitForScreenshotReadiness(instance.id)
      }
    }

    const window = instance.window
    const wasVisible = instance.isVisible

    if (!window.isDestroyed()) {
      let undoReveal: (() => void) | null = null
      try {
        if (!wasVisible) {
          if (window.isMinimized()) {
            window.restore()
          }
          // A hidden page has no surface to copy, so it must be on screen for a moment.
          this.detachFromHiddenOpener(instance)
          undoReveal = this.revealInvisiblyForCapture(window)
          instance.isVisible = true
          this.emitStateChange(instance)
          rescueUsed = true
          await this.waitForScreenshotReadiness(instance.id)
        }
        // Covered by other windows the page may still not paint: say so rather than pass an old frame off as current.
        const paintedForRescue = await this.pageIsPainting(instance, SCREENSHOT_RESCUE_FRAME_TIMEOUT_MS)

        let rescueResult: { buffer: Buffer; format: 'png' | 'jpeg' } | null = null
        try {
          rescueResult = await this.capturePageImage(instance, {
            rect: options.rect,
            useHiddenCaptureOptions: false,
            ...imageOpts,
          })
        } catch (error) {
          if (this.isDisplaySurfaceUnavailableError(error)) {
            sawDisplaySurfaceUnavailable = true
            mainLog.warn(
              `[browser-pane] ${options.errorPrefix} display surface unavailable during rescue instance=${instance.id} mode=${options.mode} visible=${instance.isVisible} url=${instance.currentUrl}`,
            )
          } else {
            throw error
          }
        }

        if (rescueResult) {
          if (rescueUsed) {
            warnings.push('The hidden window was shown invisibly for a moment to render this capture.')
          }
          if (!paintedForRescue) warnings.push(STALE_FRAME_WARNING)
          return { imageBuffer: rescueResult.buffer, imageFormat: rescueResult.format, warnings }
        }
      } finally {
        if (!wasVisible && !window.isDestroyed()) {
          if (undoReveal) undoReveal()
          else window.hide()
          instance.isVisible = false
          this.emitStateChange(instance)
        }
      }
    }

    mainLog.warn(
      `[browser-pane] ${options.errorPrefix} capture failed after recovery instance=${instance.id} mode=${options.mode} visible=${instance.isVisible} isLoading=${instance.isLoading} url=${instance.currentUrl} rescueUsed=${rescueUsed}`,
    )

    if (sawDisplaySurfaceUnavailable) {
      throw new Error(
        `Failed to capture ${options.errorPrefix}: current display surface is unavailable. `
        + `Try showing the browser window first ("open --foreground") and retry.`
      )
    }

    throw new Error(`Failed to capture ${options.errorPrefix}: empty image buffer`)
  }

  /**
   * Show a hidden window for a capture without the user seeing it, click-through either way.
   * macOS and Windows: transparent and floating above other apps' windows (a plain showInactive
   * left it behind the frontmost app, and covered windows are not painted). Linux has no window
   * opacity, so the window is parked beyond every display instead (no taskbar entry); Wayland
   * ignores positions, so there it still shows briefly. Returns the undo, which hides it again.
   */
  private revealInvisiblyForCapture(window: BrowserWindow): () => void {
    window.setIgnoreMouseEvents(true)
    if (process.platform === 'linux') {
      const bounds = window.getBounds()
      const beyondDisplays = Math.max(...screen.getAllDisplays().map(({ bounds: display }) => display.x + display.width)) + 100
      window.setSkipTaskbar(true)
      window.setPosition(beyondDisplays, bounds.y)
      window.showInactive()
      return () => {
        window.hide()
        window.setBounds(bounds)
        window.setSkipTaskbar(false)
        window.setIgnoreMouseEvents(false)
      }
    }
    const opacity = window.getOpacity()
    window.setOpacity(0)
    window.setAlwaysOnTop(true, 'floating')
    window.showInactive()
    return () => {
      window.hide()
      window.setAlwaysOnTop(false)
      window.setIgnoreMouseEvents(false)
      window.setOpacity(opacity)
    }
  }

  /**
   * Whether the page renders frames right now: two animation frames within the timeout. A page
   * that isn't painting would be captured from its last composited frame.
   */
  private async pageIsPainting(instance: BrowserInstance, timeoutMs: number): Promise<boolean> {
    const webContents = instance.pageWebContents
    if (webContents.isDestroyed()) return false
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const painted = await Promise.race([
        webContents.executeJavaScript('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))'),
        new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs) }),
      ])
      return painted === true
    } catch {
      return false
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /**
   * Turn background throttling off (or back on) for the page. Off, a window that was just hidden or
   * is covered keeps drawing frames, and timers and animations run at full speed: wanted while an
   * agent drives the page, not for idle windows.
   */
  private setRendersWhileHidden(instance: BrowserInstance, renders: boolean): void {
    if (instance.rendersWhileHidden === renders) return
    const webContents = instance.pageWebContents
    if (webContents.isDestroyed()) return
    webContents.setBackgroundThrottling(!renders)
    instance.rendersWhileHidden = renders
  }

  private isDisplaySurfaceUnavailableError(error: unknown): boolean {
    if (!(error instanceof Error)) return false
    return error.message.toLowerCase().includes('current display surface not available for capture')
  }

  private async capturePageImage(
    instance: BrowserInstance,
    options: {
      rect?: { x: number; y: number; width: number; height: number }
      useHiddenCaptureOptions: boolean
      dpr?: number
      format?: 'png' | 'jpeg'
      jpegQuality?: number
    },
  ): Promise<{ buffer: Buffer; format: 'png' | 'jpeg' } | null> {
    const captureOpts = options.useHiddenCaptureOptions
      ? { stayHidden: true, stayAwake: true }
      : undefined

    let image = options.rect
      ? await instance.pageWebContents.capturePage(options.rect, captureOpts)
      : await instance.pageWebContents.capturePage(undefined, captureOpts)

    if (image.isEmpty()) {
      return null
    }

    // Downscale from device pixels to CSS pixels so screenshot coordinates
    // match click-at viewport coordinates (uses Skia Lanczos via 'best')
    const dpr = options.dpr ?? 1
    if (dpr > 1) {
      const size = image.getSize()
      image = image.resize({
        width: Math.round(size.width / dpr),
        height: Math.round(size.height / dpr),
        quality: 'best',
      })
    }

    const fmt = options.format ?? 'png'
    const encoded = fmt === 'jpeg'
      ? image.toJPEG(options.jpegQuality ?? 80)
      : image.toPNG()

    if (!encoded || encoded.length === 0) {
      return null
    }

    return { buffer: encoded, format: fmt }
  }

  private async waitForScreenshotReadiness(instanceId: string): Promise<void> {
    try {
      await this.waitFor(instanceId, {
        kind: 'network-idle',
        timeoutMs: SCREENSHOT_NETWORK_IDLE_TIMEOUT_MS,
        idleMs: SCREENSHOT_NETWORK_IDLE_MS,
      })
    } catch {
      // network-idle can fail on continuously active pages; still proceed after bounded delay
    }

    await this.sleep(SCREENSHOT_RETRY_DELAY_MS)
  }

  getConsoleLogs(id: string, options?: BrowserConsoleOptions): BrowserConsoleEntry[] {
    const instance = this.requireAliveInstance(id)

    const level = options?.level ?? 'all'
    const limit = Math.max(1, Math.min(500, Number(options?.limit ?? 50)))

    const filtered = level === 'all'
      ? instance.consoleLogs
      : instance.consoleLogs.filter((entry) => entry.level === level)

    return filtered.slice(-limit)
  }

  getNetworkLogs(id: string, options?: BrowserNetworkOptions): BrowserNetworkEntry[] {
    const instance = this.requireAliveInstance(id)

    const statusFilter = options?.status ?? 'all'
    const limit = Math.max(1, Math.min(500, Number(options?.limit ?? 50)))
    const method = options?.method?.toUpperCase()
    const resourceType = options?.resourceType?.toLowerCase()

    const filtered = instance.networkLogs.filter((entry) => {
      if (method && entry.method !== method) return false
      if (resourceType && entry.resourceType.toLowerCase() !== resourceType) return false

      if (statusFilter === 'all') return true
      if (statusFilter === 'failed') return !entry.ok
      if (statusFilter === '2xx') return entry.status >= 200 && entry.status < 300
      if (statusFilter === '3xx') return entry.status >= 300 && entry.status < 400
      if (statusFilter === '4xx') return entry.status >= 400 && entry.status < 500
      if (statusFilter === '5xx') return entry.status >= 500 && entry.status < 600
      return true
    })

    return filtered.slice(-limit)
  }

  async waitFor(id: string, args: BrowserWaitArgs): Promise<BrowserWaitResult> {
    const instance = this.requireAliveInstance(id)
    // One guard for the whole wait: the op count must cover the full command
    // duration (not just each predicate evaluation), or the reaper could
    // destroy a window a long wait is actively watching.
    return this.guardInstanceOp(instance, () => this.waitForImpl(instance, args))
  }

  private async waitForImpl(instance: BrowserInstance, args: BrowserWaitArgs): Promise<BrowserWaitResult> {
    const timeoutMs = Math.max(100, args.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)
    const pollMs = Math.max(25, args.pollMs ?? DEFAULT_WAIT_POLL_MS)
    const idleMs = Math.max(100, args.idleMs ?? 700)
    const started = Date.now()

    const until = async (predicate: () => Promise<boolean>, detail: string): Promise<BrowserWaitResult> => {
      while (Date.now() - started <= timeoutMs) {
        // A wait can outlive the window (another session's close, user close).
        // Bail with the clear closed error instead of polling a dead target
        // until timeout (url/network-idle predicates never touch webContents,
        // so without this check they would spin blind).
        if (instance.window.isDestroyed() || !this.instances.has(instance.id)) {
          throw this.closedWindowError(instance.id)
        }
        if (await predicate()) {
          return {
            ok: true,
            kind: args.kind,
            elapsedMs: Date.now() - started,
            detail,
          }
        }
        await this.sleep(pollMs)
      }
      throw new Error(`Wait timed out after ${timeoutMs}ms (${args.kind})`)
    }

    if (args.kind === 'selector') {
      const selector = args.value?.trim()
      if (!selector) throw new Error('browser_wait selector requires value')
      return until(async () => {
        const exists = await instance.pageWebContents.executeJavaScript(
          `Boolean(document.querySelector(${JSON.stringify(selector)}))`
        )
        return Boolean(exists)
      }, `selector matched: ${selector}`)
    }

    if (args.kind === 'text') {
      const text = args.value?.trim()
      if (!text) throw new Error('browser_wait text requires value')
      return until(async () => {
        const found = await instance.pageWebContents.executeJavaScript(
          `document.body && document.body.innerText && document.body.innerText.includes(${JSON.stringify(text)})`
        )
        return Boolean(found)
      }, `text found: ${text}`)
    }

    if (args.kind === 'url') {
      const needle = args.value?.trim()
      if (!needle) throw new Error('browser_wait url requires value')
      return until(async () => {
        return instance.currentUrl.includes(needle)
      }, `url matched: ${needle}`)
    }

    if (args.kind === 'network-idle') {
      const wcId = instance.pageWebContentsId
      return until(async () => {
        const inflight = this.inFlightRequestIdsByWebContentsId.get(wcId)?.size ?? 0
        const last = this.lastNetworkActivityByWebContentsId.get(wcId) ?? started
        return inflight === 0 && (Date.now() - last) >= idleMs
      }, `network idle for ${idleMs}ms`)
    }

    throw new Error(`Unknown wait kind: ${args.kind}`)
  }

  async sendKey(id: string, args: BrowserKeyArgs): Promise<void> {
    const instance = this.requireAliveInstance(id)

    const key = args.key?.trim()
    if (!key) throw new Error('browser_key requires key')

    const modifiers = (args.modifiers ?? []) as Array<'shift' | 'control' | 'alt' | 'meta'>

    await this.guardInstanceOp(instance, async () => {
      // CDP needs no window focus (agent windows are usually hidden); unknown keys and Ctrl/Cmd
      // shortcuts stay on the native path.
      if (await instance.cdp.pressKey(key, modifiers)) return

      instance.pageWebContents.sendInputEvent({
        type: 'keyDown',
        keyCode: key,
        modifiers,
      } as any)
      instance.pageWebContents.sendInputEvent({
        type: 'keyUp',
        keyCode: key,
        modifiers,
      } as any)
    })
  }

  async getDownloads(id: string, options?: BrowserDownloadOptions): Promise<BrowserDownloadEntry[]> {
    const instance = this.requireAliveInstance(id)

    // Whole-lifetime guard: a `downloads wait` is an active command for its
    // full duration — the op count keeps the reaper away and teardown
    // mid-wait surfaces as the clear closed error.
    return this.guardInstanceOp(instance, async () => {
      const action = options?.action ?? 'list'
      const limit = Math.max(1, Math.min(200, Number(options?.limit ?? 20)))

      if (action === 'wait') {
        const timeoutMs = Math.max(100, Number(options?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS))
        const started = Date.now()
        while (Date.now() - started <= timeoutMs) {
          if (instance.window.isDestroyed() || !this.instances.has(instance.id)) {
            throw this.closedWindowError(instance.id)
          }
          const hasTerminal = instance.downloads.some((d) => d.state === 'completed' || d.state === 'interrupted' || d.state === 'cancelled')
          if (hasTerminal) break
          await this.sleep(100)
        }
      }

      return instance.downloads.slice(-limit)
    })
  }

  // validateUploadFilePath removed — uses shared validateFilePath from @craft-agent/server-core/handlers

  async uploadFile(id: string, ref: string, filePaths: string[]): Promise<ElementGeometry> {
    const instance = this.requireAliveInstance(id)

    const safePaths: string[] = []
    for (const p of filePaths) {
      const workspaceId = this.resolveLaunchWorkspaceId()
      const safePath = await validateFilePath(p, getWorkspaceAllowedDirs(workspaceId))
      if (!existsSync(safePath)) throw new Error(`File not found: ${p}`)
      safePaths.push(safePath)
    }

    return this.guardInstanceOp(instance, () => instance.cdp.setFileInputFiles(ref, safePaths))
  }

  windowResize(id: string, width: number, height: number): { width: number; height: number } {
    const instance = this.requireAliveInstance(id)

    const requestedViewportWidth = Math.max(320, Math.floor(width))
    const requestedViewportHeight = Math.max(240, Math.floor(height))
    // A pop-up's page fills its window; only top-level windows carry the toolbar.
    const chromeHeight = instance.toolbarView ? TOOLBAR_HEIGHT : 0
    instance.window.setContentSize(requestedViewportWidth, requestedViewportHeight + chromeHeight)

    this.layoutAllViews(instance)

    // Return effective viewport dimensions after OS/window min-size constraints are applied.
    const [appliedContentWidth, appliedContentHeight] = instance.window.getContentSize()
    return {
      width: Math.max(0, Math.floor(appliedContentWidth)),
      height: Math.max(0, Math.floor(appliedContentHeight - chromeHeight)),
    }
  }

  async evaluate(id: string, expression: string): Promise<unknown> {
    const instance = this.requireAliveInstance(id)
    return this.guardInstanceOp(instance, () => instance.pageWebContents.executeJavaScript(expression))
  }

  /**
   * Classifies the page (see security-challenge.ts). `detected` means the user has to
   * solve a challenge; it is only reported once a second look confirms it.
   * A real browser_tool command path (SUV-0043): a destroyed window surfaces the clear
   * closed error, not a benign "no challenge" result.
   */
  async detectSecurityChallenge(id: string): Promise<BrowserSecurityChallenge> {
    const instance = this.requireAliveInstance(id)
    return this.guardInstanceOp(instance, async () => {
      const first = await this.checkSecurityChallenge(instance)
      let verdict = first
      if (first.detected) {
        await this.sleep(SECURITY_CHALLENGE_CONFIRM_DELAY_MS)
        if (instance.window.isDestroyed() || !this.instances.has(instance.id)) throw this.closedWindowError(instance.id)
        verdict = await this.checkSecurityChallenge(instance)
      }

      if (verdict.detected || verdict.suspected) {
        mainLog.info(`[browser-pane] security challenge ${verdict.detected ? 'detected' : 'suspected'} id=${id} provider=${verdict.provider} signals=[${verdict.signals.join(', ')}]`)
      } else if (verdict.provider === 'access-denied') {
        mainLog.info(`[browser-pane] access-denied page id=${id} signals=[${verdict.signals.join(', ')}]`)
      } else if (first.detected) {
        mainLog.info(`[browser-pane] security challenge not confirmed on re-check id=${id} provider=${first.provider} signals=[${first.signals.join(', ')}]`)
      }

      return verdict
    })
  }

  /**
   * Rethrow errors that mean the window died mid-probe; anything else is a
   * transient page-state failure this best-effort detector may ignore.
   */
  private rethrowIfTeardown(instance: BrowserInstance, error: unknown): void {
    if (instance.window.isDestroyed() || !this.instances.has(instance.id)) throw this.closedWindowError(instance.id)
    if (error instanceof Error && /object has been destroyed/i.test(error.message)) throw error
  }

  /** One look at the page: a page-script round trip plus accessibility counts, then the classifier. */
  private async checkSecurityChallenge(instance: BrowserInstance): Promise<BrowserSecurityChallenge> {
    // Popup instances have no pageView; pageWebContents covers both (D10).
    const pageWc = instance.pageWebContents
    const url = instance.currentUrl
    const facts: SecurityChallengeFacts = { url, loading: pageWc.isLoading(), urlChanged: false, page: null, ax: null }

    // Mid-navigation there is no verdict to give, and executeJavaScript would wait for the load.
    if (!facts.loading) {
      try {
        facts.page = await pageWc.executeJavaScript(SECURITY_CHALLENGE_PAGE_SCRIPT)
      } catch (error) {
        this.rethrowIfTeardown(instance, error)
        // JS evaluation can fail if the page is in a weird state; without facts there is no verdict.
      }
      if (facts.page) {
        try {
          const snapshot = await instance.cdp.getAccessibilitySnapshot()
          facts.ax = { nodes: snapshot.nodes.length, actionable: countActionableAxNodes(snapshot.nodes) }
        } catch (error) {
          this.rethrowIfTeardown(instance, error)
          // AX snapshot can fail transiently during navigation; it is context only.
        }
      }
      facts.urlChanged = instance.currentUrl !== url
    }

    try {
      return classifyAccessDenied(facts, classifySecurityChallenge(facts))
    } catch {
      // A page that patches DOM built-ins can hand back malformed facts; never fail the calling command.
      return noSecurityChallenge()
    }
  }

  async scroll(id: string, direction: 'up' | 'down' | 'left' | 'right', amount = 500): Promise<void> {
    const instance = this.requireAliveInstance(id)

    const deltaX = direction === 'left' ? -amount : direction === 'right' ? amount : 0
    const deltaY = direction === 'up' ? -amount : direction === 'down' ? amount : 0

    await this.guardInstanceOp(instance, () =>
      instance.pageWebContents.executeJavaScript(`window.scrollBy(${deltaX}, ${deltaY})`))
  }

  bindSession(id: string, sessionId: string, options?: { workspaceId?: string | null }): void {
    const target = this.instances.get(id)
    // A pop-up is held through its opener: binding one binds the whole chain
    // from its top-level window, which is what getBoundForSession looks up.
    // Binding only the pop-up would leave the opener unbound after turn-end
    // unbinding, and the next lookup would miss the chain entirely.
    const instance = target ? this.rootInstanceOf(target) : undefined
    if (instance) {
      if (instance.window.isDestroyed()) {
        // Never bind a session to a dead window — the very next command would
        // hit the destroyed-window path. Drop the stale entry instead.
        this.cleanupDestroyedInstance(instance, `bindSession(${sessionId})`)
        return
      }
      instance.boundSessionId = sessionId
      instance.ownerType = 'session'
      instance.ownerSessionId = sessionId
      instance.lastActivityAt = Date.now()
      // Adopt the new binder's workspace. Manual windows being reused for a
      // session start carrying that session's workspace so the receiving
      // workspace's UI sees them and others don't.
      if (options?.workspaceId !== undefined) {
        instance.workspaceId = options.workspaceId
      }
      this.emitStateChange(instance)
      // A window's pop-ups belong to whoever holds the window.
      for (const popup of this.descendantPopupsOf(instance)) {
        if (popup.window.isDestroyed()) continue
        popup.boundSessionId = sessionId
        popup.ownerType = 'session'
        popup.ownerSessionId = sessionId
        popup.lastActivityAt = Date.now()
        if (options?.workspaceId !== undefined) popup.workspaceId = options.workspaceId
        this.emitStateChange(popup)
      }
    }
  }

  unbindSession(id: string): void {
    const instance = this.instances.get(id)
    if (instance) {
      instance.boundSessionId = null
      instance.ownerType = 'manual'
      // Preserve ownerSessionId as last-known owner for lifecycle targeting.
      instance.lastActivityAt = Date.now()
      this.emitStateChange(instance)
      for (const popup of this.descendantPopupsOf(instance)) {
        if (popup.boundSessionId !== null) this.unbindSession(popup.id)
      }
    }
  }

  /** Unbind all instances bound to the given session (non-destructive — window stays alive and reusable). */
  unbindAllForSession(sessionId: string): void {
    for (const instance of this.instances.values()) {
      if (instance.boundSessionId === sessionId) {
        instance.boundSessionId = null
        instance.ownerType = 'manual'
        // Keep ownerSessionId for post-turn lifecycle commands like `close` and `hide`.
        instance.ownerSessionId = instance.ownerSessionId ?? sessionId
        instance.lastActivityAt = Date.now()
        this.emitStateChange(instance)
        mainLog.info(`[browser-pane] Unbound instance ${instance.id} from session ${sessionId} (owner retained: ${instance.ownerSessionId ?? 'none'})`)
      }
    }
  }

  getBoundForSession(sessionId: string, workspaceId?: string | null): string | null {
    for (const instance of this.instances.values()) {
      // Pop-ups are reached through their opener (resolveCommandTarget).
      if (instance.parentInstanceId) continue
      // Same workspace-tiebreak as reuse: session ids are only unique within
      // a workspace, so when both sides carry a workspace they must match.
      if (
        workspaceId != null &&
        instance.workspaceId !== null &&
        instance.workspaceId !== workspaceId
      ) continue
      if (instance.ownerType === 'session' && instance.ownerSessionId === sessionId) {
        if (instance.window.isDestroyed()) {
          this.cleanupDestroyedInstance(instance, `getBoundForSession(${sessionId})`)
          continue
        }
        return instance.id
      }
    }
    return null
  }

  /**
   * Pick an unbound window the calling session may re-bind (SUV-0042).
   *
   * Two tiers, in order:
   * 1. The session's OWN former window — turn-end unbinding flips
   *    `ownerType` to `'manual'` but retains `ownerSessionId`, which is the
   *    edge that makes "same session, next turn" reclaim its previous window
   *    (same partition, same page state, same instance id).
   * 2. A truly ownerless window (`ownerSessionId === null`, user-opened and
   *    never session-created), gated by the existing workspace rule:
   *    `workspaceId === null` or matching the caller's workspace.
   *
   * A window last owned by a DIFFERENT session is never returned — adopting
   * it would swap windows across sessions mid-conversation, and with
   * per-session partitions (SUV-0041) its storage belongs to the other
   * session anyway.
   */
  private findReusableUnboundInstance(sessionId: string, workspaceId: string | null): BrowserInstance | null {
    const unbound = Array.from(this.instances.values()).filter(
      (i) =>
        i.boundSessionId === null &&
        i.ownerType === 'manual' &&
        i.parentInstanceId === null &&
        !i.window.isDestroyed(),
    )

    // A session reclaims only ITS OWN former window (the retained
    // ownerSessionId edge from turn-end unbinding) — never another session's
    // leftover (SUV-0042). Cross-session adoption is what made instance ids
    // and page state silently point at someone else's window across turns,
    // and with per-session partitions (SUV-0041) a foreign window's storage
    // would be the wrong session's anyway.
    // The own tier ALSO checks workspace when both sides carry one: session
    // ids are only unique within a workspace, so "same ownerSessionId" in a
    // different workspace is a different session that happens to share the
    // id (copied workspaces preserve ids). When either side lacks a
    // workspace the ownership edge stands alone — callers sometimes omit the
    // hint, and a session lives in exactly one workspace.
    const own = unbound.filter(
      (i) =>
        i.ownerSessionId === sessionId &&
        (i.workspaceId === null || workspaceId === null || i.workspaceId === workspaceId),
    )
    if (own.length > 0) {
      return own.find((i) => i.isVisible) ?? own[0]
    }

    // Truly ownerless windows (user-opened, never session-created) remain
    // adoptable under the existing workspace rule.
    const ownerless = unbound.filter(
      (i) => i.ownerSessionId === null && (i.workspaceId === null || i.workspaceId === workspaceId),
    )
    if (ownerless.length === 0) return null
    return ownerless.find((i) => i.isVisible) ?? ownerless[0]
  }

  createForSession(
    sessionId: string,
    options?: { show?: boolean; allowReuseManual?: boolean; workspaceId?: string | null },
  ): string {
    const workspaceId = options?.workspaceId ?? null
    const existing = this.getBoundForSession(sessionId, workspaceId)
    if (existing) {
      const instance = this.instances.get(existing)
      // Already bound — adopt the workspace if the caller provided one and the
      // existing instance was bound before we knew about its workspace.
      if (options?.workspaceId !== undefined) {
        if (instance) instance.workspaceId = options.workspaceId
      }
      // Commands go to the pop-up the session focused, if any.
      const target = instance ? this.resolveCommandTarget(instance).id : existing
      if (options?.show) {
        this.focus(target, { show: 'inactive' })
      }
      return target
    }

    // Reuse an unbound/manual window before creating a new one — local
    // sessions only. Remote agents must always get a fresh window so they
    // can never hijack a window the user opened manually.
    const allowReuseManual = options?.allowReuseManual ?? true
    if (allowReuseManual) {
      const reusable = this.findReusableUnboundInstance(sessionId, workspaceId)
      if (reusable) {
        const reclaimedOwn = reusable.ownerSessionId === sessionId
        this.bindSession(reusable.id, sessionId, { workspaceId })
        const target = this.resolveCommandTarget(reusable).id
        if (options?.show) {
          this.focus(target, { show: 'inactive' })
        }
        mainLog.info(
          reclaimedOwn
            ? `[browser-pane] Session ${sessionId} reclaimed its own former window ${reusable.id} (workspace=${workspaceId ?? 'none'})`
            : `[browser-pane] Session ${sessionId} adopted ownerless window ${reusable.id} (workspace=${workspaceId ?? 'none'})`,
        )
        return target
      }
    }

    return this.createInstance(undefined, {
      show: options?.show ?? false,
      ownerType: 'session',
      ownerSessionId: sessionId,
      workspaceId,
    })
  }

  focusBoundForSession(sessionId: string, options?: { workspaceId?: string | null }): string {
    // An agent's foreground open: on screen, without taking the user's keyboard focus.
    const id = this.createForSession(sessionId, { show: true, workspaceId: options?.workspaceId })
    this.focus(id, { show: 'inactive' })
    return id
  }

  getOrCreateForSession(sessionId: string, options?: { workspaceId?: string | null }): string {
    return this.createForSession(sessionId, { show: false, workspaceId: options?.workspaceId })
  }

  getBoundInstanceId(sessionId: string): string | null {
    for (const [id, instance] of this.instances) {
      if (instance.boundSessionId === sessionId && !instance.parentInstanceId) {
        if (instance.window.isDestroyed()) {
          this.cleanupDestroyedInstance(instance, `getBoundInstanceId(${sessionId})`)
          continue
        }
        return id
      }
    }
    return null
  }

  destroyForSession(sessionId: string): void {
    for (const [id, instance] of this.instances) {
      if (instance.boundSessionId === sessionId) {
        this.destroyInstance(id)
      }
    }
  }

  async clearVisualsForSession(sessionId: string): Promise<void> {
    for (const instance of this.instances.values()) {
      if (instance.boundSessionId === sessionId) {
        instance.agentControl = null
        this.applyAgentControlLock(instance, false)
        this.updateNativeOverlayState(instance)
        this.emitStateChange(instance)
      }
    }
  }

  private getAgentControlLabel(agentControl: Pick<AgentControlState, 'displayName' | 'intent'> | null | undefined): string {
    if (agentControl?.intent) {
      return `${agentControl.displayName ?? 'Agent'} — ${agentControl.intent}`
    }

    return agentControl?.displayName ?? 'Agent is working…'
  }

  private reapplyAgentControlVisual(instance: BrowserInstance): void {
    const active = !!instance.agentControl?.active
    this.applyAgentControlLock(instance, active)
    this.updateNativeOverlayState(instance)
  }

  /** Resolve the app's current accent color as a concrete CSS value (not a var reference). */
  private getResolvedAccentColor(): string {
    const isDark = nativeTheme.shouldUseDarkColors
    const userTheme = loadAppTheme()
    const accent = isDark
      ? (userTheme?.dark?.accent ?? userTheme?.accent ?? DEFAULT_THEME.dark!.accent!)
      : (userTheme?.accent ?? DEFAULT_THEME.accent!)
    return accent
  }

  private async loadNativeOverlayPage(instance: BrowserInstance): Promise<void> {
    const liveFxPlatform: Parameters<typeof getBrowserLiveFxCornerRadii>[0] =
      process.platform === 'darwin' || process.platform === 'win32' || process.platform === 'linux'
        ? process.platform
        : 'other'
    const cornerRadii = getBrowserLiveFxCornerRadii(liveFxPlatform)

    const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <style>
      html, body {
        margin: 0;
        width: 100%;
        height: 100%;
        background: transparent;
        overflow: hidden;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      }
      #overlay {
        position: fixed;
        inset: 0;
        border: 2px solid transparent;
        border-top-left-radius: ${cornerRadii.topLeft};
        border-top-right-radius: ${cornerRadii.topRight};
        border-bottom-left-radius: ${cornerRadii.bottomLeft};
        border-bottom-right-radius: ${cornerRadii.bottomRight};
        box-sizing: border-box;
        pointer-events: none;
      }
      #chip {
        position: fixed;
        top: 8px;
        right: 8px;
        padding: 4px 8px;
        border-radius: 7px;
        background: rgba(2, 6, 23, 0.82);
        color: rgba(236, 254, 255, 0.95);
        font-size: 11px;
        line-height: 1.2;
        backdrop-filter: blur(4px);
        max-width: calc(100vw - 16px);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #shield {
        position: fixed;
        inset: 0;
        pointer-events: none;
        cursor: default;
      }
    </style>
  </head>
  <body>
    <div id="overlay">
      <div id="shield"></div>
      <div id="chip">Agent is working…</div>
    </div>
  </body>
</html>`

    try {
      if (!instance.nativeOverlayView) return
      await instance.nativeOverlayView.webContents.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(html)}`)
      instance.nativeOverlayReady = true
      mainLog.info(`[browser-pane] native overlay ready id=${instance.id} platform=${liveFxPlatform} corners=${cornerRadii.bottomLeft}/${cornerRadii.bottomRight}`)
      this.updateNativeOverlayState(instance)
    } catch (error) {
      instance.nativeOverlayReady = false
      mainLog.warn(`[browser-pane] native overlay load failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private getToolbarEffectiveHeight(instance: BrowserInstance): number {
    if (!instance.toolbarMenuOpen) return TOOLBAR_HEIGHT

    const [, contentHeight] = instance.window.getContentSize()
    return Math.max(TOOLBAR_HEIGHT, contentHeight)
  }

  private layoutToolbarView(instance: BrowserInstance): void {
    const [width] = instance.window.getContentSize()
    const toolbarHeight = this.getToolbarEffectiveHeight(instance)
    const toolbarView = instance.toolbarView
    if (!toolbarView) return

    toolbarView.setBounds({ x: 0, y: 0, width, height: toolbarHeight })
    toolbarView.setAutoResize({ width: true, height: false })
  }

  private updateNativeOverlayState(instance: BrowserInstance): void {
    const control = instance.agentControl
    const agentActive = !!control?.active
    const menuActive = !!instance.toolbarMenuOverlayActive
    const shouldShow = agentActive || menuActive

    // A destroyed window's views may already be torn down — touching their
    // bounds mid-teardown throws, and this runs from finalize/destroy paths.
    if (instance.window.isDestroyed()) return
    // Pop-up instances have no overlay or toolbar views.
    const overlayView = instance.nativeOverlayView
    const toolbarView = instance.toolbarView
    if (!overlayView || !toolbarView) return

    if (!shouldShow || !instance.nativeOverlayReady) {
      overlayView.setBounds({ x: 0, y: 0, width: 0, height: 0 })
      instance.window.setTopBrowserView(toolbarView)
      return
    }

    const [width, height] = instance.window.getContentSize()
    const overlayHeight = Math.max(100, height - TOOLBAR_HEIGHT)
    overlayView.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width, height: overlayHeight })
    overlayView.setAutoResize({ width: true, height: true })
    instance.window.setTopBrowserView(toolbarView)

    if (agentActive) {
      const label = this.getAgentControlLabel(control)
      const accent = this.getResolvedAccentColor()

      void overlayView.webContents.executeJavaScript(`(() => {
        const overlay = document.getElementById('overlay');
        const chip = document.getElementById('chip');
        const shield = document.getElementById('shield');
        if (!overlay || !chip || !shield) return;

        overlay.style.borderColor = ${JSON.stringify(accent)};
        overlay.style.boxShadow = 'inset 0 0 0 1px color-mix(in oklab, ' + ${JSON.stringify(accent)} + ' 45%, transparent), inset 0 0 24px color-mix(in oklab, ' + ${JSON.stringify(accent)} + ' 28%, transparent)';
        chip.textContent = ${JSON.stringify(label)};
        chip.style.display = 'inline-flex';
        shield.style.pointerEvents = 'auto';
        shield.style.cursor = 'not-allowed';
        shield.style.background = 'rgba(2, 6, 23, 0.03)';
      })()`).catch(() => {})
      return
    }

    // Menu mode: transparent full-page tap-catcher, no visuals
    void overlayView.webContents.executeJavaScript(`(() => {
      const overlay = document.getElementById('overlay');
      const chip = document.getElementById('chip');
      const shield = document.getElementById('shield');
      if (!overlay || !chip || !shield) return;

      overlay.style.borderColor = 'transparent';
      overlay.style.boxShadow = 'none';
      chip.style.display = 'none';
      shield.style.pointerEvents = 'auto';
      shield.style.cursor = 'default';
      shield.style.background = 'rgba(0, 0, 0, 0.001)';
    })()`).catch(() => {})
  }

  private getWindowResizable(window: BrowserWindow): boolean {
    return typeof window.isResizable === 'function' ? window.isResizable() : true
  }

  private setWindowResizable(window: BrowserWindow, value: boolean): void {
    if (typeof window.setResizable === 'function') {
      window.setResizable(value)
    }
  }

  private applyAgentControlLock(instance: BrowserInstance, active: boolean): void {
    // Runs on finalize/destroy paths — a destroyed window cannot hold a lock
    // and touching its resizable state throws mid-teardown.
    if (instance.window.isDestroyed()) {
      instance.lockState.active = false
      return
    }

    const wantsLock = active && !!instance.agentControl?.active
    this.setRendersWhileHidden(instance, wantsLock)

    if (wantsLock && !instance.lockState.active) {
      instance.lockState.previousResizable = this.getWindowResizable(instance.window)
      this.setWindowResizable(instance.window, false)
      instance.lockState.active = true
      mainLog.info(`[browser-pane] interaction lock enabled id=${instance.id}`)
      return
    }

    if (!wantsLock && instance.lockState.active) {
      this.setWindowResizable(instance.window, instance.lockState.previousResizable)
      instance.lockState.active = false
      mainLog.info(`[browser-pane] interaction lock released id=${instance.id}`)
    }
  }

  destroyAll(): void {
    for (const id of [...this.instances.keys()]) {
      this.destroyInstance(id)
    }
  }

  // ---------------------------------------------------------------------------
  // Idle TTL reaper (SUV-0044) — PLAN-038's idle-sweep pattern, browser-shaped.
  // Hidden, unbound, session-created windows are destroyed after a
  // per-workspace idle TTL instead of accumulating for the life of the app
  // (each is a full Chromium window + 3 BrowserViews + a CDP client).
  // ---------------------------------------------------------------------------

  private idleReaperTimer: ReturnType<typeof setInterval> | null = null
  private idleReaperTtlResolver: ((workspaceId: string | null) => number) | null = null

  /**
   * Start the minute-tick idle sweep. `resolveTtlMinutes` maps an instance's
   * workspace to its TTL (read live per tick, so a Settings change applies
   * without restart); `0` disables reaping for that workspace.
   */
  startIdleReaper(resolveTtlMinutes: (workspaceId: string | null) => number): void {
    this.idleReaperTtlResolver = resolveTtlMinutes
    if (this.idleReaperTimer) return
    this.idleReaperTimer = setInterval(() => {
      this.sweepIdleBrowserInstances()
    }, 60_000)
    this.idleReaperTimer.unref?.()
    mainLog.info('[browser-pane] idle reaper started (minute tick)')
  }

  stopIdleReaper(): void {
    if (this.idleReaperTimer) {
      clearInterval(this.idleReaperTimer)
      this.idleReaperTimer = null
    }
  }

  /**
   * Reap-eligibility, stated exactly (SUV-0044):
   * eligible ⇔ `sessionCreated` (immutable create-time origin — never the
   * mutable `ownerType`/`ownerSessionId`) AND unbound AND hidden AND
   * quiescent (no in-flight command, no network activity, no active
   * download) AND idle past the workspace TTL. A user-opened window is never
   * eligible, even after sessions adopted and released it.
   *
   * Returns the reason the instance survives, or null when eligible.
   */
  private reapExemptionReason(instance: BrowserInstance, now: number, ttlMinutes: number): string | null {
    if (!instance.sessionCreated) return 'user-created'
    if (ttlMinutes <= 0) return 'ttl-disabled'
    if (instance.boundSessionId !== null) return 'bound'
    if (instance.isVisible) return 'visible'
    if (instance.inFlightOps > 0) return 'command-in-flight'
    const wcId = instance.pageWebContentsId
    if ((this.inFlightRequestIdsByWebContentsId.get(wcId)?.size ?? 0) > 0) return 'network-active'
    if (instance.downloads.some((d) => d.state === 'started')) return 'download-active'
    if (now - instance.lastActivityAt <= ttlMinutes * 60_000) return 'not-idle-yet'
    return null
  }

  /**
   * One sweep pass (tests invoke it directly with an injected `now` instead
   * of faking timers). Returns the ids of destroyed instances. Stale entries
   * whose window is already gone are finalized as a side effect.
   */
  private sweepIdleBrowserInstances(now: number = Date.now()): string[] {
    const resolver = this.idleReaperTtlResolver
    if (!resolver) return []

    const reaped: string[] = []
    for (const instance of [...this.instances.values()]) {
      if (instance.window.isDestroyed()) {
        this.cleanupDestroyedInstance(instance, 'idle sweep')
        continue
      }

      let ttlMinutes: number
      try {
        ttlMinutes = resolver(instance.workspaceId)
      } catch (error) {
        mainLog.warn(`[browser-pane] idle-reap TTL resolution failed instance=${instance.id} workspace=${instance.workspaceId ?? 'none'}: ${error instanceof Error ? error.message : String(error)} — skipping`)
        continue
      }
      // The RPC validates writes, but workspace config.json is user/agent
      // editable and loaded through a type assertion — a malformed value
      // (e.g. a string) would make the idle comparison NaN-false and reap
      // EVERYTHING immediately. Destructive decisions get a runtime check:
      // invalid TTL → skip, never reap.
      if (typeof ttlMinutes !== 'number' || !Number.isInteger(ttlMinutes) || ttlMinutes < 0) {
        mainLog.warn(`[browser-pane] idle-reap invalid TTL (${String(ttlMinutes)}) for workspace=${instance.workspaceId ?? 'none'} — skipping instance=${instance.id}`)
        continue
      }

      const exemption = this.reapExemptionReason(instance, now, ttlMinutes)
      if (exemption) continue

      const idleMinutes = Math.round((now - instance.lastActivityAt) / 60_000)
      mainLog.info(
        `[browser-pane] idle-reap destroying instance=${instance.id} reason=idle-ttl idle=${idleMinutes}m ttl=${ttlMinutes}m lastOwner=${instance.ownerSessionId ?? 'none'} workspace=${instance.workspaceId ?? 'none'} partition=${instance.partition}`,
      )
      this.destroyInstance(instance.id)
      reaped.push(instance.id)
    }
    return reaped
  }

  /** Run one teardown step; a failing step is logged and never blocks the rest. */
  private runCleanupStep(id: string, label: string, action: () => void): void {
    try {
      action()
    } catch (error) {
      mainLog.warn(`[browser-pane] destroy cleanup failed id=${id} step=${label} error=${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private finalizeDestroyedInstance(instance: BrowserInstance, source: 'destroy' | 'closed'): void {
    if (!this.instances.has(instance.id)) {
      return
    }

    // Every step is guarded. The window and its popups may already be destroyed
    // here; an exception used to escape before `instances.delete`, leaving a dead
    // instance registered so every later browser_tool call failed with
    // "Object has been destroyed" until the app restarted (OSS #1059).
    this.destroyingIds.delete(instance.id)
    this.runCleanupStep(instance.id, 'closePopupsForParent', () => this.closePopupsForParent(instance.id, 'parent_destroy'))
    this.runCleanupStep(instance.id, 'applyAgentControlLock', () => this.applyAgentControlLock(instance, false))
    this.runCleanupStep(instance.id, 'updateNativeOverlayState', () => this.updateNativeOverlayState(instance))
    this.runCleanupStep(instance.id, 'cdp.detach', () => instance.cdp.detach())
    if (instance.parentInstanceId) {
      this.runCleanupStep(instance.id, 'releasePopupTarget', () => this.releasePopupTarget(instance))
    }
    this.instances.delete(instance.id)
    this.removedCallback?.(instance.id)
    mainLog.info(`[browser-pane] Destroyed instance: ${instance.id} (${source})`)
  }

  private layoutPageView(instance: BrowserInstance): void {
    const pageView = instance.pageView
    if (!pageView) return
    const [width, height] = instance.window.getContentSize()
    pageView.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width, height: Math.max(100, height - TOOLBAR_HEIGHT) })
    pageView.setAutoResize({ width: true, height: true })
    this.updateNativeOverlayState(instance)
  }

  private layoutAllViews(instance: BrowserInstance): void {
    this.layoutToolbarView(instance)
    this.layoutPageView(instance)
    if (!instance.window.isDestroyed() && instance.toolbarView) {
      instance.window.setTopBrowserView(instance.toolbarView)
    }
  }

  private forceCloseToolbarMenu(instance: BrowserInstance, reason: string): void {
    if (!instance.toolbarMenuOpen && instance.toolbarMenuHeight === 0 && !instance.toolbarMenuOverlayActive) {
      return
    }

    instance.toolbarMenuOpen = false
    instance.toolbarMenuHeight = 0
    instance.toolbarMenuOverlayActive = false
    this.layoutAllViews(instance)

    if (!instance.window.isDestroyed() && instance.toolbarView && !instance.toolbarView.webContents.isDestroyed()) {
      instance.toolbarView.webContents.send(TOOLBAR_CHANNELS.FORCE_CLOSE_MENU, { reason })
    }
  }

  private isBrowserEmptyStateUrl(url: string): boolean {
    if (!url) return false
    return url.includes(`/${BROWSER_EMPTY_STATE_PAGE}`) || url.includes(`\\${BROWSER_EMPTY_STATE_PAGE}`)
  }

  private normalizePageState(url: string, title: string): { url: string; title: string } {
    if (this.isBrowserEmptyStateUrl(url)) {
      return { url: 'about:blank', title: 'New Tab' }
    }
    return { url, title }
  }

  private async loadEmptyStatePage(instance: BrowserInstance): Promise<void> {
    if (VITE_DEV_SERVER_URL) {
      await instance.pageWebContents.loadURL(`${VITE_DEV_SERVER_URL}/${BROWSER_EMPTY_STATE_PAGE}`)
      return
    }

    await instance.pageWebContents.loadFile(join(__dirname, `renderer/${BROWSER_EMPTY_STATE_PAGE}`))
  }

  private async handleDeepLinkUrl(url: string): Promise<void> {
    if (!url.startsWith(CRAFT_DEEPLINK_SCHEME_PREFIX)) return

    try {
      if (!this.windowManager) {
        mainLog.warn('[browser-pane] window manager unavailable for deep-link handling, falling back to shell.openExternal')
        await shell.openExternal(url)
        return
      }

      const { handleDeepLink } = await import('./deep-link')
      const sink = this.windowManager.getRpcEventSink() ?? undefined
      const resolver = (wcId: number) => this.windowManager?.getClientIdForWindow(wcId)
      const result = await handleDeepLink(url, this.windowManager, sink, resolver)
      if (!result.success) {
        mainLog.warn(`[browser-pane] deep-link handling failed: ${result.error ?? 'unknown error'} url=${url}`)
      }
    } catch (error) {
      mainLog.warn(`[browser-pane] deep-link handling threw, falling back to shell.openExternal: ${error instanceof Error ? error.message : String(error)}`)
      await shell.openExternal(url)
    }
  }

  private async maybeHandleEmptyStateLaunch(instance: BrowserInstance, url: string): Promise<boolean> {
    if (!this.isBrowserEmptyStateUrl(url) || !url.includes('#launch=')) {
      return false
    }

    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return false
    }

    const hash = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash
    const launchPayload = hash.startsWith('launch=') ? hash.slice('launch='.length) : hash
    if (!launchPayload) return false

    const params = new URLSearchParams(launchPayload)
    const route = params.get('route')
    const token = params.get('ts') ?? route ?? null

    if (!route) {
      mainLog.warn(`[browser-pane] empty-state launch missing route id=${instance.id}`)
      return false
    }

    const handled = await this.triggerEmptyStateRouteLaunch(instance, route, token, 'hash')

    try {
      await instance.pageWebContents.executeJavaScript(
        "if (window.location.hash.includes('launch=')) history.replaceState(null, '', window.location.pathname + window.location.search);",
      )
    } catch {
      // Best effort cleanup only
    }

    return handled
  }

  private async loadToolbarPage(instance: BrowserInstance): Promise<void> {
    const query = `instanceId=${encodeURIComponent(instance.id)}`
    let lastError: unknown = null
    const toolbarView = instance.toolbarView
    if (!toolbarView) return

    for (let attempt = 0; attempt <= TOOLBAR_LOAD_MAX_RETRIES; attempt++) {
      try {
        if (VITE_DEV_SERVER_URL) {
          await toolbarView.webContents.loadURL(`${VITE_DEV_SERVER_URL}/browser-toolbar.html?${query}`)
        } else {
          await toolbarView.webContents.loadFile(
            join(__dirname, 'renderer/browser-toolbar.html'),
            { query: { instanceId: instance.id } },
          )
        }

        if (attempt > 0) {
          mainLog.info(`[browser-pane] toolbar load recovered id=${instance.id} attempt=${attempt + 1}`)
        }
        return
      } catch (error) {
        lastError = error
        const retrying = attempt < TOOLBAR_LOAD_MAX_RETRIES
        mainLog.warn(
          `[browser-pane] toolbar load failed id=${instance.id} attempt=${attempt + 1}/${TOOLBAR_LOAD_MAX_RETRIES + 1}: ${error instanceof Error ? error.message : String(error)}${retrying ? ' (retrying)' : ''}`,
        )

        if (retrying) {
          await this.sleep(TOOLBAR_LOAD_RETRY_DELAY_MS)
        }
      }
    }

    const errorText = lastError instanceof Error ? lastError.message : String(lastError ?? 'unknown error')
    await this.loadToolbarFallback(instance, errorText)
  }

  private async loadToolbarFallback(instance: BrowserInstance, reason: string): Promise<void> {
    const safeReason = reason.replace(/[<>&]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[ch] || ch))
    const html = `<!doctype html>
<html>
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Browser Toolbar Error</title>
    <style>
      html, body { margin: 0; padding: 0; height: 100%; font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #fafafb; color: #1f2937; }
      @media (prefers-color-scheme: dark) { html, body { background: #2b292e; color: #e5e7eb; } }
      .wrap { height: 100%; display: flex; align-items: center; justify-content: center; }
      .card { max-width: 640px; margin: 0 20px; padding: 14px 16px; border-radius: 10px; background: rgba(127,127,127,0.12); font-size: 12px; line-height: 1.45; }
      .title { font-weight: 600; margin-bottom: 6px; }
      .muted { opacity: 0.8; }
    </style>
  </head>
  <body>
    <div class="wrap">
      <div class="card">
        <div class="title">Browser toolbar failed to load</div>
        <div class="muted">The page area still works, but toolbar UI is unavailable. Try reopening the browser window.</div>
        <div class="muted" style="margin-top: 8px; word-break: break-word;">Reason: ${safeReason}</div>
      </div>
    </div>
  </body>
</html>`

    try {
      if (!instance.toolbarView) return
      await instance.toolbarView.webContents.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(html)}`)
      mainLog.warn(`[browser-pane] Loaded toolbar fallback id=${instance.id}`)
    } catch (error) {
      mainLog.error(`[browser-pane] Failed to load toolbar fallback id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms))
  }

  private pushToolbarState(instance: BrowserInstance): void {
    if (instance.window.isDestroyed() || !instance.toolbarView || instance.toolbarView.webContents.isDestroyed()) return
    const state = {
      url: instance.currentUrl,
      title: instance.title,
      isLoading: instance.isLoading,
      canGoBack: instance.canGoBack,
      canGoForward: instance.canGoForward,
      themeColor: instance.themeColor,
    }
    instance.toolbarView.webContents.send(TOOLBAR_CHANNELS.STATE_UPDATE, state)
  }

  /** Register IPC handlers for toolbar actions. Call once at app startup. */
  registerToolbarIpc(): void {
    const findInstance = (instanceId: string): BrowserInstance | undefined => {
      return this.instances.get(instanceId)
    }

    ipcMain.handle(TOOLBAR_CHANNELS.NAVIGATE, async (_event, instanceId: string, url: string) => {
      const inst = findInstance(instanceId)
      if (inst) await this.navigate(inst.id, url)
    })

    ipcMain.handle(TOOLBAR_CHANNELS.GO_BACK, async (_event, instanceId: string) => {
      const inst = findInstance(instanceId)
      if (inst) await this.goBack(inst.id)
    })

    ipcMain.handle(TOOLBAR_CHANNELS.GO_FORWARD, async (_event, instanceId: string) => {
      const inst = findInstance(instanceId)
      if (inst) await this.goForward(inst.id)
    })

    ipcMain.handle(TOOLBAR_CHANNELS.RELOAD, async (_event, instanceId: string) => {
      const inst = findInstance(instanceId)
      if (inst) this.reload(inst.id)
    })

    ipcMain.handle(TOOLBAR_CHANNELS.STOP, async (_event, instanceId: string) => {
      const inst = findInstance(instanceId)
      if (inst) this.stop(inst.id)
    })

    ipcMain.handle(TOOLBAR_CHANNELS.MENU_GEOMETRY, async (_event, instanceId: string, open: boolean, height?: number) => {
      const inst = findInstance(instanceId)
      if (!inst) return

      const normalizedOpen = !!open
      const normalizedHeight = Math.max(0, Math.ceil(Number(height ?? 0)))

      if (!normalizedOpen) {
        this.forceCloseToolbarMenu(inst, 'renderer-close')
        return
      }

      const changed = !inst.toolbarMenuOpen
        || inst.toolbarMenuHeight !== normalizedHeight
        || !inst.toolbarMenuOverlayActive

      if (!changed) return

      inst.toolbarMenuOpen = true
      inst.toolbarMenuHeight = normalizedHeight
      inst.toolbarMenuOverlayActive = true
      this.layoutAllViews(inst)
    })

    ipcMain.handle(TOOLBAR_CHANNELS.HIDE, async (_event, instanceId: string) => {
      const inst = findInstance(instanceId)
      mainLog.info(`[browser-pane] toolbar ipc hide requested instanceId=${instanceId} resolved=${inst?.id ?? 'none'}`)
      if (inst) this.hide(inst.id)
    })

    ipcMain.handle(TOOLBAR_CHANNELS.DESTROY, async (_event, instanceId: string) => {
      const inst = findInstance(instanceId)
      mainLog.info(`[browser-pane] toolbar ipc destroy requested instanceId=${instanceId} resolved=${inst?.id ?? 'none'}`)
      if (inst) this.destroyInstance(inst.id)
    })

    mainLog.info('[browser-pane] Toolbar IPC handlers registered')
  }

  // ---------------------------------------------------------------------------
  // Capability IPC — dispatcher for the `client:browser:invoke` WS capability.
  //
  // Sits between the preload bridge (which receives the WS request from the
  // remote server) and the real BrowserPaneManager. It rewrites session IDs to
  // an owner-key namespace, refuses any instance ID not owned by the calling
  // (workspaceId, sessionId), and blocks unsafe methods like `uploadFile` or
  // (optionally) `evaluate`.
  // ---------------------------------------------------------------------------

  /** Register the `__browser:invoke` IPC handler. Call once at app startup. */
  registerCapabilityIpc(): void {
    ipcMain.handle('__browser:invoke', async (_event, req: BrowserCapabilityRequest) => {
      return await this.dispatchCapability(req)
    })
    mainLog.info('[browser-pane] Capability IPC handler registered')
  }

  /** Owner-key namespacing: remote sessions can't collide with local sessions. */
  private toOwnerKey(workspaceId: string, sessionId: string): string {
    return `remote:${workspaceId}:${sessionId}`
  }

  private isRemoteOwnerKey(value: string | null | undefined): value is string {
    return typeof value === 'string' && value.startsWith('remote:')
  }

  private parseOwnerKey(value: string): { workspaceId: string; sessionId: string } | null {
    if (!this.isRemoteOwnerKey(value)) return null
    const rest = value.slice('remote:'.length)
    const colon = rest.indexOf(':')
    if (colon === -1) return null
    return { workspaceId: rest.slice(0, colon), sessionId: rest.slice(colon + 1) }
  }

  /** Replace `remote:${ws}:${sid}` owner-keys with raw `sid` on outbound payloads. */
  private stripOwnerKeysInPlace<T extends Partial<BrowserInstanceInfo>>(info: T): T {
    if (this.isRemoteOwnerKey(info.boundSessionId)) {
      info.boundSessionId = this.parseOwnerKey(info.boundSessionId)!.sessionId
    }
    if (this.isRemoteOwnerKey(info.ownerSessionId)) {
      info.ownerSessionId = this.parseOwnerKey(info.ownerSessionId)!.sessionId
    }
    return info
  }

  /**
   * Throws `BROWSER_INSTANCE_NOT_OWNED` unless the instance belongs to `ownerKey`.
   * Called by every dispatcher branch that accepts an instanceId — including read-only ones.
   */
  private requireOwnedInstance(instanceId: string, ownerKey: string): void {
    const instance = this.instances.get(instanceId)
    if (!instance) {
      throw new CodedError('BROWSER_INSTANCE_NOT_OWNED', `Browser instance "${instanceId}" not found.`)
    }
    const owned = instance.boundSessionId === ownerKey || instance.ownerSessionId === ownerKey
    if (!owned) {
      throw new CodedError('BROWSER_INSTANCE_NOT_OWNED',
        `Browser instance "${instanceId}" is not owned by this session.`)
    }
    // Owned but the window is gone: report the closure, not a misleading
    // ownership failure, and drop the stale entry (SUV-0043).
    if (instance.window.isDestroyed()) {
      this.cleanupDestroyedInstance(instance, `capability access ${instanceId}`)
      throw new CodedError('HANDLER_ERROR', `Browser window was closed (instance: ${instanceId})`)
    }
  }

  /** Session-scoped listInstances — never returns workspace-wide windows to a remote agent. */
  private listInstancesForOwner(ownerKey: string): BrowserInstanceInfo[] {
    const infos: BrowserInstanceInfo[] = []
    for (const instance of this.instances.values()) {
      if (instance.window.isDestroyed()) {
        this.cleanupDestroyedInstance(instance, 'listInstancesForOwner')
        continue
      }
      const owned = instance.boundSessionId === ownerKey || instance.ownerSessionId === ownerKey
      if (!owned) continue
      infos.push(this.stripOwnerKeysInPlace(this.toInfo(instance)))
    }
    return infos
  }

  /**
   * Extract a plain {@link BrowserInstanceSnapshot} from a live `BrowserInstance`.
   *
   * `this.getInstance(id)` returns the full instance, which has non-cloneable
   * Electron native references (`window: BrowserWindow`, `pageView: BrowserView`,
   * `toolbarView`, ...). When we ship the result back over the `__browser:invoke`
   * IPC channel, Electron's structured-clone serializer throws
   * "An object could not be cloned" — see the user-reported bug on the remote
   * bridge path. Always pass the live instance through this helper before
   * returning over IPC.
   */
  private toSnapshot(instance: BrowserInstance): BrowserInstanceSnapshot {
    return {
      ownerType: instance.ownerType,
      ownerSessionId: instance.ownerSessionId,
      isVisible: instance.isVisible,
      title: instance.title,
      currentUrl: instance.currentUrl,
    }
  }

  private toScreenshotWire(result: BrowserScreenshotResult): ScreenshotResultWire {
    const buf = result.imageBuffer
    return {
      imageFormat: result.imageFormat,
      imageBytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      metadata: result.metadata,
    }
  }

  /** Main dispatcher. Strongly-typed `switch` over `IBrowserPaneManager` methods. */
  private async dispatchCapability(req: BrowserCapabilityRequest): Promise<unknown> {
    if (!req || req.v !== 1) {
      throw new CodedError('HANDLER_ERROR',
        `Unsupported browser capability request shape (v=${(req as { v?: unknown })?.v}).`)
    }
    const ownerKey = this.toOwnerKey(req.workspaceId, req.sessionId)
    const args = req.args ?? []

    switch (req.method) {
      // -- Session-scoped (no instanceId arg, takes a sessionId) ----------------
      case 'createForSession': {
        const [, options] = args as [string, { show?: boolean } | undefined]
        return this.createForSession(ownerKey, {
          show: options?.show ?? false,
          allowReuseManual: false,
          workspaceId: req.workspaceId,
        })
      }
      // Remote agents must NEVER reuse an existing manual / unbound window —
      // even one that was previously bound to a local session. The
      // workspaceId-aware reuse filter is best-effort (it can still match
      // legacy windows stamped with workspaceId=null), so we belt-and-brace
      // by disabling manual reuse on every remote lifecycle path. Each remote
      // session-id namespace gets a fresh window unless it already owns one.
      case 'getOrCreateForSession':
        return this.createForSession(ownerKey, {
          show: false,
          allowReuseManual: false,
          workspaceId: req.workspaceId,
        })
      case 'focusBoundForSession': {
        const id = this.createForSession(ownerKey, {
          show: true,
          allowReuseManual: false,
          workspaceId: req.workspaceId,
        })
        this.focus(id, { show: 'inactive' })
        return id
      }
      case 'destroyForSession':
        this.destroyForSession(ownerKey)
        return undefined
      case 'clearVisualsForSession':
        await this.clearVisualsForSession(ownerKey)
        return undefined
      case 'unbindAllForSession':
        this.unbindAllForSession(ownerKey)
        return undefined
      case 'setAgentControl': {
        const [, meta] = args as [string, { displayName?: string; intent?: string }]
        this.setAgentControl(ownerKey, meta, { workspaceId: req.workspaceId })
        return undefined
      }
      case 'clearAgentControl':
        this.clearAgentControl(ownerKey)
        return undefined

      // -- Mixed (instanceId + optional sessionId) ----------------------------
      case 'clearAgentControlForInstance': {
        const [instanceId, sessionId] = args as [string, string | undefined]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.clearAgentControlForInstance(
          instanceId,
          sessionId !== undefined ? ownerKey : undefined,
        )
      }

      // -- Instance-id only ----------------------------------------------------
      case 'getInstance': {
        const [instanceId] = args as [string]
        this.requireOwnedInstance(instanceId, ownerKey)
        // Alive-checked lookup (SUV-0043): a raw getInstance here could hand
        // back an instance whose window died between the ownership check and
        // the read. `getInstance` returns the live BrowserInstance (which
        // embeds non-cloneable Electron native objects), so project to a
        // plain snapshot before crossing the IPC boundary.
        const live = this.requireAliveInstance(instanceId)
        return this.stripOwnerKeysInPlace(this.toSnapshot(live))
      }
      case 'listInstances':
        return this.listInstancesForOwner(ownerKey)
      case 'bindSession': {
        const [instanceId] = args as [string, string]
        this.requireOwnedInstance(instanceId, ownerKey)
        this.bindSession(instanceId, ownerKey, { workspaceId: req.workspaceId })
        return undefined
      }
      case 'focus': {
        // Always an agent's request, so never keyboard focus. A caller that predates the
        // option sends none and gets the window shown without focus.
        const [instanceId, options] = args as [string, { show?: BrowserFocusShow } | undefined]
        this.requireOwnedInstance(instanceId, ownerKey)
        this.focus(instanceId, { show: options?.show === 'none' ? 'none' : 'inactive' })
        return undefined
      }
      case 'hide': {
        const [instanceId] = args as [string]
        this.requireOwnedInstance(instanceId, ownerKey)
        this.hide(instanceId)
        return undefined
      }
      case 'destroyInstance': {
        const [instanceId] = args as [string]
        this.requireOwnedInstance(instanceId, ownerKey)
        this.destroyInstance(instanceId)
        return undefined
      }

      // -- Navigation ----------------------------------------------------------
      case 'navigate': {
        const [instanceId, url] = args as [string, string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.navigate(instanceId, url)
      }
      case 'goBack': {
        const [instanceId] = args as [string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.goBack(instanceId)
      }
      case 'goForward': {
        const [instanceId] = args as [string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.goForward(instanceId)
      }

      // -- Interaction ---------------------------------------------------------
      case 'getAccessibilitySnapshot': {
        const [instanceId] = args as [string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.getAccessibilitySnapshot(instanceId)
      }
      case 'clickElement': {
        const [instanceId, ref, options] = args as [
          string, string,
          { waitFor?: 'none' | 'navigation' | 'network-idle'; timeoutMs?: number } | undefined,
        ]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.clickElement(instanceId, ref, options)
      }
      case 'clickAtCoordinates': {
        const [instanceId, x, y] = args as [string, number, number]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.clickAtCoordinates(instanceId, x, y)
      }
      case 'drag': {
        const [instanceId, x1, y1, x2, y2] = args as [string, number, number, number, number]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.drag(instanceId, x1, y1, x2, y2)
      }
      case 'fillElement': {
        const [instanceId, ref, value] = args as [string, string, string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.fillElement(instanceId, ref, value)
      }
      case 'typeText': {
        const [instanceId, text] = args as [string, string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.typeText(instanceId, text)
      }
      case 'selectOption': {
        const [instanceId, ref, value] = args as [string, string, string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.selectOption(instanceId, ref, value)
      }
      case 'sendKey': {
        const [instanceId, keyArgs] = args as [string, BrowserKeyArgs]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.sendKey(instanceId, keyArgs)
      }
      case 'scroll': {
        const [instanceId, direction, amount] = args as [
          string, 'up' | 'down' | 'left' | 'right', number | undefined,
        ]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.scroll(instanceId, direction, amount)
      }
      case 'waitFor': {
        const [instanceId, waitArgs] = args as [string, BrowserWaitArgs]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.waitFor(instanceId, waitArgs)
      }
      case 'evaluate': {
        const [instanceId, expression] = args as [string, string]
        this.requireOwnedInstance(instanceId, ownerKey)
        if (!getAllowRemoteEvaluate()) {
          throw new CodedError('BROWSER_REMOTE_EVALUATE_BLOCKED',
            'JavaScript evaluation from remote agents is disabled in this client.')
        }
        return this.evaluate(instanceId, expression)
      }

      // -- Clipboard -----------------------------------------------------------
      case 'setClipboard': {
        const [instanceId, text] = args as [string, string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.setClipboard(instanceId, text)
      }
      case 'getClipboard': {
        const [instanceId] = args as [string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.getClipboard(instanceId)
      }

      // -- Capture / introspection --------------------------------------------
      case 'screenshot': {
        const [instanceId, options] = args as [string, BrowserScreenshotOptions | undefined]
        this.requireOwnedInstance(instanceId, ownerKey)
        const result = await this.screenshot(instanceId, options)
        return this.toScreenshotWire(result)
      }
      case 'screenshotRegion': {
        const [instanceId, target] = args as [string, BrowserScreenshotRegionTarget]
        this.requireOwnedInstance(instanceId, ownerKey)
        const result = await this.screenshotRegion(instanceId, target)
        return this.toScreenshotWire(result)
      }
      case 'getConsoleLogs': {
        const [instanceId, options] = args as [string, BrowserConsoleOptions | undefined]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.getConsoleLogs(instanceId, options)
      }
      case 'getNetworkLogs': {
        const [instanceId, options] = args as [string, BrowserNetworkOptions | undefined]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.getNetworkLogs(instanceId, options)
      }
      case 'windowResize': {
        const [instanceId, width, height] = args as [string, number, number]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.windowResize(instanceId, width, height)
      }
      case 'getDownloads': {
        const [instanceId, options] = args as [string, BrowserDownloadOptions | undefined]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.getDownloads(instanceId, options)
      }
      case 'uploadFile':
        throw new CodedError('BROWSER_REMOTE_UPLOAD_NOT_SUPPORTED',
          'File upload from a remote agent is not supported yet. Ask the user to attach the file to the session.')
      case 'detectSecurityChallenge': {
        const [instanceId] = args as [string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.detectSecurityChallenge(instanceId)
      }

      default: {
        const method = (req as { method?: unknown }).method
        throw new CodedError('HANDLER_ERROR', `Unknown browser capability method: ${String(method)}`)
      }
    }
  }

  private markToolbarReady(instance: BrowserInstance, reason: string): void {
    if (instance.toolbarReady || instance.window.isDestroyed()) return

    instance.toolbarReady = true
    mainLog.info(`[browser-pane] toolbar ready id=${instance.id} reason=${reason}`)

    const shouldShowNow = instance.showOnCreate || instance.pendingShowOnReady
    if (!shouldShowNow) return

    const tokenAtReady = instance.pendingShowToken
    // A deferred focus() says how to show; otherwise a window an agent's session created shows
    // without keyboard focus, and one the user created takes it.
    const inactive = instance.pendingShowOnReady ? instance.pendingShowInactive : instance.ownerType === 'session'
    instance.pendingShowOnReady = false
    instance.pendingShowInactive = false

    if (instance.window.isDestroyed()) return
    if (instance.pendingShowToken !== tokenAtReady) return

    this.showWindow(instance, inactive ? 'inactive' : 'focused')
    this.emitStateChange(instance)
  }

  // ---------------------------------------------------------------------------
  // Agent Control — persistent overlay while agent is using the browser
  // ---------------------------------------------------------------------------

  /**
   * Activate or update the agent control overlay on the browser instance
   * bound to the given session. Called from sessions.ts on browser_* tool_start events.
   */
  setAgentControl(
    sessionId: string,
    meta: { displayName?: string; intent?: string },
    options?: { workspaceId?: string | null },
  ): void {
    for (const instance of this.instances.values()) {
      if (instance.boundSessionId === sessionId) {
        instance.agentControl = {
          active: true,
          sessionId,
          displayName: meta.displayName,
          intent: meta.intent,
        }

        // Backfill workspaceId for instances that were created before the
        // workspace was known (legacy callers / pre-workspaceId code paths).
        if (options?.workspaceId !== undefined && instance.workspaceId === null) {
          instance.workspaceId = options.workspaceId
        }

        const label = this.getAgentControlLabel(instance.agentControl)

        this.reapplyAgentControlVisual(instance)
        this.emitStateChange(instance)

        mainLog.info(`[browser-pane] agent control activated session=${sessionId} label=${label}`)
        return
      }
    }
  }

  /**
   * Clear the agent control overlay for the given session.
   * Called on explicit browser_tool release and session/window teardown.
   */
  clearAgentControl(sessionId: string): void {
    for (const instance of this.instances.values()) {
      if (instance.boundSessionId === sessionId && instance.agentControl?.active) {
        instance.agentControl = null
        this.applyAgentControlLock(instance, false)
        this.updateNativeOverlayState(instance)
        this.emitStateChange(instance)
        mainLog.info(`[browser-pane] agent control released session=${sessionId}`)
      }
    }
  }

  clearAgentControlForInstance(instanceId: string, sessionId?: string): { released: boolean; reason?: string } {
    const instance = this.instances.get(instanceId)
    if (!instance) {
      return { released: false, reason: `Browser window "${instanceId}" not found.` }
    }

    if (sessionId) {
      if (instance.boundSessionId && instance.boundSessionId !== sessionId) {
        return { released: false, reason: `Browser window "${instanceId}" is locked to session ${instance.boundSessionId}.` }
      }

      if (!instance.boundSessionId && instance.ownerSessionId && instance.ownerSessionId !== sessionId) {
        return { released: false, reason: `Browser window "${instanceId}" is currently owned by session ${instance.ownerSessionId}.` }
      }
    }

    if (!instance.agentControl?.active) {
      return { released: false, reason: 'No active agent overlay on the target window.' }
    }

    instance.agentControl = null
    this.applyAgentControlLock(instance, false)
    this.updateNativeOverlayState(instance)
    this.emitStateChange(instance)
    mainLog.info(`[browser-pane] agent control released instance=${instanceId}${sessionId ? ` session=${sessionId}` : ''}`)

    return { released: true }
  }

  /**
   * Extract a theme color from the page using Safari 26-style heuristics.
   * Priority: media-aware theme-color meta → elementsFromPoint (fixed/sticky headers) → body/html bg.
   * All colors pass through (including white/black) — contrast is handled by the renderer.
   * Guards against stale extraction (URL change during async executeJavaScript).
   */
  private async extractThemeColor(instance: BrowserInstance): Promise<void> {
    if (!instance.toolbarView) return // pop-up: no toolbar to tint, so never script its page for it
    if (instance.themeColor) return // already set by did-change-theme-color or observer
    const urlAtStart = instance.currentUrl
    try {
      const color = await instance.pageWebContents.executeJavaScript(`(${THEME_COLOR_EXTRACTOR_FN})()`)
      // Guard: if user navigated away during extraction, discard stale result
      if (instance.currentUrl !== urlAtStart) return
      if (typeof color === 'string' && color.length > 0) {
        this.applyThemeColor(instance, color)
      }
    } catch {
      // page destroyed or JS error — ignore
    }
  }

  private applyThemeColor(instance: BrowserInstance, color: string | null): void {
    if (instance.themeColor === color) return
    instance.themeColor = color
    if (!instance.window.isDestroyed() && instance.toolbarView && !instance.toolbarView.webContents.isDestroyed()) {
      instance.toolbarView.webContents.send(TOOLBAR_CHANNELS.THEME_COLOR, color)
    }
    this.emitStateChange(instance)
  }

  private installThemeObserver(instance: BrowserInstance, allowRetry = true): void {
    if (!instance.toolbarView) return
    const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const urlAtInstall = instance.currentUrl
    instance.themeObserverToken = token

    void instance.pageWebContents.executeJavaScript(`
      (() => {
        const token = ${JSON.stringify(token)};
        const prefix = ${JSON.stringify(THEME_COLOR_SIGNAL_PREFIX)} + token + ':';
        const nullSentinel = ${JSON.stringify(THEME_COLOR_NULL_SENTINEL)};
        const extractThemeColor = ${THEME_COLOR_EXTRACTOR_FN};

        const w = window;
        const previousCleanup = w.__CRAFT_THEME_OBSERVER_CLEANUP__;
        if (typeof previousCleanup === 'function') {
          try { previousCleanup(); } catch {}
        }

        let lastColor = '__unset__';
        let rafId = 0;
        let timerId = 0;
        let lastRunAt = 0;
        const minIntervalMs = ${THEME_OBSERVER_MIN_INTERVAL_MS};

        const clearScheduled = () => {
          if (timerId) {
            clearTimeout(timerId);
            timerId = 0;
          }
          if (rafId) {
            cancelAnimationFrame(rafId);
            rafId = 0;
          }
        };

        const emit = (color) => {
          const normalized = typeof color === 'string' && color.length > 0 ? color : null;
          if (normalized === lastColor) return;
          lastColor = normalized;
          console.info(prefix + (normalized ?? nullSentinel));
        };

        const run = () => {
          rafId = 0;
          lastRunAt = Date.now();
          try {
            emit(extractThemeColor());
          } catch {}
        };

        const schedule = () => {
          if (rafId || timerId) return;
          const waitMs = Math.max(0, minIntervalMs - (Date.now() - lastRunAt));
          if (waitMs > 0) {
            timerId = setTimeout(() => {
              timerId = 0;
              rafId = requestAnimationFrame(run);
            }, waitMs);
            return;
          }
          rafId = requestAnimationFrame(run);
        };

        const onScroll = () => schedule();
        const onResize = () => schedule();
        const onMutation = () => schedule();

        const headObserver = new MutationObserver(onMutation);
        if (document.head) {
          headObserver.observe(document.head, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ['name', 'content', 'media'],
          });
        }

        const rootObserver = new MutationObserver(onMutation);
        if (document.documentElement) {
          rootObserver.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['class', 'style'],
          });
        }
        if (document.body) {
          rootObserver.observe(document.body, {
            attributes: true,
            attributeFilter: ['class', 'style'],
          });
        }

        w.addEventListener('scroll', onScroll, { passive: true });
        w.addEventListener('resize', onResize, { passive: true });

        const mql = w.matchMedia('(prefers-color-scheme: dark)');
        const onSchemeChange = () => schedule();
        if (typeof mql.addEventListener === 'function') mql.addEventListener('change', onSchemeChange);
        else if (typeof mql.addListener === 'function') mql.addListener(onSchemeChange);

        w.__CRAFT_THEME_OBSERVER_CLEANUP__ = () => {
          headObserver.disconnect();
          rootObserver.disconnect();
          w.removeEventListener('scroll', onScroll);
          w.removeEventListener('resize', onResize);
          if (typeof mql.removeEventListener === 'function') mql.removeEventListener('change', onSchemeChange);
          else if (typeof mql.removeListener === 'function') mql.removeListener(onSchemeChange);
          clearScheduled();
        };

        // Fast first color for initial toolbar paint and after SPA route changes
        schedule();
      })()
    `).catch(() => {
      if (!allowRetry) return
      setTimeout(() => {
        if (!this.instances.has(instance.id)) return
        if (instance.currentUrl !== urlAtInstall) return
        if (instance.themeObserverToken !== token) return
        this.installThemeObserver(instance, false)
      }, 120)
    })
  }

  private scheduleEarlyThemeExtraction(instance: BrowserInstance, urlAtSchedule: string): void {
    setTimeout(() => {
      if (!this.instances.has(instance.id)) return
      if (instance.currentUrl !== urlAtSchedule) return
      void this.extractThemeColor(instance)
    }, EARLY_THEME_EXTRACTION_DELAY_MS)
  }

  private registerPopupWindow(parentInstance: BrowserInstance, popupWindow: BrowserWindow, sourceUrl?: string): void {
    excludeFromWindowsMenu(popupWindow)
    const popupWcId = popupWindow.webContents.id
    this.popupWebContentsIdByWindow.set(popupWindow, popupWcId)
    const existingParent = this.popupParentByWebContentsId.get(popupWcId)
    if (existingParent && existingParent !== parentInstance.id) {
      this.unregisterPopupWindow(popupWindow, 'reparented')
    }

    let popups = this.popupWindowsByParentInstanceId.get(parentInstance.id)
    if (!popups) {
      popups = new Set<BrowserWindow>()
      this.popupWindowsByParentInstanceId.set(parentInstance.id, popups)
    }

    popups.add(popupWindow)
    this.popupParentByWebContentsId.set(popupWcId, parentInstance.id)

    const initialUrl = sourceUrl || popupWindow.webContents.getURL?.() || 'about:blank'
    this.popupOpenedOriginByWebContentsId.set(popupWcId, originOf(initialUrl))

    const existing = this.findInstanceByPageWebContentsId(popupWcId)
    if (existing) {
      existing.parentInstanceId = parentInstance.id
      mainLog.info(`[browser-pane] popup reparented id=${existing.id} parent=${parentInstance.id}`)
      return
    }

    const popup = this.createPopupInstance(parentInstance, popupWindow, initialUrl)
    const shown = this.presentNewPopup(parentInstance, popup, initialUrl)
    mainLog.info(`[browser-pane] popup created id=${popup.id} parent=${parentInstance.id} popupWebContentsId=${popupWcId} owner=${popup.ownerSessionId ?? 'none'} shown=${shown} url=${initialUrl}`)

    popupWindow.on('closed', () => {
      this.unregisterPopupWindow(popupWindow, 'closed')
      this.finalizeDestroyedInstance(popup, 'closed')
    })
  }

  /**
   * Decide whether a new pop-up, which is created hidden, comes on screen. It follows its opener:
   * - opener hidden (an agent is working in the background): the pop-up stays hidden, unless it
   *   is a sign-in window, which needs the user and is shown without keyboard focus;
   * - opener visible and focused (the user is in it): shown and focused, as in any browser;
   * - opener visible but not focused: shown without taking keyboard focus.
   */
  private presentNewPopup(opener: BrowserInstance, popup: BrowserInstance, url: string): 'focused' | 'inactive' | 'hidden' {
    const window = popup.window
    if (window.isDestroyed()) return 'hidden'
    try {
      if (!opener.isVisible) {
        if (!isSignInPopupUrl(url)) return 'hidden'
        window.showInactive()
        popup.isVisible = true
        this.emitStateChange(popup)
        return 'inactive'
      }
      // Above its opener, like a browser's pop-up. Safe while the opener is on screen.
      if (!opener.window.isDestroyed()) window.setParentWindow(opener.window)
      const focused = !opener.window.isDestroyed() && opener.window.isFocused()
      if (focused) window.show()
      else window.showInactive()
      popup.isVisible = true
      this.emitStateChange(popup)
      return focused ? 'focused' : 'inactive'
    } catch (error) {
      mainLog.warn(`[browser-pane] popup present failed id=${popup.id}: ${(error as Error)?.message ?? error}`)
      return 'hidden'
    }
  }

  /**
   * Register a page-opened pop-up as a child browser instance. It keeps the
   * opener's partition (the window was created on it) and copies the opener's
   * session ownership, so the owning session can list, focus and drive it and
   * no other session can. The native window itself is left as Electron made
   * it: the page relationship (`window.opener`) is what sites check.
   */
  private createPopupInstance(parent: BrowserInstance, popupWindow: BrowserWindow, initialUrl: string): BrowserInstance {
    const pageWebContents = popupWindow.webContents
    const popup: BrowserInstance = {
      id: `${parent.id}-popup-${++popupCounter}`,
      partition: parent.partition,
      window: popupWindow,
      toolbarView: null,
      pageView: null,
      pageWebContents,
      parentInstanceId: parent.id,
      activePopupId: null,
      pageWebContentsId: pageWebContents.id,
      nativeOverlayView: null,
      cdp: new BrowserCDP(pageWebContents),
      currentUrl: initialUrl,
      title: initialUrl,
      favicon: null,
      isLoading: true,
      canGoBack: false,
      canGoForward: false,
      boundSessionId: parent.boundSessionId,
      ownerType: parent.ownerType,
      ownerSessionId: parent.ownerSessionId,
      // Lifetime is the opener's: the idle reaper skips it, and it closes with the opener.
      sessionCreated: false,
      inFlightOps: 0,
      lastActivityAt: Date.now(),
      workspaceId: parent.workspaceId,
      isVisible: !popupWindow.isDestroyed() && (typeof popupWindow.isVisible === 'function' ? popupWindow.isVisible() : true),
      isHiding: false,
      keepAliveOnWindowClose: false,
      // No toolbar to wait for: focus() may show the window immediately.
      toolbarReady: true,
      toolbarMenuOpen: false,
      toolbarMenuHeight: 0,
      toolbarMenuOverlayActive: false,
      showOnCreate: false,
      pendingShowOnReady: false,
      pendingShowInactive: false,
      pendingShowToken: 0,
      lastAction: null,
      agentControl: null,
      lockState: {
        active: false,
        previousResizable: this.getWindowResizable(popupWindow),
      },
      nativeOverlayReady: false,
      themeColor: null,
      inPageThemeTimer: null,
      themeObserverToken: null,
      consoleLogs: [],
      networkLogs: [],
      downloads: [],
      lastLaunchToken: null,
      rendersWhileHidden: false,
      onInternalPage: false,
      pendingNavigation: null,
      logOrigin: null,
      logScopeStartedAt: 0,
      popupEvents: [],
    }

    this.setupPageListeners(popup)
    popupWindow.on('focus', () => {
      this.interactedCallback?.(popup.id)
    })
    popupWindow.on('show', () => {
      popup.isVisible = true
      this.emitStateChange(popup)
    })
    popupWindow.on('hide', () => {
      popup.isVisible = false
      this.emitStateChange(popup)
    })

    this.instances.set(popup.id, popup)
    this.emitStateChange(popup)
    return popup
  }

  /**
   * A pop-up is closing: if its session was targeting it, target falls back
   * to the pop-up that opened it, or to the top-level opener.
   */
  private releasePopupTarget(popup: BrowserInstance): void {
    const root = this.rootInstanceOf(popup)
    if (root === popup) return
    if (root.activePopupId === popup.id) {
      const parent = popup.parentInstanceId ? this.instances.get(popup.parentInstanceId) : undefined
      root.activePopupId = parent && parent !== root && !parent.window.isDestroyed() ? parent.id : null
    }
    mainLog.info(`[browser-pane] popup closed id=${popup.id} parent=${popup.parentInstanceId} target=${root.activePopupId ?? root.id}`)
  }

  /** The top-level instance a pop-up chain hangs off (itself for a top-level instance). */
  private rootInstanceOf(instance: BrowserInstance): BrowserInstance {
    let current = instance
    const seen = new Set<string>()
    while (current.parentInstanceId && !seen.has(current.id)) {
      seen.add(current.id)
      const parent = this.instances.get(current.parentInstanceId)
      if (!parent) break
      current = parent
    }
    return current
  }

  /** Pop-ups opened (directly or through other pop-ups) by `instance`. */
  private descendantPopupsOf(instance: BrowserInstance): BrowserInstance[] {
    const out: BrowserInstance[] = []
    const queue = [instance.id]
    while (queue.length > 0) {
      const id = queue.shift()!
      for (const candidate of this.instances.values()) {
        if (candidate.parentInstanceId === id && !out.includes(candidate)) {
          out.push(candidate)
          queue.push(candidate.id)
        }
      }
    }
    return out
  }

  /**
   * The instance session-resolved commands act on: the pop-up the session
   * focused, while it is alive, else the top-level instance itself.
   */
  private resolveCommandTarget(instance: BrowserInstance): BrowserInstance {
    const activeId = instance.activePopupId
    if (!activeId) return instance
    const popup = this.instances.get(activeId)
    if (!popup || popup.window.isDestroyed() || this.rootInstanceOf(popup) !== instance) {
      instance.activePopupId = null
      return instance
    }
    return popup
  }

  private unregisterPopupWindow(popupWindow: BrowserWindow, reason: 'closed' | 'parent_destroy' | 'reparented'): void {
    // The popup is usually already destroyed here (`closed` fired), and reading
    // `popupWindow.webContents` would throw; use the id captured at registration.
    const popupWcId = this.popupWebContentsIdByWindow.get(popupWindow)
    if (popupWcId === undefined) return
    const parentId = this.popupParentByWebContentsId.get(popupWcId)
    if (!parentId) return

    this.popupParentByWebContentsId.delete(popupWcId)
    if (reason !== 'reparented') {
      this.popupWebContentsIdByWindow.delete(popupWindow)
      this.popupOpenedOriginByWebContentsId.delete(popupWcId)
    }

    const popups = this.popupWindowsByParentInstanceId.get(parentId)
    if (popups) {
      popups.delete(popupWindow)
      if (popups.size === 0) {
        this.popupWindowsByParentInstanceId.delete(parentId)
      }
    }

    mainLog.info(`[browser-pane] popup closed parent=${parentId} popupWebContentsId=${popupWcId} reason=${reason}`)
  }

  private recordPopupEvent(instance: BrowserInstance, event: Omit<PopupEvent, 'seq'>): void {
    instance.popupEvents.push({ ...event, seq: ++this.popupEventSeq })
    if (instance.popupEvents.length > MAX_POPUP_EVENTS) {
      instance.popupEvents.splice(0, instance.popupEvents.length - MAX_POPUP_EVENTS)
    }
  }

  /**
   * A sign-in popup another browser window already has open for the same origin. One sign-in
   * serves every window that shares its cookie partition; parallel sessions each opened their own
   * Google account chooser (found 2026-10-11). fork (D10): windows are partitioned per session, so
   * only windows on the requester's partition count; another session's sign-in cannot help it.
   */
  private findOpenSignInPopup(url: string, requesterId: string): { window: BrowserWindow; ownerInstanceId: string } | null {
    if (!isSignInPopupUrl(url)) return null
    const origin = originOf(url)
    const requesterPartition = this.instances.get(requesterId)?.partition
    if (requesterPartition === undefined) return null
    for (const [ownerInstanceId, popups] of this.popupWindowsByParentInstanceId) {
      if (ownerInstanceId === requesterId) continue
      if (this.instances.get(ownerInstanceId)?.partition !== requesterPartition) continue
      for (const popupWindow of popups) {
        if (popupWindow.isDestroyed()) continue
        const popupWcId = this.popupWebContentsIdByWindow.get(popupWindow)
        const openedOrigin = popupWcId === undefined ? undefined : this.popupOpenedOriginByWebContentsId.get(popupWcId)
        let currentOrigin: string | undefined
        try {
          currentOrigin = originOf(popupWindow.webContents.getURL())
        } catch {
          // closing
        }
        if (openedOrigin === origin || currentOrigin === origin) return { window: popupWindow, ownerInstanceId }
      }
    }
    return null
  }

  /**
   * What the agent should know about refused sign-in popups since `afterSeq`. fork: opened popups
   * are controllable instances, reported by the runtime as "Popup opened: <id>", so only the
   * `joined` case (a sign-in already open on this partition) is described here.
   */
  private describePopupEvents(instance: BrowserInstance, afterSeq: number): string | undefined {
    const events = instance.popupEvents.filter((event) => event.seq > afterSeq && event.kind !== 'opened')
    const lines = events.map((event) =>
      `The page tried to open a sign-in window, but one for ${originOf(event.url)} is already open from another browser window (${event.ownerInstanceId}) that shares this window's cookies: once that sign-in finishes, reload this page instead of starting another.`)
    return lines.length > 0 ? [...new Set(lines)].join('\n') : undefined
  }

  private closePopupsForParent(parentId: string, reason: 'parent_destroy'): void {
    const popups = this.popupWindowsByParentInstanceId.get(parentId)
    if (!popups || popups.size === 0) return

    for (const popupWindow of Array.from(popups)) {
      const popupWcId = this.popupWebContentsIdByWindow.get(popupWindow)
      const popupInstance = popupWcId === undefined ? undefined : this.findInstanceByPageWebContentsId(popupWcId)
      this.unregisterPopupWindow(popupWindow, reason)
      try {
        if (!popupWindow.isDestroyed()) {
          popupWindow.destroy()
        }
        // `closed` normally finalizes it; a window destroyed out of band never fires it.
        if (popupInstance) this.finalizeDestroyedInstance(popupInstance, 'destroy')
      } catch (error) {
        mainLog.warn(
          `[browser-pane] popup destroy failed parent=${parentId} popupWebContentsId=${popupWcId} reason=${reason} error=${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }

  /**
   * When a page from another site commits, drop the console and network entries from before its
   * navigation started: an agent reading `console` or `network` on the new site got the previous
   * site's entries (and the app's own dev-server requests). Same-site page changes keep them.
   */
  private scopeLogsToCommittedPage(instance: BrowserInstance, url: string): void {
    const origin = originOf(url)
    const startedAt = instance.pendingNavigation?.origin === origin ? instance.pendingNavigation.startedAt : Date.now()
    instance.pendingNavigation = null
    if (instance.logOrigin !== origin) {
      // The new site's requests started with its navigation; until it committed only the old page ran scripts.
      instance.logScopeStartedAt = startedAt
      instance.networkLogs = instance.networkLogs.filter((entry) => (this.networkEntryStartedAt.get(entry) ?? entry.timestamp) >= startedAt)
      instance.consoleLogs = []
    }
    instance.logOrigin = origin
    instance.onInternalPage = this.isBrowserEmptyStateUrl(url)
  }

  private pushNetworkLog(instance: BrowserInstance, requestId: number, entry: BrowserNetworkEntry): void {
    const startedAt = this.requestStartedAt.get(requestId) ?? entry.timestamp
    this.requestStartedAt.delete(requestId)
    // A request of the previous site that finished after the new one committed.
    if (startedAt < instance.logScopeStartedAt) return
    this.networkEntryStartedAt.set(entry, startedAt)
    instance.networkLogs.push(entry)
    if (instance.networkLogs.length > MAX_NETWORK_LOG_ENTRIES) {
      instance.networkLogs.splice(0, instance.networkLogs.length - MAX_NETWORK_LOG_ENTRIES)
    }
  }

  private pushDownloadLog(instance: BrowserInstance, entry: BrowserDownloadEntry): void {
    instance.downloads.push(entry)
    if (instance.downloads.length > MAX_DOWNLOAD_LOG_ENTRIES) {
      instance.downloads.splice(0, instance.downloads.length - MAX_DOWNLOAD_LOG_ENTRIES)
    }
  }

  private resolveDownloadsDir(instance: BrowserInstance): string {
    const sessionId = instance.boundSessionId ?? instance.ownerSessionId
    if (sessionId && this.sessionPathResolver) {
      const sessionPath = this.sessionPathResolver(sessionId)
      if (sessionPath) {
        const dir = join(sessionPath, 'downloads')
        mkdirSync(dir, { recursive: true })
        return dir
      }
    }
    // Fallback: OS downloads folder for manual/unbound windows
    return app.getPath('downloads')
  }

  private uniqueFilename(dir: string, filename: string): string {
    if (!existsSync(join(dir, filename))) return filename
    const { name, ext } = parsePath(filename)
    let counter = 1
    while (existsSync(join(dir, `${name}_${counter}${ext}`))) {
      counter++
    }
    return `${name}_${counter}${ext}`
  }

  private setupSessionObservers(ses: ElectronSession, partition: string): void {
    if (this.observersInitializedPartitions.has(partition)) return
    this.observersInitializedPartitions.add(partition)

    ses.webRequest.onBeforeRequest((details, callback) => {
      const wcId = details.webContentsId
      if (typeof wcId === 'number' && wcId > 0) {
        let ids = this.inFlightRequestIdsByWebContentsId.get(wcId)
        if (!ids) {
          ids = new Set<number>()
          this.inFlightRequestIdsByWebContentsId.set(wcId, ids)
        }
        ids.add(details.id)
        this.lastNetworkActivityByWebContentsId.set(wcId, Date.now())
        const instance = this.findInstanceByPageWebContentsId(wcId)
        if (instance?.onInternalPage) this.internalRequestIds.add(details.id)
        else if (instance) this.requestStartedAt.set(details.id, Date.now())
      }
      callback({})
    })

    ses.webRequest.onCompleted((details) => {
      const wcId = details.webContentsId
      if (typeof wcId !== 'number' || wcId <= 0) return

      this.inFlightRequestIdsByWebContentsId.get(wcId)?.delete(details.id)
      this.lastNetworkActivityByWebContentsId.set(wcId, Date.now())

      const instance = this.findInstanceByPageWebContentsId(wcId)
      if (!instance || this.internalRequestIds.delete(details.id)) return

      // Completed network work starts a NEW idle period for the reaper — a
      // window must get its full TTL of idle time after activity ceases.
      instance.lastActivityAt = Date.now()

      this.pushNetworkLog(instance, details.id, {
        timestamp: Date.now(),
        method: details.method ?? 'GET',
        url: details.url ?? '',
        status: details.statusCode ?? 0,
        resourceType: String(details.resourceType ?? 'unknown'),
        ok: (details.statusCode ?? 0) >= 200 && (details.statusCode ?? 0) < 400,
      })
    })

    ses.webRequest.onErrorOccurred((details) => {
      const wcId = details.webContentsId
      if (typeof wcId !== 'number' || wcId <= 0) return

      this.inFlightRequestIdsByWebContentsId.get(wcId)?.delete(details.id)
      this.lastNetworkActivityByWebContentsId.set(wcId, Date.now())

      const instance = this.findInstanceByPageWebContentsId(wcId)
      if (!instance || this.internalRequestIds.delete(details.id)) return

      instance.lastActivityAt = Date.now()

      this.pushNetworkLog(instance, details.id, {
        timestamp: Date.now(),
        method: details.method ?? 'GET',
        url: details.url ?? '',
        status: 0,
        resourceType: String(details.resourceType ?? 'unknown'),
        ok: false,
      })
    })

    ses.on('will-download', (_event, item, webContents) => {
      const wcId = webContents?.id
      if (typeof wcId !== 'number') return
      const instance = this.findInstanceByPageWebContentsId(wcId)
      if (!instance) return

      // Auto-save: set a deterministic path so Electron doesn't show a native dialog
      const downloadsDir = this.resolveDownloadsDir(instance)
      const filename = this.uniqueFilename(downloadsDir, item.getFilename())
      const savePath = join(downloadsDir, filename)
      item.setSavePath(savePath)

      const downloadId = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const started: BrowserDownloadEntry = {
        id: downloadId,
        timestamp: Date.now(),
        url: item.getURL(),
        filename,
        state: 'started',
        bytesReceived: item.getReceivedBytes(),
        totalBytes: item.getTotalBytes(),
        mimeType: item.getMimeType() || 'application/octet-stream',
        savePath,
      }
      this.pushDownloadLog(instance, started)

      const onUpdated = (_e: Electron.Event, state: string) => {
        const latest = instance.downloads.find((d) => d.id === downloadId)
        if (!latest) return
        latest.bytesReceived = item.getReceivedBytes()
        latest.totalBytes = item.getTotalBytes()
        if (state === 'interrupted') latest.state = 'interrupted'
        // Download progress is activity — keep the reaper's idle clock fresh.
        instance.lastActivityAt = Date.now()
      }

      item.on('updated', onUpdated)

      item.once('done', (_e, state) => {
        item.removeListener('updated', onUpdated)
        const latest = instance.downloads.find((d) => d.id === downloadId)
        if (!latest) return
        latest.bytesReceived = item.getReceivedBytes()
        latest.totalBytes = item.getTotalBytes()
        latest.savePath = item.getSavePath()
        latest.state = state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted'
        // A finished download starts a NEW idle period — the window gets its
        // full TTL of idle time after the work ends, not a reap on the next tick.
        instance.lastActivityAt = Date.now()
      })
    })
  }

  private logPermissionDecision(kind: 'check' | 'request', permission: string, origin: string): void {
    const isNonBlockingNoise = permission === 'background-sync'
    const suffix = isNonBlockingNoise ? ' (non-blocking)' : ''
    const message = `[browser-pane] permission denied (${kind}): ${permission} origin=${origin}${suffix}`
    if (isNonBlockingNoise) {
      mainLog.info(message)
      return
    }
    mainLog.warn(message)
  }

  private setupSessionPermissions(ses: ElectronSession, partition: string): void {
    if (this.permissionsInitializedPartitions.has(partition)) return
    this.permissionsInitializedPartitions.add(partition)

    const allow = new Set([
      'fullscreen',
      'pointerLock',
      'window-management',
      'notifications',
      'geolocation',
      'media',
      'clipboard-read',
      'clipboard-sanitized-write',
      'idle-detection',
    ])

    if (typeof ses.setPermissionCheckHandler === 'function') {
       
      ses.setPermissionCheckHandler((_webContents, permission: string, requestingOrigin: string, _details: any) => {
        const allowed = allow.has(permission)
        if (!allowed) {
          this.logPermissionDecision('check', permission, requestingOrigin)
        }
        return allowed
      })
    }

    if (typeof ses.setPermissionRequestHandler === 'function') {
       
      ses.setPermissionRequestHandler((_webContents, permission: string, callback: (allow: boolean) => void, details: any) => {
        const allowed = allow.has(permission)
        if (!allowed) {
          this.logPermissionDecision('request', permission, details?.requestingOrigin ?? 'unknown')
        }
        callback(allowed)
      })
    }
  }

  private isToolbarUiDocumentUrl(url: string): boolean {
    if (!url) return false
    if (url.startsWith('data:text/html')) return true

    try {
      const parsed = new URL(url)
      return parsed.pathname.toLowerCase().endsWith('/browser-toolbar.html')
    } catch {
      return /browser-toolbar\.html(?:$|[?#])/i.test(url)
    }
  }

  private setupWindowListeners(instance: BrowserInstance): void {
    if (!instance.toolbarView || !instance.nativeOverlayView) {
      throw new Error(`[browser-pane] setupWindowListeners needs a top-level instance (id=${instance.id})`)
    }
    const toolbarWc = instance.toolbarView.webContents
    const overlayWc = instance.nativeOverlayView.webContents

    instance.window.on('close', (event) => {
      const explicitDestroy = this.destroyingIds.has(instance.id)
      const interceptToHide = !explicitDestroy && instance.keepAliveOnWindowClose
      mainLog.info(`[browser-pane] window close requested id=${instance.id} explicitDestroy=${explicitDestroy} keepAlive=${instance.keepAliveOnWindowClose} interceptToHide=${interceptToHide}`)

      if (interceptToHide) {
        event.preventDefault()
        // Skip if a hide is already in flight — hide() guards against re-entry
        // itself, but bailing here also avoids redundant log noise during the
        // teardown race that triggered issue #695.
        if (!instance.isHiding) {
          this.hide(instance.id)
        }
      }
    })

    instance.window.on('resize', () => {
      this.layoutAllViews(instance)
    })

    toolbarWc.on('did-finish-load', () => {
      const loadedUrl = typeof toolbarWc.getURL === 'function' ? toolbarWc.getURL() : ''
      if (!this.isToolbarUiDocumentUrl(loadedUrl)) {
        mainLog.info(`[browser-pane] toolbar did-finish-load ignored id=${instance.id} url=${loadedUrl || 'unknown'}`)
        this.pushToolbarState(instance)
        return
      }

      this.markToolbarReady(instance, 'did-finish-load')
      this.pushToolbarState(instance)
    })

    toolbarWc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return
      mainLog.warn(`[browser-pane] toolbar did-fail-load id=${instance.id} code=${errorCode} url=${validatedURL} error=${errorDescription}`)
    })

    toolbarWc.on('before-input-event', (event) => {
      if (instance.lockState.active) {
        event.preventDefault()
      }
    })

    overlayWc.on('before-input-event', (event, input) => {
      if (!instance.toolbarMenuOverlayActive) return

      const inputType = input.type || ''
      if (inputType === 'mouseDown' || inputType === 'touchStart' || inputType === 'pointerDown') {
        event.preventDefault()
        this.forceCloseToolbarMenu(instance, 'overlay-tap')
      }
    })

    this.setupPageListeners(instance)

    instance.window.on('focus', () => {
      this.interactedCallback?.(instance.id)
    })

    instance.window.on('show', () => {
      instance.isVisible = true
      this.emitStateChange(instance)
      this.reapplyAgentControlVisual(instance)
      this.pushToolbarState(instance)
      this.updateNativeOverlayState(instance)
      if (!instance.themeColor) {
        void this.extractThemeColor(instance)
      }
    })

    instance.window.on('hide', () => {
      instance.isVisible = false
      this.emitStateChange(instance)
      this.updateNativeOverlayState(instance)
    })

    instance.window.on('closed', () => {
      this.finalizeDestroyedInstance(instance, 'closed')
    })
  }

  /**
   * Page-level listeners, shared by top-level instances and pop-ups: load and
   * navigation state, console capture, deep links, and window.open handling
   * (so a pop-up's own pop-ups become instances too).
   */
  private setupPageListeners(instance: BrowserInstance): void {
    const pageWc = instance.pageWebContents

    pageWc.on('did-start-loading', () => {
      instance.isLoading = true
      this.emitStateChange(instance)
      void this.pushToolbarState(instance)
    })

    pageWc.on('did-stop-loading', () => {
      instance.isLoading = false
      instance.canGoBack = pageWc.canGoBack()
      instance.canGoForward = pageWc.canGoForward()
      // Drain in-flight tracking — all pending requests are settled once loading stops
      this.inFlightRequestIdsByWebContentsId.get(pageWc.id)?.clear()
      this.lastNetworkActivityByWebContentsId.set(pageWc.id, Date.now())
      this.emitStateChange(instance)
      void this.pushToolbarState(instance)
      void this.extractThemeColor(instance)
      this.reapplyAgentControlVisual(instance)
    })

    pageWc.on('dom-ready', () => {
      this.installThemeObserver(instance)
      void this.extractThemeColor(instance)
    })

    pageWc.on('before-input-event', (_event, _input) => {
      if (instance.lockState.active) {
        _event.preventDefault()
      }
    })

    pageWc.on('did-start-navigation', (details, urlFromEvent, isInPlace, isMainFrame) => {
      const url = details?.url ?? urlFromEvent
      if (!(details?.isMainFrame ?? isMainFrame) || (details?.isSameDocument ?? isInPlace) || !url) return
      instance.onInternalPage = this.isBrowserEmptyStateUrl(url)
      instance.pendingNavigation = { origin: originOf(url), startedAt: Date.now() }
    })

    pageWc.on('did-navigate', (_event, urlFromEvent) => {
      const url = typeof pageWc.getURL === 'function' ? pageWc.getURL() : (urlFromEvent || instance.currentUrl)
      this.scopeLogsToCommittedPage(instance, url)
      const previousUrl = instance.currentUrl
      if (instance.inPageThemeTimer) {
        clearTimeout(instance.inPageThemeTimer)
        instance.inPageThemeTimer = null
      }
      instance.themeObserverToken = null
      instance.themeColor = null // reset for new page (batched with state push below)
      const normalized = this.normalizePageState(url, pageWc.getTitle())
      instance.currentUrl = normalized.url
      instance.title = normalized.title
      mainLog.info(`[browser-pane] did-navigate id=${instance.id} from=${previousUrl} to=${instance.currentUrl}`)
      instance.canGoBack = pageWc.canGoBack()
      instance.canGoForward = pageWc.canGoForward()
      // Drain in-flight tracking — prior page's requests are cancelled on navigation
      this.inFlightRequestIdsByWebContentsId.get(pageWc.id)?.clear()
      this.lastNetworkActivityByWebContentsId.set(pageWc.id, Date.now())
      this.emitStateChange(instance)
      void this.pushToolbarState(instance)
      this.scheduleEarlyThemeExtraction(instance, url)
      this.reapplyAgentControlVisual(instance)
    })

    pageWc.on('did-redirect-navigation', (_event, url, isInPlace, isMainFrame) => {
      if (!isMainFrame) return
      mainLog.info(`[browser-pane] did-redirect-navigation id=${instance.id} url=${url} inPlace=${isInPlace}`)
    })

    pageWc.on('did-navigate-in-page', (_event, urlFromEvent) => {
      const url = typeof pageWc.getURL === 'function' ? pageWc.getURL() : (urlFromEvent || instance.currentUrl)
      const normalized = this.normalizePageState(url, instance.title)
      instance.currentUrl = normalized.url
      instance.title = normalized.title
      instance.canGoBack = pageWc.canGoBack()
      instance.canGoForward = pageWc.canGoForward()

      void this.maybeHandleEmptyStateLaunch(instance, url).then((handled) => {
        if (handled) {
          this.emitStateChange(instance)
          void this.pushToolbarState(instance)
          return
        }

        // SPA route change — re-extract theme color (debounced)
        if (instance.inPageThemeTimer) clearTimeout(instance.inPageThemeTimer)
        instance.themeObserverToken = null
        instance.themeColor = null
        this.emitStateChange(instance)
        void this.pushToolbarState(instance)
        this.installThemeObserver(instance)
        instance.inPageThemeTimer = setTimeout(() => { void this.extractThemeColor(instance) }, 300)
        this.reapplyAgentControlVisual(instance)
      }).catch((error) => {
        mainLog.warn(`[browser-pane] empty-state launch handling failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
      })
    })

    pageWc.on('page-title-updated', (_event, title) => {
      const normalized = this.normalizePageState(pageWc.getURL(), title)
      instance.title = normalized.title
      this.emitStateChange(instance)
      void this.pushToolbarState(instance)
    })

    pageWc.on('page-favicon-updated', (_event, favicons) => {
      instance.favicon = favicons[0] || null
      this.emitStateChange(instance)
    })

    pageWc.on('did-change-theme-color', (_event, color) => {
      this.applyThemeColor(instance, color ?? null)
    })

    pageWc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
      mainLog.warn(`[browser-pane] did-fail-load id=${instance.id} code=${errorCode} url=${validatedURL} error=${errorDescription}`)
    })

    pageWc.on('console-message', (_event, level, message) => {
      if (message.startsWith(THEME_COLOR_SIGNAL_PREFIX)) {
        const payload = message.slice(THEME_COLOR_SIGNAL_PREFIX.length)
        const delimiterIdx = payload.indexOf(':')
        if (delimiterIdx > 0) {
          const token = payload.slice(0, delimiterIdx)
          const value = payload.slice(delimiterIdx + 1).trim()
          if (token === instance.themeObserverToken) {
            if (value === THEME_COLOR_NULL_SENTINEL) {
              this.applyThemeColor(instance, null)
            } else if (value.length > 0) {
              this.applyThemeColor(instance, value)
            }
          }
        }
        return
      }

      if (instance.onInternalPage) return
      const mappedLevel: BrowserConsoleEntry['level'] = level >= 3 ? 'error' : level === 2 ? 'warn' : level === 1 ? 'info' : 'log'
      instance.consoleLogs.push({
        timestamp: Date.now(),
        level: mappedLevel,
        message,
      })
      if (instance.consoleLogs.length > MAX_CONSOLE_LOG_ENTRIES) {
        instance.consoleLogs.splice(0, instance.consoleLogs.length - MAX_CONSOLE_LOG_ENTRIES)
      }

      if (level >= 2) {
        mainLog.warn(`[browser-pane] console id=${instance.id} level=${level}: ${message}`)
      }
    })

    pageWc.on('will-navigate', (event, url) => {
      if (url.startsWith(CRAFT_DEEPLINK_SCHEME_PREFIX)) {
        event.preventDefault()
        void this.handleDeepLinkUrl(url)
      }
    })

    pageWc.on('did-create-window', (popupWindow, details) => {
      const popupUrl = details?.url || popupWindow.webContents.getURL?.() || 'about:blank'
      this.registerPopupWindow(instance, popupWindow, popupUrl)
    })

    pageWc.setWindowOpenHandler((details) => {
      mainLog.info(
        `[browser-pane] window-open requested id=${instance.id} url=${details.url} disposition=${details.disposition ?? 'unknown'} frameName=${details.frameName || 'none'}`,
      )

      if (details.url.startsWith(CRAFT_DEEPLINK_SCHEME_PREFIX)) {
        void this.handleDeepLinkUrl(details.url)
        return { action: 'deny' }
      }

      let parsed: URL
      try {
        parsed = new URL(details.url)
      } catch {
        mainLog.warn(`[browser-pane] window-open denied id=${instance.id} reason=invalid_url url=${details.url}`)
        return { action: 'deny' }
      }

      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        mainLog.warn(`[browser-pane] window-open denied id=${instance.id} reason=unsupported_protocol protocol=${parsed.protocol} url=${details.url}`)
        return { action: 'deny' }
      }

      const openSignIn = this.findOpenSignInPopup(details.url, instance.id)
      if (openSignIn) {
        mainLog.info(`[browser-pane] window-open denied id=${instance.id} reason=sign_in_open_elsewhere owner=${openSignIn.ownerInstanceId} url=${details.url}`)
        this.recordPopupEvent(instance, { kind: 'joined', url: details.url, ownerInstanceId: openSignIn.ownerInstanceId })
        try {
          openSignIn.window.moveTop() // in front for the user, without stealing focus
        } catch {
          // closing
        }
        return { action: 'deny' }
      }

      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 720,
          minWidth: 420,
          minHeight: 520,
          // Created hidden and without a native parent; presentNewPopup decides whether it shows.
          // A pop-up created visible, or as a child, pulls a hidden opener on screen and
          // activates the app over whatever the user is working in.
          show: false,
          autoHideMenuBar: true,
          modal: false,
          webPreferences: {
            // Popups (OAuth flows etc.) must share the opener's storage
            // partition, or the popup's login lands in the wrong cookie jar.
            partition: instance.partition,
            session: pageWc.session,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      }
    })

    pageWc.on('focus', () => {
      this.interactedCallback?.(instance.id)
    })
  }

  private toInfo(instance: BrowserInstance): BrowserInstanceInfo {
    return {
      id: instance.id,
      url: instance.currentUrl,
      title: instance.title,
      favicon: instance.favicon,
      isLoading: instance.isLoading,
      canGoBack: instance.canGoBack,
      canGoForward: instance.canGoForward,
      boundSessionId: instance.boundSessionId,
      ownerType: instance.ownerType,
      ownerSessionId: instance.ownerSessionId,
      isVisible: instance.isVisible,
      agentControlActive: !!instance.agentControl?.active,
      themeColor: instance.themeColor,
      workspaceId: instance.workspaceId,
      parentInstanceId: instance.parentInstanceId,
      activePopupId: this.liveActivePopupIdOf(instance),
    }
  }

  /** resolveCommandTarget's choice for a top-level window, without clearing stale state. */
  private liveActivePopupIdOf(instance: BrowserInstance): string | null {
    if (instance.parentInstanceId || !instance.activePopupId) return null
    const popup = this.instances.get(instance.activePopupId)
    if (!popup || popup.window.isDestroyed() || this.rootInstanceOf(popup) !== instance) return null
    return popup.id
  }

  private emitStateChange(instance: BrowserInstance): void {
    if (!this.instances.has(instance.id)) {
      return
    }
    this.stateChangeCallback?.(this.toInfo(instance))
  }
}
