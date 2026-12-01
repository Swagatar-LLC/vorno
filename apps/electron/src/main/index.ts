// Load user's shell environment first (before other imports that may use env)
// This ensures tools like Homebrew, nvm, etc. are available to the agent
import { PRODUCT_NAME } from '@craft-agent/shared/branding'
import { loadShellEnv } from './shell-env'
loadShellEnv()

import { app, BrowserWindow, dialog, ipcMain, nativeImage, nativeTheme, shell } from 'electron'
import { createHash, randomUUID } from 'crypto'
import { hostname, homedir } from 'os'
import * as Sentry from '@sentry/electron/main'
import { redactSensitiveHeadersInPlace, redactSensitiveKeysInPlace } from '@craft-agent/shared/utils'

// Initialize Sentry error tracking as early as possible after app import.
// Only enabled in production (packaged) builds to avoid noise during development.
// DSN is baked in at build time via esbuild --define (same pattern as OAuth secrets).
//
// NOTE: Source map upload is intentionally disabled. Stack traces in Sentry will show
// bundled/minified code. To enable source map upload in the future:
//   1. Add SENTRY_AUTH_TOKEN, SENTRY_ORG, SENTRY_PROJECT to CI secrets
//   2. Re-enable the @sentry/vite-plugin in vite.config.ts (handles renderer maps)
//   3. Add @sentry/esbuild-plugin to scripts/electron-build-main.ts (handles main process maps)
Sentry.init({
  dsn: process.env.SENTRY_ELECTRON_INGEST_URL,
  environment: app.isPackaged ? 'production' : 'development',
  release: app.getVersion(),
  // Enabled whenever the ingest URL is available — works in both production (baked via CI)
  // and development (injected via .env / 1Password). Filter by environment in Sentry dashboard.
  enabled: !!process.env.SENTRY_ELECTRON_INGEST_URL,

  // Scrub sensitive data before sending to Sentry.
  // Shared logic in @craft-agent/shared/utils redaction.ts (also used by the
  // renderer hook and the Pages action audit log) — keep semantics there.
  beforeSend(event) {
    // Scrub request headers (authorization, cookies)
    if (event.request?.headers) {
      redactSensitiveHeadersInPlace(event.request.headers)
    }

    // Scrub breadcrumb data that may contain sensitive values
    if (event.breadcrumbs) {
      for (const breadcrumb of event.breadcrumbs) {
        if (breadcrumb.data) {
          redactSensitiveKeysInPlace(breadcrumb.data)
        }
      }
    }

    return event
  },
})

// Initialize i18n for main process (menus, dialogs, etc.)
//
// The main-process i18n instance has no detection plugin (no localStorage in Node)
// — it always starts at `fallbackLng: 'en'`. We hydrate it here from the persisted
// `uiLanguage` preference, which is maintained by the `i18n:changeLanguage` IPC
// handler whenever the user changes Appearance → Language. Without this, the
// renderer would restore its language from localStorage on every restart while
// the main process silently stayed at English — breaking session title language,
// the system prompt's "Preferred language" line, and the native menu.
import { setupI18n, i18n, SUPPORTED_LANGUAGE_CODES, type LanguageCode } from '@craft-agent/shared/i18n'
import { getPersistedUiLanguage, setPersistedUiLanguage } from '@craft-agent/shared/config'
import { registerDefaultZoomIpc } from './zoom'
setupI18n()
const persistedUiLanguage = getPersistedUiLanguage()
if (persistedUiLanguage) {
  void i18n.changeLanguage(persistedUiLanguage)
}
// Note: deferred startup log lives below where mainLog is available (after log.initialize()).

// Set anonymous machine ID for Sentry user tracking (no PII — just a hash).
// Uses hostname + homedir to produce a stable per-machine identifier.
const machineId = createHash('sha256').update(hostname() + homedir()).digest('hex').slice(0, 16)
Sentry.setUser({ id: machineId })

import { join, delimiter } from 'path'
import { existsSync, readFileSync } from 'fs'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { SessionManager, setSessionPlatform, setSessionRuntimeHooks } from '@craft-agent/server-core/sessions'
import { PageThumbnailer } from './page-thumbnailer'
import { registerAllRpcHandlers } from './handlers/index'
import { registerTriggerServerHandlers } from './handlers/trigger-server'
// fork(PLAN-020): browser WebUI supervisor + IPC handlers.
import { WebUiSupervisor } from './webui/supervisor'
import { registerWebUiHandlers } from './handlers/webui'
import { registerWebhooksHandlers } from './handlers/webhooks' // fork(PLAN-014)
import { TriggerServerSupervisor } from './trigger-server/supervisor'
import { TriggerServerTray } from './trigger-server/tray'
import { createEmbeddedWebhooks, type EmbeddedWebhooks } from './trigger-server/webhooks' // fork(PLAN-014)
import type { HostBridge } from '@craft-agent/http-trigger/core'
import { createSessionEventTap } from './trigger-server/session-event-tap' // fork(PLAN-057)
import { createDesktopSessionRoute } from './trigger-server/desktop-sessions' // fork(PLAN-057)
import { registerCoreRpcHandlers, cleanupRpcClientResources } from '@craft-agent/server-core/handlers/rpc'
import type { PlatformServices } from '../runtime/platform'
import { createElectronPlatform } from './platform'
import type { HandlerDeps } from './handlers/handler-deps'
import type { PageActivationHostRequest, PageGrantHostRequest } from '@craft-agent/server-core/handlers'
import {
  createRenderGenerationTracker,
  formatPageGrantDescriptor,
  handlePageGrantIpc,
  isRequesterCurrent,
  type RenderIdentity,
} from './page-grant-identity'
import { createUserGestureTracker, handlePageActivationIpc } from './page-activation'
import { forgetPublicationDetailKey } from './page-forget-consent'
import { bootstrapServer, releaseServerLock } from '@craft-agent/server-core/bootstrap'
import { createMessagingBootstrap, type MessagingBootstrapHandle } from '@craft-agent/messaging-gateway'
import { getCredentialManager } from '@craft-agent/shared/credentials'
import { initModelRefreshService, getModelRefreshService, setFetcherPlatform } from '@craft-agent/server-core/model-fetchers'
import { setSearchPlatform, setImageProcessor } from '@craft-agent/server-core/services'
import { createApplicationMenu } from './menu'
import { WindowManager } from './window-manager'
import { loadWindowState, saveWindowState } from './window-state'
import { getWorkspaces, getWorkspaceByNameOrId, loadStoredConfig, addWorkspace, saveConfig, loadConfigDefaults } from '@craft-agent/shared/config'
import { CONFIG_DIR_RESOLUTION } from '@craft-agent/shared/config/paths'
import { getDefaultWorkspacesDir, loadWorkspaceConfig } from '@craft-agent/shared/workspaces'
import { initializeDocs } from '@craft-agent/shared/docs'
import { initializeReleaseNotes } from '@craft-agent/shared/release-notes'
import { ensureDefaultPermissions } from '@craft-agent/shared/agent/permissions-config'
import { ensureToolIcons, ensurePresetThemes } from '@craft-agent/shared/config'
import { setBundledAssetsRoot } from '@craft-agent/shared/utils'
import { initializeBackendHostRuntime } from '@craft-agent/shared/agent/backend'
import { setPowerShellValidatorRoot } from '@craft-agent/shared/agent'
import { handleDeepLink } from './deep-link'
import { initCrafty, type CraftyController } from './crafty'
import { BrowserPaneManager } from './browser-pane-manager'
import { OAuthFlowStore } from '@craft-agent/shared/auth'
import { registerThumbnailScheme, registerThumbnailHandler } from './thumbnail-protocol'
import log, { isDebugMode, mainLog, getLogFilePath, getMessagingGatewayLogFilePath, messagingGatewayLog, autoUpdateLog } from './logger'
import { setPerfEnabled, enableDebug } from '@craft-agent/shared/utils'
import { registerPiModelResolver } from '@craft-agent/shared/config'
import { getPiModelsForAuthProvider, getAllPiModels } from '@craft-agent/shared/config'
import { initNotificationService, initBadgeIcon, initInstanceBadge, updateBadgeCount } from './notifications'
import { checkForUpdatesOnLaunch, startPeriodicUpdateChecks, setAutoUpdateEventSink, isUpdating, setBeforeUpdateQuitHook, applyUpdaterFeedConfig, setBeforeUpdateInstallHook, setInstallQuitFailedHook } from './auto-update'
import type { EventSink } from '@craft-agent/server-core/transport'
import { validateGitBashPath, checkVCRedistInstalled } from '@craft-agent/server-core/services'

// Initialize electron-log for renderer process support
log.initialize()

// Diagnostic: report main-process i18n hydration result. We log here (not inline
// at the hydration site above) because mainLog is only available after this point.
mainLog.info('[i18n] startup hydration', {
  persistedUiLanguage: persistedUiLanguage ?? null,
  resolvedLanguageAfterHydration: i18n.resolvedLanguage ?? null,
})

// Config dir resolution (fork isolation, VOR-2): which dir is active and why.
// The resolution + one-time migration already ran at module-eval of
// @craft-agent/shared/config/paths — this is the deferred startup log line.
mainLog.info(`[config-dir] Using ${CONFIG_DIR_RESOLUTION.dir} — ${CONFIG_DIR_RESOLUTION.reason}`)
if (CONFIG_DIR_RESOLUTION.migration && CONFIG_DIR_RESOLUTION.migration.action !== 'already-done') {
  mainLog.info('[config-dir] Migration outcome', CONFIG_DIR_RESOLUTION.migration)
}

// Enable debug/perf in dev mode (running from source)
if (isDebugMode) {
  process.env.CRAFT_DEBUG = '1'
  enableDebug()
  setPerfEnabled(true)
}

// Bundle CLI tools: resolve platform-specific uv binary and wrapper scripts.
// These are available to all agent Bash sessions via CRAFT_UV, CRAFT_SCRIPTS env vars
// and PATH prepend. uv auto-downloads Python 3.12 on first use (~5s, then cached).
{
  // In packaged app: resources are at process.resourcesPath/app/resources/
  // In dev: resources are at __dirname/../resources/ (sibling of dist/)
  const resourcesBase = app.isPackaged
    ? join(process.resourcesPath, 'app')
    : join(__dirname, '..')
  const platformKey = `${process.platform}-${process.arch}`
  const uvPlatformDir = join(resourcesBase, 'resources', 'bin', platformKey)
  const uvBinary = join(uvPlatformDir, process.platform === 'win32' ? 'uv.exe' : 'uv')
  const binDir = join(resourcesBase, 'resources', 'bin')
  const scriptsDir = join(resourcesBase, 'resources', 'scripts')

  const bundledUvExists = existsSync(uvBinary)
  const fallbackUv = bundledUvExists ? null : 'uv'

  // Runtime resolver hints for shared session tools
  process.env.CRAFT_IS_PACKAGED = app.isPackaged ? '1' : '0'
  process.env.CRAFT_RESOURCES_BASE = resourcesBase
  process.env.CRAFT_APP_ROOT = app.isPackaged ? app.getAppPath() : process.cwd()

  process.env.CRAFT_UV = bundledUvExists ? uvBinary : (fallbackUv ?? uvBinary)

  // Bun runtime (packaged builds should prefer bundled runtime over PATH)
  const bunBinary = join(resourcesBase, 'vendor', 'bun', process.platform === 'win32' ? 'bun.exe' : 'bun')
  if (existsSync(bunBinary)) {
    process.env.CRAFT_BUN = bunBinary
  }

  process.env.CRAFT_SCRIPTS = scriptsDir
  process.env.CRAFT_COMMANDS_ENTRY = app.isPackaged
    ? join(app.getAppPath(), 'packages', 'craft-agents-commands', 'src', 'main.ts')
    : join(process.cwd(), 'packages', 'craft-agents-commands', 'src', 'main.ts')
  process.env.CRAFT_CLI_ENTRY = app.isPackaged
    ? join(app.getAppPath(), 'packages', 'craft-cli', 'src', 'cli.ts')
    : join(process.cwd(), 'packages', 'craft-cli', 'src', 'cli.ts')
  process.env.CRAFT_COMMANDS_DOC_PATH = app.isPackaged
    ? join(resourcesBase, 'resources', 'docs', 'vorno-cli.md')
    : join(process.cwd(), 'apps', 'electron', 'resources', 'docs', 'vorno-cli.md')
  process.env.CRAFT_CLI_DOC_PATH = process.env.CRAFT_COMMANDS_DOC_PATH
  process.env.CRAFT_AGENT_VERSION = app.getVersion()
  // Prepend both generic wrappers dir and platform uv dir:
  // - binDir exposes wrapper commands (pdf-tool, docx-tool, ...)
  // - uvPlatformDir exposes raw `uv` for direct shell usage / debugging
  process.env.PATH = `${binDir}${delimiter}${uvPlatformDir}${delimiter}${process.env.PATH}`

  if (!bundledUvExists) {
    mainLog.warn('Bundled uv binary missing, CLI document tools may fail unless uv is available on PATH.', {
      expectedUvPath: uvBinary,
      usingCraftUv: process.env.CRAFT_UV,
    })
  }

  if (isDebugMode) {
    mainLog.info('CLI tools configured:', { uvBinary: process.env.CRAFT_UV, binDir, scriptsDir, bundledUvExists })
  }
}

// Register Pi model resolver so llm-connections.ts can resolve Pi models
// without importing @earendil-works/pi-ai (which breaks the Vite renderer build)
registerPiModelResolver((piAuthProvider) =>
  piAuthProvider ? getPiModelsForAuthProvider(piAuthProvider) : getAllPiModels()
)

// Custom URL schemes for deeplinks (e.g., craftagents://auth-complete)
// fork(ADR-0020): vorno:// registered additively alongside frozen craftagents://
// so side-by-side upstream installs get a deterministic Launch Services target.
// Supports multi-instance dev: CRAFT_DEEPLINK_SCHEME env var (craftagents1, craftagents2, etc.)
// replaces the default list with that single scheme.
const DEEPLINK_SCHEMES = process.env.CRAFT_DEEPLINK_SCHEME
  ? [process.env.CRAFT_DEEPLINK_SCHEME]
  : ['craftagents', 'vorno']

let windowManager: WindowManager | null = null
let sessionManager: SessionManager | null = null
let browserPaneManager: BrowserPaneManager | null = null
let oauthFlowStore: OAuthFlowStore | null = null
let moduleSink: EventSink | null = null
let moduleClientResolver: ((webContentsId: number) => string | undefined) | null = null
let craftyController: CraftyController | null = null

// Messaging gateway: the bootstrap handle is created once sessionManager is
// available (inside createHandlerDeps) and populated with the WS publisher
// after bootstrapServer resolves. Both hosts (Electron + standalone) wire
// through createMessagingBootstrap — do not construct MessagingGatewayRegistry
// directly.
let messagingHandle: MessagingBootstrapHandle | null = null
// fork(PLAN-057): per-session tap on the SessionManager event sink (REST route-through).
const sessionEventTap = createSessionEventTap()

// fork(PLAN-012): embedded HTTP trigger-server supervisor + macOS tray. Created
// after bootstrapServer resolves; single source of runtime truth for the server.
let triggerServerSupervisor: TriggerServerSupervisor | null = null
let triggerServerTray: TriggerServerTray | null = null
// fork(PLAN-020): module-level ref so the before-quit hook can dispose the
// WebUI supervisor (constructed block-locally inside the bootstrap scope).
let webUiSupervisorRef: WebUiSupervisor | null = null
// fork(PLAN-014): embedded webhook receiver + dispatcher, disposed on teardown.
let embeddedWebhooks: EmbeddedWebhooks | null = null

// Store pending deep link if app not ready yet (cold start)
let pendingDeepLink: string | null = null

// Set app name early (before app.whenReady) to ensure correct macOS menu bar title
// Supports multi-instance dev: CRAFT_APP_NAME env var (e.g., "Craft Agents [1]")
app.setName(process.env.CRAFT_APP_NAME || PRODUCT_NAME)

// fork(PLAN-024 QA): Electron derives userData — and therefore the
// requestSingleInstanceLock() below — from the bundle's package.json name
// ("@craft-agent/electron"), NOT from app.setName(). A CRAFT_APP_NAME dev
// instance therefore shares the singleton lock with a running packaged app
// and quits before showing a window. Named instances get their own userData
// so the lock (and Chromium profile) are per-instance. Packaged runs
// (CRAFT_APP_NAME unset) are unchanged.
if (process.env.CRAFT_APP_NAME) {
  app.setPath('userData', join(app.getPath('appData'), process.env.CRAFT_APP_NAME))
}

// Register as default protocol client for craftagents:// and vorno:// URLs (ADR-0020)
// This must be done before app.whenReady() on some platforms
for (const scheme of DEEPLINK_SCHEMES) {
  if (process.defaultApp) {
    // Development mode: need to pass the app path
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(scheme, process.execPath, [process.argv[1]])
    }
  } else {
    // Production mode
    app.setAsDefaultProtocolClient(scheme)
  }
}

// Apply network proxy settings early (Node-level only — Electron sessions require app.whenReady)
import { applyConfiguredProxySettings } from './network-proxy'
void applyConfiguredProxySettings()

// Accept self-signed / untrusted certificates when connecting to a user-configured remote server.
// Only bypasses cert validation for the exact CRAFT_SERVER_URL origin — all other connections
// use standard certificate verification. Without this, wss:// to self-signed servers fails with
// ERR_CERT_AUTHORITY_INVALID because Chromium's WebSocket rejects untrusted certs.
//
// Electron's certificate-error always reports URLs with https:// scheme, so we normalize
// wss:// → https:// (and ws:// → http://) to ensure origins compare correctly.
/**
 * Append the host-resolved target line to a Page consent sheet (SUV-0064).
 *
 * A `session` descriptor carries an id, and an id is not something a human
 * recognizes. The host resolved that id to a name inside the workspace that
 * owns the page, and this puts the name next to the exact descriptor rather
 * than in place of it — so the sheet says both "«Quarterly review»" and the id
 * that disambiguates two sessions sharing a title.
 *
 * A no-op for every other kind, which is why both dialogs can call it
 * unconditionally instead of each branching on the descriptor. `name` was
 * sanitized server-side through the same bounded-identity path workspace and
 * page names take; re-cleaning it here with a second, differently-written
 * cleaner is how the two start disagreeing about what is safe.
 */
function withPageGrantTargetLine(
  detail: string,
  target: { id: string; name: string } | undefined,
): string {
  if (!target) return detail
  // PREPENDED, not appended. The descriptor JSON in `detail` carries the pinned
  // message, which may run to the full 1,000-character cap — long enough to
  // push a trailing target line off the visible area of a native sheet, so the
  // one fact the user most needs ("which session am I authorizing this
  // against?") would be the first thing buried. Host-resolved identity leads;
  // the caller-supplied body follows.
  return `${i18n.t('pages.grants.confirm.targetSession', { name: target.name, sessionId: target.id })}\n\n${detail}`
}

function normalizeOriginForCert(urlStr: string): string {
  const u = new URL(urlStr)
  if (u.protocol === 'wss:') u.protocol = 'https:'
  else if (u.protocol === 'ws:') u.protocol = 'http:'
  return u.origin
}

if (process.env.CRAFT_SERVER_URL) {
  let serverOrigin: string | undefined
  try {
    serverOrigin = normalizeOriginForCert(process.env.CRAFT_SERVER_URL)
  } catch {
    // Invalid URL — will fail later during connection, no need to handle here
  }
  if (serverOrigin) {
    app.on('certificate-error', (event, _webContents, url, _error, _certificate, callback) => {
      try {
        if (normalizeOriginForCert(url) === serverOrigin) {
          event.preventDefault()
          callback(true)
          return
        }
      } catch {
        // URL parse failure — fall through to default rejection
      }
      callback(false)
    })
  }
}

// Register thumbnail:// custom protocol for file preview thumbnails in the sidebar.
// Must happen before app.whenReady() — Electron requires early scheme registration.
registerThumbnailScheme()

// Handle deeplink on macOS (when app is already running)
app.on('open-url', (event, url) => {
  event.preventDefault()
  mainLog.info('Received deeplink:', url)

  if (windowManager) {
    handleDeepLink(url, windowManager, moduleSink ?? undefined, moduleClientResolver ?? undefined).catch(err => {
      mainLog.error('Failed to handle deep link:', err)
    })
  } else {
    // App not ready - store for later
    pendingDeepLink = url
  }
})

// Handle deeplink on Windows/Linux (single instance check)
const gotTheLock = app.requestSingleInstanceLock()
if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, commandLine, _workingDirectory) => {
    // Someone tried to run a second instance, we should focus our window.
    // On Windows/Linux, the deeplink is in commandLine
    const url = commandLine.find(arg => DEEPLINK_SCHEMES.some(scheme => arg.startsWith(`${scheme}://`)))
    if (url && windowManager) {
      mainLog.info('Received deeplink from second instance:', url)
      handleDeepLink(url, windowManager, moduleSink ?? undefined, moduleClientResolver ?? undefined).catch(err => {
        mainLog.error('Failed to handle deep link:', err)
      })
    } else if (windowManager) {
      // No deep link - just focus the first window
      const windows = windowManager.getAllWindows()
      if (windows.length > 0) {
        const win = windows[0].window
        if (win.isMinimized()) win.restore()
        win.focus()
      }
    }
  })
}

// Helper to create initial windows on startup
/**
 * fork(PLAN-012): focus an existing app window (or create one for the first
 * workspace) so the tray's "Show Window" / "Remote Access Settings…" items work.
 */
function showMainWindowForTray(): void {
  if (!windowManager) return
  const existing = windowManager.getAllWindows()
  if (existing.length > 0) {
    const win = existing[0].window
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    return
  }
  const firstWorkspace = getWorkspaces()[0]?.id
  if (firstWorkspace) windowManager.focusOrCreateWindow(firstWorkspace)
}

async function createInitialWindows(): Promise<void> {
  if (!windowManager) return

  // Load saved window state
  const savedState = loadWindowState()
  let workspaces = getWorkspaces()

  // If no workspaces exist, create default "My Workspace" on first run
  if (workspaces.length === 0) {
    // Ensure config file exists (addWorkspace requires it)
    if (!loadStoredConfig()) {
      saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
    }
    const defaultPath = join(getDefaultWorkspacesDir(), 'my-workspace')
    addWorkspace({ rootPath: defaultPath, name: 'My Workspace' })
    workspaces = getWorkspaces() // Refresh after creation
    mainLog.info('Created default workspace on first run')
  }

  const validWorkspaceIds = workspaces.map(ws => ws.id)

  if (savedState?.windows.length) {
    // Restore windows from saved state
    let restoredCount = 0

    for (const saved of savedState.windows) {
      // Skip invalid workspaces
      if (!validWorkspaceIds.includes(saved.workspaceId)) continue

      // Restore main window with focused mode if it was saved
      mainLog.info(`Restoring window: workspaceId=${saved.workspaceId}, focused=${saved.focused ?? false}, url=${saved.url ?? 'none'}`)
      const win = windowManager.createWindow({
        workspaceId: saved.workspaceId,
        focused: saved.focused,
        restoreUrl: saved.url,
      })
      win.setBounds(saved.bounds)

      restoredCount++
    }

    if (restoredCount > 0) {
      mainLog.info(`Restored ${restoredCount} window(s) from saved state`)
      return
    }
  }

  // Default: open window for first workspace
  windowManager.createWindow({ workspaceId: workspaces[0].id })
  mainLog.info(`Created window for first workspace: ${workspaces[0].name}`)
}

app.whenReady().then(async () => {
  // Export packaged state as env var so logger.ts (and headless Bun) don't need 'electron'
  process.env.CRAFT_IS_PACKAGED = app.isPackaged ? 'true' : 'false'

  // Register bundled assets root so all seeding functions can find their files
  // (docs, permissions, themes, tool-icons resolve via getBundledAssetsDir)
  setBundledAssetsRoot(__dirname)

  // Initialize backend runtime bootstrapping (Codex vendor root, Claude SDK runtime paths).
  initializeBackendHostRuntime({
    hostRuntime: {
      appRootPath: app.isPackaged ? app.getAppPath() : process.cwd(),
      resourcesPath: process.resourcesPath,
      isPackaged: app.isPackaged,
    },
  })

  // Register PowerShell validator root so it can find the bundled parser script
  // (Windows only: validates PowerShell commands in Explore mode using AST analysis)
  setPowerShellValidatorRoot(join(__dirname, 'resources'))

  // Initialize bundled docs
  initializeDocs()

  // Initialize bundled release notes
  initializeReleaseNotes()

  // Ensure default permissions file exists (copies bundled default.json on first run)
  ensureDefaultPermissions()

  // Seed tool icons to ~/.craft-agent/tool-icons/ (copies bundled SVGs on first run)
  ensureToolIcons()

  // Seed preset themes to ~/.craft-agent/themes/ (copies bundled theme JSONs on first run)
  ensurePresetThemes()

  // Register thumbnail:// protocol handler (scheme was registered earlier, before app.whenReady)
  registerThumbnailHandler()

  // Re-apply proxy settings now that Electron sessions are available
  // (first call before app.whenReady only configured Node-level proxy)
  await applyConfiguredProxySettings()

  // Note: electron-updater handles pending updates internally via autoInstallOnAppQuit

  // Application menu is created after windowManager initialization (see below)

  // Set dock icon on macOS (required for dev mode, bundled apps use Info.plist)
  if (process.platform === 'darwin' && app.dock) {
    // In packaged app, resources are at dist/resources/ (same level as __dirname)
    // In dev, resources are at ../resources/ (sibling of dist/)
    const dockIconPath = [
      join(__dirname, 'resources/icon.png'),
      join(__dirname, '../resources/icon.png'),
    ].find(p => existsSync(p))

    if (dockIconPath) {
      app.dock.setIcon(dockIconPath)
      // Initialize badge icon for canvas-based badge overlay
      initBadgeIcon(dockIconPath)
    }

    // Multi-instance dev: show instance number badge on dock icon
    // CRAFT_INSTANCE_NUMBER is set by detect-instance.sh for numbered folders
    const instanceNum = process.env.CRAFT_INSTANCE_NUMBER
    if (instanceNum) {
      const num = parseInt(instanceNum, 10)
      if (!isNaN(num) && num > 0) {
        initInstanceBadge(num)
      }
    }
  }

  try {
    // Initialize window manager
    windowManager = new WindowManager()
    const windows = windowManager
    registerDefaultZoomIpc(() => windows.getAllWindows().map(managed => managed.window))

    // Create the application menu (needs windowManager for New Window action)
    createApplicationMenu(windowManager)

    // When CRAFT_SERVER_URL is set, this Electron instance is a thin client —
    // it only creates windows whose preload connects to the remote server.
    // Skip server-side initialization (SessionManager, model refresh, platform injection).
    const isClientOnly = !!process.env.CRAFT_SERVER_URL
    const isHeadless = !!process.env.CRAFT_HEADLESS

    if (isClientOnly) {
      mainLog.info(`Client-only mode: CRAFT_SERVER_URL=${process.env.CRAFT_SERVER_URL} (server initialization skipped)`)
    }

    // Initialize notification service (always — triggered by server push events)
    initNotificationService(windowManager)

    // Initialize browser pane manager (always — even in headless, for deps wiring)
    browserPaneManager = new BrowserPaneManager()
    browserPaneManager.setWindowManager(windowManager)
    browserPaneManager.registerToolbarIpc()
    browserPaneManager.registerCapabilityIpc()
    // fork(PLAN-047, SUV-0044): idle TTL reaper for hidden session-created
    // browser windows. TTL resolved live per sweep tick (workspace config →
    // global workspaceDefaults → 60), same precedence as idleAgentTtlMinutes.
    browserPaneManager.startIdleReaper((workspaceId) => {
      const rootPath = workspaceId
        ? getWorkspaces().find((w) => w.id === workspaceId)?.rootPath
        : undefined
      const wsDefaults = rootPath ? loadWorkspaceConfig(rootPath)?.defaults : undefined
      const ttl = wsDefaults?.idleBrowserTtlMinutes
        ?? loadConfigDefaults().workspaceDefaults.idleBrowserTtlMinutes
        ?? 60
      // config.json is user-editable and read through a type assertion — a
      // malformed value must degrade to the default, never reach the reaper.
      return Number.isInteger(ttl) && ttl >= 0 && ttl <= 10080 ? ttl : 60
    })

    // Build real PlatformServices from Electron APIs
    const platform: PlatformServices = createElectronPlatform({
      app,
      nativeImage,
      shell,
      nativeTheme,
      logger: log,
      isDebugMode,
      getLogFilePath,
      captureError: (err) => Sentry.captureException(err),
    })

    // Bootstrap IPC handlers — preload uses sendSync for window-local details
    ipcMain.on('__get-web-contents-id', (e) => {
      e.returnValue = e.sender.id
    })
    ipcMain.on('__get-workspace-id', (e) => {
      // The Crafty window isn't a managed window; its controller names its target workspace.
      e.returnValue = windowManager?.getWorkspaceForWindow(e.sender.id)
        ?? craftyController?.workspaceForWebContents(e.sender.id)
        ?? ''
    })

    // Transport diagnostics bridge — preload reports remote WS connection state changes
    // so failures are visible in terminal/main.log (not only renderer console).
    ipcMain.on('__transport:status', (_event, payload: unknown) => {
      if (!payload || typeof payload !== 'object') return
      const p = payload as {
        level?: 'info' | 'warn' | 'error'
        message?: string
        status?: string
        attempt?: number
        nextRetryInMs?: number
        error?: unknown
        close?: unknown
        url?: string
      }

      const level = p.level ?? 'info'
      const message = p.message ?? '[transport] status update'
      const context = {
        status: p.status,
        attempt: p.attempt,
        nextRetryInMs: p.nextRetryInMs,
        error: p.error,
        close: p.close,
        url: p.url,
      }

      if (level === 'error') {
        mainLog.error(message, context)
      } else if (level === 'warn') {
        mainLog.warn(message, context)
      } else {
        mainLog.info(message, context)
      }
    })

    // Dialog bridge — preload capability handlers use ipcRenderer.invoke to
    // call main-process-only dialog APIs (dialog, BrowserWindow).
    ipcMain.handle('__dialog:showMessageBox', async (event, spec) => {
      const win = BrowserWindow.fromWebContents(event.sender)
        || BrowserWindow.getFocusedWindow()
        || BrowserWindow.getAllWindows()[0]
      const result = await dialog.showMessageBox(win, spec)
      return { response: result.response }
    })
    ipcMain.handle('__dialog:showOpenDialog', async (event, spec) => {
      const win = BrowserWindow.fromWebContents(event.sender)
        || BrowserWindow.getFocusedWindow()
        || BrowserWindow.getAllWindows()[0]
      const result = await dialog.showOpenDialog(win, spec)
      return { canceled: result.canceled, filePaths: result.filePaths }
    })

    if (!isClientOnly) {
      // Restore persisted Git Bash path on Windows (must happen before any SDK subprocess spawn)
      if (process.platform === 'win32') {
        const { getGitBashPath, clearGitBashPath } = await import('@craft-agent/shared/config')
        const gitBashPath = getGitBashPath()
        if (gitBashPath) {
          const validation = await validateGitBashPath(gitBashPath)
          if (validation.valid) {
            process.env.CLAUDE_CODE_GIT_BASH_PATH = validation.path
          } else {
            clearGitBashPath()
            delete process.env.CLAUDE_CODE_GIT_BASH_PATH
            mainLog.warn(`Cleared invalid persisted Git Bash path: ${gitBashPath}`)
          }
        }
      }

      // Check for VC++ Redistributable on Windows (required by onnxruntime / markitdown).
      // Without it, document conversion tools (PDF, PPTX, DOCX, XLSX) crash with DLL errors.
      // Sets env var so renderer can show an actionable toast with install button.
      if (process.platform === 'win32') {
        const vcCheck = checkVCRedistInstalled()
        if (!vcCheck.installed) {
          mainLog.warn('[vcredist]', vcCheck.message)
          process.env.CRAFT_VCREDIST_MISSING = '1'
          if (vcCheck.downloadUrl) {
            process.env.CRAFT_VCREDIST_URL = vcCheck.downloadUrl
          }
        } else if (isDebugMode) {
          mainLog.info('[vcredist]', vcCheck.message)
        }
      }

      // Pre-import power manager (async import needed for applyPlatformToSubsystems)
      const { onSessionStarted, onSessionStopped } = await import('./power-manager')

      // Client ID tracking for Electron IPC bridge (webContentsId → clientId).
      // This is routing metadata only: Page grant authority comes from
      // ipcMain's event.sender, never this client-asserted transport mapping.
      const clientMap = new Map<number, string>()
      const resolveClientId = (wcId: number) => clientMap.get(wcId)
      let pageGrantHostRequest: PageGrantHostRequest | undefined
      let pageActivationHostRequest: PageActivationHostRequest | undefined

      // ---------------------------------------------------------------------
      // Page grant render generations.
      //
      // A webContents id outlives the document inside it: a reload, a main-frame
      // navigation, or a renderer crash-and-recover keeps the same id and the
      // same workspace mapping, and lease release is renderer-owned so a
      // renderer that dies before cleanup leaves its lease active. Window
      // identity alone therefore cannot tell a replacement renderer from the
      // one that opened a consent prompt — the approval a user gave to the
      // previous document would persist for the new one.
      //
      // The generation is main-process-observed state, never an argument: it is
      // stamped onto the requester at the IPC hop and compared exactly before
      // the prompt and again before persistence, so consent dies with the
      // document that asked for it.
      // ---------------------------------------------------------------------
      let invalidatePageGrantRequester: ((requester: RenderIdentity) => void) | undefined
      const renderGenerations = createRenderGenerationTracker(
        (retired) => invalidatePageGrantRequester?.(retired),
      )

      // ---------------------------------------------------------------------
      // Page action user gestures (ADR-0033 §3).
      //
      // The activation experiment recorded in roadmap/evidence/SUV-0065 ruled
      // out every renderer-visible signal: parent `navigator.userActivation`
      // reads true for a click anywhere in the window, and `input-event`
      // carries no frame identity. So the main process keeps its own record of
      // the last activating gesture per render, and SPENDS it when it mints a
      // ticket — that consumption is what makes "one privileged action per
      // click" a property of the code rather than a hope about the renderer.
      // ---------------------------------------------------------------------
      const pageUserGestures = createUserGestureTracker(renderGenerations)
      // Observation must be in place before the click, which rules out doing it
      // lazily at the IPC hop. Top-level windows only: a `webview` or embedded
      // view has no workspace mapping, so a gesture recorded for one could
      // never be spent anyway and tracking it would just be listeners.
      app.on('web-contents-created', (_event, contents) => {
        if (contents.getType() !== 'window') return
        pageUserGestures.observe(contents as never)
      })

      // Read embedded server config (Server settings page)
      const { getServerConfig } = await import('@craft-agent/shared/config')
      const embeddedServerConfig = getServerConfig()
      const serverModeEnabled = embeddedServerConfig.enabled && !isClientOnly

      // Derive host/port/token from server config (or env overrides)
      const serverToken = serverModeEnabled && embeddedServerConfig.token
        ? embeddedServerConfig.token
        : randomUUID()
      const rpcHost = process.env.CRAFT_RPC_HOST
        ?? (serverModeEnabled ? '0.0.0.0' : '127.0.0.1')
      const rpcPort = process.env.CRAFT_RPC_PORT
        ? parseInt(process.env.CRAFT_RPC_PORT, 10)
        : (serverModeEnabled ? embeddedServerConfig.port : 0)

      // Load TLS certificates if configured
      let tls: import('@craft-agent/server-core/transport').WsRpcTlsOptions | undefined
      if (serverModeEnabled && embeddedServerConfig.tlsCertPath && embeddedServerConfig.tlsKeyPath) {
        try {
          tls = {
            cert: readFileSync(embeddedServerConfig.tlsCertPath),
            key: readFileSync(embeddedServerConfig.tlsKeyPath),
          }
          mainLog.info('[server-mode] TLS enabled')
        } catch (err) {
          mainLog.error('[server-mode] Failed to load TLS certificates:', err)
        }
      }

      if (serverModeEnabled) {
        mainLog.info(`[server-mode] Enabled — binding ${rpcHost}:${rpcPort}${tls ? ' (TLS)' : ''}`)
      }

      // fork(PLAN-020): late-bound ref — the WebUI supervisor is constructed
      // after bootstrap (it needs the live RPC endpoint), but the WS-upgrade
      // cookie validator is wired below.
      let webUiSupervisor: WebUiSupervisor | undefined

      // Bootstrap the WS RPC server via shared bootstrap function.
      const instance = await bootstrapServer<SessionManager, HandlerDeps>({
        serverToken,
        rpcHost,
        rpcPort,
        tls,
        // fork(PLAN-020): browser WebUI authenticates its WS-RPC upgrade via the session cookie
        validateSessionCookie: (cookie) => webUiSupervisor?.validateSessionCookie(cookie) ?? Promise.resolve(false),
        bundledAssetsRoot: __dirname,
        serverId: 'local',
        serverVersion: app.getVersion(),
        platformFactory: () => platform,
        applyPlatformToSubsystems: (p) => {
          setFetcherPlatform(p)
          setSessionPlatform(p)
          setSessionRuntimeHooks({
            updateBadgeCount,
            onSessionStarted,
            onSessionStopped,
            captureException: (error, context) => {
              Sentry.captureException(error instanceof Error ? error : new Error(String(error)), {
                tags: {
                  ...(context?.errorSource ? { errorSource: context.errorSource } : {}),
                  ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
                },
              })
            },
          })
          setSearchPlatform(p)
          setImageProcessor(p.imageProcessor)
        },
        createSessionManager: () => {
          const sm = new SessionManager()
          sm.setBrowserPaneManager(browserPaneManager!)
          // Page preview posters: offscreen capture is Electron-main-only. On
          // capture, nudge the watcher so the pages:changed push carries the
          // fresh thumbnail pointer to open grids.
          const pageThumbnailer = new PageThumbnailer({
            log: (m) => mainLog.info(m),
            onCaptured: ({ workspaceRootPath, slug }) => {
              sm.notifyConfigFileChange(workspaceRootPath, `pages/${slug}/page.json`)
            },
          })
          sm.setPageThumbnailer((req) => pageThumbnailer.enqueue(req))
          return sm
        },
        bindRpcServer: (sm, server) => sm.setRpcServer(server),
        createHandlerDeps: ({ sessionManager: sm, platform: p, oauthFlowStore: ofs }) => {
          // The messaging handle is built here because it needs sessionManager.
          // The WS publisher is attached after bootstrapServer resolves (via
          // handle.setPublisher) because wsServer isn't available yet.
          messagingHandle = createMessagingBootstrap({
            sessionManager: sm,
            credentialManager: getCredentialManager(),
            getMessagingDir: (wsId: string) =>
              join(CONFIG_DIR_RESOLUTION.dir, 'workspaces', wsId, 'messaging'),
            getLegacyMessagingDir: (wsId: string) => {
              const ws = getWorkspaces().find((w) => w.id === wsId)
              return ws ? join(ws.rootPath, 'messaging') : undefined
            },
            // Route messaging diagnostics through the dedicated messaging log
            // at {CONFIG_DIR}/logs/messaging-gateway.log.
            logger: messagingGatewayLog,
            // WhatsApp worker runs under Electron's embedded Node via
            // ELECTRON_RUN_AS_NODE (WhatsAppAdapter defaults nodeBin to
            // process.execPath). In dev we resolve worker.cjs from the
            // monorepo; in packaged builds it's shipped via extraResources
            // (see apps/electron/electron-builder.yml).
            whatsapp: {
              workerEntry: app.isPackaged
                ? join(process.resourcesPath, 'messaging-whatsapp-worker', 'worker.cjs')
                : join(process.cwd(), 'packages', 'messaging-whatsapp-worker', 'dist', 'worker.cjs'),
              pairingMode: 'qr',
            },
          })
          return {
            sessionManager: sm,
            platform: p,
            windowManager: windowManager ?? undefined,
            browserPaneManager: browserPaneManager ?? undefined,
            oauthFlowStore: ofs,
            messagingRegistry: messagingHandle.registry,
            // Native Electron chrome is the only currently trusted Page grant
            // consent surface. The IPC handler below derives this requester
            // from event.sender; transport envelope fields never enter here.
            isPageGrantRequesterCurrent: isHeadless ? undefined : (requester, workspaceId) =>
              isRequesterCurrent(windowManager ?? undefined, renderGenerations, requester, workspaceId),
            registerPageGrantHostRequest: isHeadless ? undefined : (request) => {
              pageGrantHostRequest = request
            },
            // Headless has no window to observe a gesture in, so it registers
            // nothing and every mutating Page action there is refused for want
            // of a ticket. That is the intended direction of failure.
            registerPageActivationHostRequest: isHeadless ? undefined : (request) => {
              pageActivationHostRequest = request
            },
            registerPageGrantInvalidator: isHeadless ? undefined : (invalidate) => {
              invalidatePageGrantRequester = invalidate
            },
            confirmPageGrant: isHeadless ? undefined : async (requester, spec, signal) => {
              const win = windowManager?.getWindowByWebContentsId(requester.webContentsId)
              if (
                !win || win.isDestroyed() || signal.aborted ||
                !renderGenerations.isCurrent(requester)
              ) return false
              // Render the exact descriptor as escaped structured data. Never
              // concatenate page-authored fields: spaces and controls in script
              // args/path/tool names must remain visible and unambiguous.
              const action = formatPageGrantDescriptor(spec.action)
              // The host, rather than the requesting transport client, renders
              // every security-relevant identity and descriptor.
              //
              // `win` is both the trusted parent and the reason `signal` works:
              // Electron only honours an abort for a message box shown AS A
              // SHEET, i.e. one with a parent window. Detaching this dialog
              // (or parenting it to the focused window) would make the host's
              // timeout unenforceable — the modal would outlive its request.
              return (await dialog.showMessageBox(win, {
                // `session` joins `script` on the warning face. Both reach past
                // the page's own data — one runs a host command, the other
                // writes into a live session — and the visual weight of the
                // sheet is the only part of this dialog a user reads instantly.
                type: spec.action.kind === 'script' || spec.action.kind === 'session' ? 'warning' : 'question',
                title: i18n.t('pages.grants.confirm.title'),
                message: i18n.t('pages.grants.confirm.message', { page: spec.page.name, workspace: spec.workspace.name, action }),
                detail: withPageGrantTargetLine(
                  i18n.t('pages.grants.confirm.detail', {
                    workspace: spec.workspace.name,
                    workspaceId: spec.workspace.id,
                    page: spec.page.name,
                    pageSlug: spec.page.slug,
                    action,
                    pageMessage: spec.pageMessage ?? i18n.t('pages.grants.confirm.noPageMessage'),
                  }),
                  spec.targetSession,
                ),
                buttons: [i18n.t('pages.grants.confirm.deny'), i18n.t('pages.grants.confirm.approve')],
                defaultId: 0,
                cancelId: 0,
                signal,
              })).response === 1
            },
            // First use of a script grant on a render: a separate question
            // from "may this page ever do X", so it gets its own chrome rather
            // than reusing the grant dialog's copy. Same sheet-parenting rule —
            // without a parent window Electron ignores `signal` and the host's
            // timeout becomes unenforceable.
            confirmPageAction: isHeadless ? undefined : async (requester, spec, signal) => {
              const win = windowManager?.getWindowByWebContentsId(requester.webContentsId)
              if (
                !win || win.isDestroyed() || signal.aborted ||
                !renderGenerations.isCurrent(requester)
              ) return false
              const action = formatPageGrantDescriptor(spec.action)
              return (await dialog.showMessageBox(win, {
                type: 'warning',
                title: i18n.t('pages.actions.confirm.title'),
                message: i18n.t('pages.actions.confirm.message', { page: spec.page.name, workspace: spec.workspace.name }),
                detail: withPageGrantTargetLine(
                  i18n.t('pages.actions.confirm.detail', {
                    workspace: spec.workspace.name,
                    page: spec.page.name,
                    pageSlug: spec.page.slug,
                    action,
                  }),
                  spec.targetSession,
                ),
                buttons: [i18n.t('pages.actions.confirm.cancel'), i18n.t('pages.actions.confirm.run')],
                defaultId: 0,
                cancelId: 0,
                signal,
              })).response === 1
            },
            confirmForgetPagePublication: isHeadless ? undefined : async ({ workspaceName, pageSlug, reason, alreadyRevoked, signal }) => {
              // Forget recovery has no render-bound requester; on macOS it must
              // still use an existing trusted parent for AbortSignal to dismiss it.
              const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
              if (!parent || parent.isDestroyed()) return false
              const result = await dialog.showMessageBox(parent, {
                type: 'warning', title: i18n.t('pages.share.forgetLocalTitle'),
                message: `${i18n.t('pages.share.forgetLocalTitle')}: “${pageSlug}” (${workspaceName})`,
                // Consent has to describe what is actually being given up, or it
                // is consent to the wrong thing. Both facts feed the choice:
                // whether the key exists to be discarded, and whether the copy is
                // already offline. See page-forget-consent.ts for the table.
                detail: i18n.t(forgetPublicationDetailKey(reason, alreadyRevoked)),
                buttons: [i18n.t('pages.share.cancel'), i18n.t('pages.share.forgetLocalButton')],
                defaultId: 0, cancelId: 0, noLink: true, signal,
              })
              return result.response === 1
            },
          }
        },
        // Headless: register only core handlers (no GUI handlers for browser, settings, etc.)
        // GUI: register all handlers (core + GUI)
        registerAllRpcHandlers: isHeadless
          ? (server, deps, serverCtx) => registerCoreRpcHandlers(server, deps, serverCtx)
          : registerAllRpcHandlers,
        setSessionEventSink: (sm, sink) => sm.setEventSink(sink),
        initializeSessionManager: (sm) => sm.initialize(),
        initModelRefreshService: () => initModelRefreshService(async (slug: string) => {
          const { getCredentialManager } = await import('@craft-agent/shared/credentials')
          const manager = getCredentialManager()
          const [apiKey, oauth] = await Promise.all([
            manager.getLlmApiKey(slug).catch(() => null),
            manager.getLlmOAuth(slug).catch(() => null),
          ])
          return {
            apiKey: apiKey ?? undefined,
            oauthAccessToken: oauth?.accessToken,
            oauthRefreshToken: oauth?.refreshToken,
            oauthIdToken: oauth?.idToken,
          }
        }),
        onClientConnected: ({ clientId, webContentsId }) => {
          if (webContentsId != null) clientMap.set(webContentsId, clientId)
        },
        cleanupClientResources: (clientId) => {
          for (const [wcId, cId] of clientMap) {
            if (cId === clientId) { clientMap.delete(wcId); break }
          }
          cleanupRpcClientResources(clientId)
        },
      })

      // Capture module-level references for before-quit cleanup and deep-link handlers
      sessionManager = instance.sessionManager
      oauthFlowStore = instance.oauthFlowStore
      moduleSink = instance.wsServer.push.bind(instance.wsServer)
      moduleClientResolver = resolveClientId

      // -----------------------------------------------------------------------
      // Messaging Gateway — attach the WS publisher, init local workspaces,
      // install the fan-out event sink. The handle was created inside
      // createHandlerDeps so the registry could be wired into HandlerDeps.
      // -----------------------------------------------------------------------
      try {
        if (!messagingHandle) {
          throw new Error('Messaging handle was not constructed in createHandlerDeps')
        }

        messagingHandle.setPublisher(instance.wsServer.push.bind(instance.wsServer))

        // Skip remote-owned workspaces — messaging runs on the remote server.
        const localWorkspaceIds = getWorkspaces()
          .filter((ws) => !ws.remoteServer)
          .map((ws) => ws.id)
        await messagingHandle.initializeWorkspaces(localWorkspaceIds)

        // Compose fan-out event sink: RPC push + messaging gateway dispatch.
        // Always install — this lets workspaces enable messaging at runtime
        // without a process restart.
        const baseSink = instance.wsServer.push.bind(instance.wsServer)
        instance.sessionManager.setEventSink(sessionEventTap.wrapSink(messagingHandle.wrapSink(baseSink))) // fork(PLAN-057)
        if (messagingHandle.registry.size > 0) {
          mainLog.info(`[messaging] Fan-out sink active for ${messagingHandle.registry.size} workspace(s)`)
        }
      } catch (err) {
        mainLog.error('[messaging] Gateway initialization failed:', err)
      }

      // IPC handlers — preload uses sendSync to get WS connection details

      // Consent is privileged main-process IPC. Do not accept workspace, window,
      // or render identity from preload: all three come from event.sender and
      // main-process state, so a renderer cannot name the workspace a trusted
      // prompt targets nor claim to be a document that has been replaced.
      ipcMain.handle('__pages:request-grant', async (event, pageSlug: unknown, input: unknown, leaseId: unknown) =>
        handlePageGrantIpc({
          getWorkspaceForWindow: (wcId) => windowManager?.getWorkspaceForWindow(wcId),
          tracker: renderGenerations,
          request: pageGrantHostRequest,
        }, event.sender, pageSlug, input, leaseId))

      // Activation is privileged main-process IPC for the same reasons as
      // consent, plus one of its own: the gesture that justifies a ticket is
      // observed HERE. A renderer cannot assert it and a transport client
      // cannot reach this channel at all, so there is deliberately no RPC
      // equivalent — the WebUI simply cannot mint, and its mutating actions
      // are refused rather than silently downgraded.
      ipcMain.handle('__pages:request-activation', async (event, pageSlug: unknown, request: unknown) =>
        handlePageActivationIpc({
          getWorkspaceForWindow: (wcId) => windowManager?.getWorkspaceForWindow(wcId),
          tracker: renderGenerations,
          gestures: pageUserGestures,
          request: pageActivationHostRequest,
        }, event.sender, pageSlug, request))

      // Remove workspace from config (cleanup stale entries)
      ipcMain.handle('workspace:remove', async (_event, workspaceId: string) => {
        const { removeWorkspace: remove } = await import('@craft-agent/shared/config')
        return remove(workspaceId)
      })

      // Cross-server RPC — invoke a channel on an arbitrary remote server
      ipcMain.handle('server:invokeOnServer', async (_event, url: string, token: string, channel: string, ...args: unknown[]) => {
        const { connectToRemote } = await import('./handlers/workspace')
        const { client, error } = await connectToRemote(url, token)
        if (!client) throw new Error(error ?? 'Connection failed')
        try {
          return await client.invoke(channel, ...args)
        } finally {
          client.destroy()
        }
      })

      // Transfer session to another workspace — orchestrated in main process so
      // bundles can be moved directly between owning servers. Every connection is
      // outbound from this process: remote sources/targets are reached over WS,
      // a local target imports in-process on the embedded server — the local
      // machine never needs to accept an inbound connection.
      ipcMain.handle('session:transferToWorkspace', async (_event, sessionId: string, targetWorkspaceId: string, sessionIndex?: number, sessionCount?: number) => {
        const idx = sessionIndex ?? 0
        const count = sessionCount ?? 1
        const { getWorkspaceByNameOrId } = await import('@craft-agent/shared/config')
        const { connectToRemote } = await import('./handlers/workspace')
        const { CHUNKED_TRANSFER_THRESHOLD, getChunkCount, invokeChunked, prepareChunkedPayload } = await import('./chunked-rpc')

        // The pull side (sessions:export) returns the whole bundle as a single
        // unchunked response frame — up to MAX_BUNDLE_SIZE_BYTES over WAN — so
        // the 30s default request timeout is not enough for transfer clients.
        const TRANSFER_REQUEST_TIMEOUT_MS = 120_000

        const targetWorkspace = getWorkspaceByNameOrId(targetWorkspaceId)
        if (!targetWorkspace) throw new Error(`Workspace ${targetWorkspaceId} not found`)
        if (!sessionManager) throw new Error('Session manager not initialized')

        const sourceWorkspaceLocalId = windowManager?.getWorkspaceForWindow(_event.sender.id)
        if (!sourceWorkspaceLocalId) throw new Error('Unable to resolve source workspace for transfer')

        const sourceWorkspace = getWorkspaceByNameOrId(sourceWorkspaceLocalId)
        if (!sourceWorkspace) throw new Error(`Source workspace ${sourceWorkspaceLocalId} not found`)

        let bundle: any = null

        if (sourceWorkspace.remoteServer) {
          const { url: sourceUrl, token: sourceToken, remoteWorkspaceId: sourceRemoteWorkspaceId } = sourceWorkspace.remoteServer
          console.log(`[Transfer] Exporting remote-owned session ${sessionId} from workspace ${sourceRemoteWorkspaceId}...`)
          const { client: sourceClient, error: sourceError } = await connectToRemote(sourceUrl, sourceToken, sourceRemoteWorkspaceId, { requestTimeout: TRANSFER_REQUEST_TIMEOUT_MS })
          if (!sourceClient) throw new Error(sourceError ?? 'Connection failed to source remote server')

          try {
            bundle = await sourceClient.invoke('sessions:export', sessionId)
            if (!bundle) throw new Error(`Failed to export session ${sessionId}`)

            try {
              console.log('[Transfer] Generating conversation summary on source server...')
              const transferPayload = await sourceClient.invoke('sessions:exportRemoteTransfer', sessionId)
              if (transferPayload?.summary && bundle.session?.header) {
                ;(bundle.session.header as any).transferredSessionSummary = transferPayload.summary
                ;(bundle.session.header as any).transferredSessionSummaryApplied = false
                console.log(`[Transfer] Summary generated: ${transferPayload.summary.length} chars`)
              }
            } catch (err) {
              console.warn('[Transfer] Source-server summary generation failed:', err)
            }
          } finally {
            sourceClient.destroy()
          }
        } else {
          console.log(`[Transfer] Exporting local-owned session ${sessionId} from workspace ${sourceWorkspace.id}...`)
          bundle = await sessionManager.exportSession(sessionId, sourceWorkspace.id)
          if (!bundle) throw new Error(`Failed to export session ${sessionId}`)

          try {
            console.log('[Transfer] Generating conversation summary...')
            const transferPayload = await sessionManager.exportRemoteSessionTransfer(sessionId, sourceWorkspace.id)
            if (transferPayload?.summary && bundle.session?.header) {
              ;(bundle.session.header as any).transferredSessionSummary = transferPayload.summary
              ;(bundle.session.header as any).transferredSessionSummaryApplied = false
              console.log(`[Transfer] Summary generated: ${transferPayload.summary.length} chars`)
            }
          } catch (err) {
            console.warn('[Transfer] Summary generation failed:', err)
          }
        }

        console.log(`[Transfer] Export complete: ${bundle.session?.messages?.length ?? 0} messages, ${bundle.files?.length ?? 0} files`)

        const emitProgress = (chunkSent: number, chunkTotal: number) => {
          try { _event.sender.send('transfer:progress', { sessionIndex: idx, sessionCount: count, chunkSent, chunkTotal }) } catch { /* renderer may be gone */ }
        }

        if (!targetWorkspace.remoteServer) {
          // Local target — import in-process on the embedded server. Same method
          // the sessions:import RPC handler runs on a remote target, so the
          // result shape matches the remote path.
          console.log(`[Transfer] Target workspace ${targetWorkspace.id} is local → importing in-process`)
          emitProgress(0, 1)
          const result = await sessionManager.importSession(targetWorkspace.id, bundle, 'fork')
          emitProgress(1, 1)
          return result
        }

        const { url, token, remoteWorkspaceId } = targetWorkspace.remoteServer
        console.log(`[Transfer] Connecting to target remote server: ${url}`)
        const { client, error } = await connectToRemote(url, token, remoteWorkspaceId, { requestTimeout: TRANSFER_REQUEST_TIMEOUT_MS })
        if (!client) throw new Error(error ?? 'Connection failed to target remote server')
        console.log('[Transfer] Connected to target remote server')

        try {
          const preparedBundle = prepareChunkedPayload(bundle)
          const payloadSize = preparedBundle.bytes.length
          const payloadMB = (payloadSize / (1024 * 1024)).toFixed(1)

          if (payloadSize < CHUNKED_TRANSFER_THRESHOLD) {
            console.log(`[Transfer] Bundle size: ${payloadMB}MB (< 5MB threshold) → using direct RPC`)
            emitProgress(0, 1)
            const result = await client.invoke('sessions:import', remoteWorkspaceId, bundle, 'fork')
            emitProgress(1, 1)
            return result
          }

          const chunkCount = getChunkCount(payloadSize)
          console.log(`[Transfer] Bundle size: ${payloadMB}MB (>= 5MB threshold) → using chunked transfer (${chunkCount} chunks)`)
          return await invokeChunked(
            client,
            'sessions:import',
            [remoteWorkspaceId, bundle, 'fork'],
            1,
            emitProgress,
            preparedBundle,
          )
        } finally {
          client.destroy()
        }
      })

      // App relaunch (for server config changes — NOT an update install)
      ipcMain.handle('app:relaunch', () => {
        app.relaunch()
        app.exit(0)
      })

      // Language change: sync from renderer to main process, persist, and rebuild native menu.
      // Persistence here is what lets the next app launch hydrate main's i18n correctly —
      // see the `getPersistedUiLanguage()` block at the top of this file.
      ipcMain.handle('i18n:changeLanguage', async (_event, lang: unknown) => {
        const previousResolved = i18n.resolvedLanguage ?? null
        if (typeof lang !== 'string' || !SUPPORTED_LANGUAGE_CODES.includes(lang as LanguageCode)) {
          // Defense-in-depth: renderer guarantees a supported code, but if a renegade
          // caller hands us garbage we drop it silently rather than poison i18n state.
          mainLog.warn('[i18n] changeLanguage IPC rejected — unsupported code', {
            incoming: lang,
            previousResolved,
          })
          return
        }
        const code = lang as LanguageCode
        await i18n.changeLanguage(code)
        setPersistedUiLanguage(code)
        mainLog.info('[i18n] changeLanguage IPC applied', {
          incoming: code,
          previousResolved,
          newResolved: i18n.resolvedLanguage ?? null,
        })
        const { rebuildMenu } = await import('./menu')
        await rebuildMenu()
      })

      ipcMain.on('__get-ws-port', (e) => {
        e.returnValue = instance.port
      })
      ipcMain.on('__get-ws-token', (e) => {
        e.returnValue = instance.token
      })
      ipcMain.on('__get-workspace-remote-config', (e) => {
        // As for __get-workspace-id: the Crafty window isn't a managed window, its controller names
        // its workspace, so its preload connects to a remote workspace's server like a main window's
        const wsId = windowManager?.getWorkspaceForWindow(e.sender.id)
          || craftyController?.workspaceForWebContents(e.sender.id)
        if (!wsId) { e.returnValue = null; return }
        const ws = getWorkspaceByNameOrId(wsId)
        e.returnValue = ws?.remoteServer ?? null
      })

      // Server config RPC handlers (LOCAL_ONLY — Electron-specific)
      const runningServerState = {
        host: rpcHost,
        port: instance.port,
        tls: !!tls,
        token: serverToken,
        enabled: serverModeEnabled,
      }

      instance.wsServer.handle(RPC_CHANNELS.settings.GET_SERVER_CONFIG, async () => {
        const { getServerConfig: getConfig } = await import('@craft-agent/shared/config')
        return getConfig()
      })

      instance.wsServer.handle(RPC_CHANNELS.settings.SET_SERVER_CONFIG, async (_ctx: unknown, config: unknown) => {
        const { setServerConfig: setConfig } = await import('@craft-agent/shared/config')
        const cfg = config as import('@craft-agent/shared/config/server-config').ServerConfig
        // Validate port range
        if (cfg.port < 1024 || cfg.port > 65535) {
          throw new Error(`Port must be between 1024 and 65535, got ${cfg.port}`)
        }
        // Validate cert/key files exist if provided
        if (cfg.tlsCertPath && !existsSync(cfg.tlsCertPath)) {
          throw new Error(`Certificate file not found: ${cfg.tlsCertPath}`)
        }
        if (cfg.tlsKeyPath && !existsSync(cfg.tlsKeyPath)) {
          throw new Error(`Private key file not found: ${cfg.tlsKeyPath}`)
        }
        setConfig(cfg)
      })

      instance.wsServer.handle(RPC_CHANNELS.settings.GET_SERVER_STATUS, async () => {
        const { getServerConfig: getConfig } = await import('@craft-agent/shared/config')
        const saved = getConfig()
        const protocol = runningServerState.tls ? 'wss' : 'ws'

        // Determine display host (LAN IP if bound to 0.0.0.0)
        let displayHost = runningServerState.host
        if (displayHost === '0.0.0.0' || displayHost === '::') {
          const os = await import('os')
          const nets = os.networkInterfaces()
          for (const name of Object.keys(nets)) {
            for (const net of nets[name] ?? []) {
              if (net.family === 'IPv4' && !net.internal) {
                displayHost = net.address
                break
              }
            }
            if (displayHost !== '0.0.0.0' && displayHost !== '::') break
          }
        }

        // Only compare port/tls/token when at least one side has server mode enabled.
        // When both are disabled, the running port is random — comparing it to the
        // saved default (9100) would always produce a false "restart required" banner.
        const needsRestart = saved.enabled !== runningServerState.enabled
          || ((saved.enabled || runningServerState.enabled) && (
            saved.port !== runningServerState.port
            || (!!saved.tlsCertPath) !== runningServerState.tls
            || (saved.token ?? '') !== runningServerState.token
          ))

        return {
          running: true,
          host: runningServerState.host,
          port: runningServerState.port,
          tls: runningServerState.tls,
          url: `${protocol}://${displayHost}:${runningServerState.port}`,
          token: runningServerState.token,
          needsRestart,
          insecureWarning: isInsecureBind,
        }
      })

      // TLS enforcement — warn when server mode binds to a network address without TLS
      // Mirrors the hard guard in packages/server/src/index.ts but warns instead of blocking,
      // since the user explicitly enabled server mode via UI (may be on a trusted LAN).
      const isInsecureBind = serverModeEnabled && !tls
        && !['127.0.0.1', 'localhost', '::1'].includes(rpcHost)
      if (isInsecureBind) {
        mainLog.warn(
          '[server-mode] WARNING: Listening on a network address without TLS. ' +
          'Auth tokens will be sent in cleartext. ' +
          'Configure TLS certificates in Settings > Server.'
        )
      }

      // Wire EventSink to Electron-specific services
      // Must happen BEFORE createInitialWindows() so event handlers use WS from the start
      windowManager.setRpcEventSink(moduleSink!, resolveClientId)
      const { setMenuEventSink } = await import('./menu')
      setMenuEventSink(moduleSink!, resolveClientId)
      const { setNotificationEventSink } = await import('./notifications')
      setNotificationEventSink(moduleSink!, resolveClientId)

      // Headless: print connection details
      if (isHeadless) {
        console.log(`CRAFT_SERVER_URL=${instance.protocol}://${instance.host}:${instance.port}`)
        console.log(`CRAFT_SERVER_TOKEN=${instance.token}`)
      }

      // ---------------------------------------------------------------------
      // fork(PLAN-012): embedded HTTP trigger-server supervision + tray.
      // The supervisor is the single source of runtime truth; the tray and the
      // RemoteAccessSettingsPage (craft-fork:triggerServer:* IPC) both drive it.
      // Registered here because it needs `instance.wsServer` (in scope inside
      // the bootstrap block only).
      // ---------------------------------------------------------------------
      {
        // fork(PLAN-014): embedded webhook stack — the receiver (served on the
        // pre-auth /hooks route) + a dispatcher bound to the LIVE desktop
        // SessionManager. Prompt deliveries land as live sessions in the running
        // app (executePromptAutomation); set-status/labels/send-message reflect in
        // the UI. Closes LEARNING-018 (the embedded host no longer 401s /hooks).
        embeddedWebhooks = createEmbeddedWebhooks(instance.sessionManager)

        // HostBridge seam: onWebhookEvent routes verified deliveries into the
        // desktop AutomationSystem via the dispatcher (ADR-0007).
        const hostBridge: HostBridge = {
          onWebhookEvent: embeddedWebhooks.dispatch,
        }
        // fork(PLAN-057): the core uses this only when routeSessionsToDesktop is on.
        const sm = instance.sessionManager
        hostBridge.createSession = createDesktopSessionRoute({
          createSession: (workspaceId, options) => sm.createSession(workspaceId, options),
          sendMessage: (id, content, options) => sm.sendMessage(id, content, undefined, undefined, options),
          cancelProcessing: (id) => sm.cancelProcessing(id),
          respondToPermission: (id, requestId, allowed, always) => sm.respondToPermission(id, requestId, allowed, always),
          deleteSession: (id) => sm.deleteSession(id),
          getStatus: (id) => {
            if (!sm.getSessionPath(id)) return 'disposed'
            return sm.getActiveSessionsInfo().some((s) => s.sessionId === id && s.status === 'processing') ? 'processing' : 'idle'
          },
          subscribe: sessionEventTap.subscribe,
        })

        const supervisor = new TriggerServerSupervisor({
          hostBridge,
          webhooks: embeddedWebhooks.handle, // fork(PLAN-014): serve POST /hooks/...
          log: {
            info: (m) => mainLog.info(m),
            warn: (m) => mainLog.warn(m),
            // fork(PLAN-014): don't forward an undefined `err` — electron-log
            // renders it as a trailing "undefined" on error-only lines (e.g. the
            // port-conflict start-failed log). See LEARNING-018.
            error: (m, err) => { err === undefined ? mainLog.error(m) : mainLog.error(m, err) },
          },
          onStateChange: () => { triggerServerTray?.refresh() },
        })
        triggerServerSupervisor = supervisor
        registerTriggerServerHandlers(instance.wsServer, supervisor)
        // fork(PLAN-014): per-workspace webhook management (craft-fork:webhooks:*).
        // Reads the trigger-server host/port from the same supervisor to compose
        // copyable ingest URLs; hook CRUD writes the workspace's automations.json.
        registerWebhooksHandlers(instance.wsServer, {
          getServerConfig: () => {
            const cfg = supervisor.getConfig()
            return { host: cfg.host, port: cfg.port }
          },
        })

        // fork(PLAN-020): browser WebUI supervisor. Packaged assets live where
        // copy-assets stages them: dist/resources/webui, i.e. <__dirname>/
        // resources/webui next to main.cjs — the same root setBundledAssetsRoot
        // uses for docs/themes. NOT process.resourcesPath/app/resources/ (that
        // is the SOURCE resources/ dir, which never contains webui —
        // LEARNING-026). Dev runs the un-staged apps/webui/dist directly.
        // getWsEndpoint returns the LIVE in-process RPC endpoint so /api/config
        // points the browser at the ephemeral wsServer port.
        const webuiDir = app.isPackaged
          ? join(__dirname, 'resources', 'webui')
          : join(__dirname, '../../..', 'apps/webui/dist')
        webUiSupervisor = new WebUiSupervisor({
          webuiDir,
          getWsEndpoint: () => ({ port: instance.port, protocol: instance.protocol }),
          log: {
            info: (m) => mainLog.info(m),
            warn: (m) => mainLog.warn(m),
            error: (m, err) => { err === undefined ? mainLog.error(m) : mainLog.error(m, err) },
          },
          onStateChange: () => { triggerServerTray?.refresh() },
        })
        webUiSupervisorRef = webUiSupervisor
        registerWebUiHandlers(instance.wsServer, webUiSupervisor)

        // Tray: macOS menu bar, GUI only. VOR-11 (quit/login-item) out of scope.
        if (!isHeadless && process.platform === 'darwin') {
          triggerServerTray = new TriggerServerTray({
            supervisor,
            webUiSupervisor, // fork(PLAN-020): independent WebUI Start/Stop
            onOpenSettings: () => {
              showMainWindowForTray()
              moduleSink?.(RPC_CHANNELS.menu.OPEN_SETTINGS, { to: 'all' })
            },
            onShowWindow: () => showMainWindowForTray(),
          })
          try { triggerServerTray.create() } catch (err) { mainLog.error('[trigger-server] tray create failed', err) }
        }

        // Autostart reconciliation — starts iff server-config.json enabled=true.
        void supervisor.reconcile().catch((err) => mainLog.error('[trigger-server] reconcile failed', err))
        // fork(PLAN-020): WebUI autostart — starts iff webui.enabled=true.
        void webUiSupervisor.reconcile().catch((err) => mainLog.error('[webui] reconcile failed', err))
      }
    }

    // Create initial windows (restores from saved state or opens first workspace)
    // In headless mode the server runs without any UI — skip window creation.
    if (!isHeadless) {
      await createInitialWindows()
    }

    // Crafty (spike): the system-wide helper, macOS desktop only. Registers its IPC either way so
    // Settings can show why it's unavailable; starts only when its setting is on. With
    // CRAFTY_AVAILABLE=false initCrafty registers refusing IPC only and returns null (no controller,
    // shortcut, native helper or permission prompt), whatever the stored setting.
    if (!isHeadless && process.platform === 'darwin') {
      craftyController = initCrafty({
        windowManager: windows,
        sessionManager,
        openSession: async (workspaceId, sessionId) => {
          // A click in Crafty, whose window never activates Craft: bring Craft in front of the app you were in
          app.focus({ steal: true })
          // fork(ADR-0020): DEEPLINK_SCHEMES[0] is the frozen primary scheme (or the dev override).
          const url = `${DEEPLINK_SCHEMES[0]}://workspace/${workspaceId}/allSessions/session/${sessionId}`
          const result = await handleDeepLink(url, windows, moduleSink ?? undefined, moduleClientResolver ?? undefined)
          if (!result.success) mainLog.warn('[crafty] could not open the session', { sessionId, error: result.error })
        },
        openCraft: async (workspaceId) => {
          const window = workspaceId ? windows.focusOrCreateWindow(workspaceId) : windows.getLastActiveWindow()
          if (!window || window.isDestroyed()) {
            mainLog.warn('[crafty] no Craft window to open', { workspaceId })
            return
          }
          if (window.isMinimized()) window.restore()
          app.focus({ steal: true })
          window.show()
          window.focus()
        },
      })
    }

    // Run credential health check at startup to detect issues early
    // (corruption, machine migration, missing credentials for default connection)
    // Skip in thin-client mode — credentials are managed by the remote server.
    if (!isClientOnly) {
      try {
        const { getCredentialManager } = await import('@craft-agent/shared/credentials')
        const credentialManager = getCredentialManager()
        const health = await credentialManager.checkHealth()
        if (!health.healthy) {
          mainLog.warn('Credential health check failed:', health.issues)
          // Issues will be displayed in Settings → AI when user navigates there
        }
      } catch (err) {
        mainLog.error('Credential health check error:', err)
      }
    }

    // Initialize power manager (loads setting, must happen after config is available)
    // Non-critical — powerSaveBlocker may not work on headless/xvfb setups
    try {
      const { initPowerManager } = await import('./power-manager')
      await initPowerManager()
    } catch (err) {
      mainLog.warn('[power] Power manager init failed (non-critical):', err instanceof Error ? err.message : err)
    }

    // Set Sentry context tags for error grouping (no PII — just config classification).
    // Runs after init so config and auth state are available.
    // Derives values from the default LLM connection instead of legacy config fields.
    try {
      const { getLlmConnection, getDefaultLlmConnection } = await import('@craft-agent/shared/config')
      const workspaces = getWorkspaces()
      const defaultConnSlug = getDefaultLlmConnection()
      const defaultConn = defaultConnSlug ? getLlmConnection(defaultConnSlug) : null
      Sentry.setTag('authType', defaultConn?.authType ?? 'unknown')
      Sentry.setTag('providerType', defaultConn?.providerType ?? 'unknown')
      Sentry.setTag('hasCustomEndpoint', String(!!defaultConn?.baseUrl))
      Sentry.setTag('model', defaultConn?.defaultModel ?? 'default')
      Sentry.setTag('workspaceCount', String(workspaces.length))
    } catch (err) {
      mainLog.warn('Failed to set Sentry context tags:', err)
    }

    // Initialize auto-update (check immediately on launch)
    // Skip in dev mode to avoid replacing /Applications app and launching it instead
    if (moduleSink) setAutoUpdateEventSink(moduleSink)
    // Snapshot multi-window state BEFORE quitAndInstall. electron-updater
    // (Squirrel.Mac) destroys BrowserWindows between quitAndInstall and
    // before-quit firing; saving from before-quit alone would overwrite
    // window-state.json with an empty array.
    setBeforeUpdateQuitHook(() => captureAndSaveWindowState('pre-update'))
    // fork(PLAN-018 / ADR-0009): apply the runtime feed override BEFORE any check
    // so the launch check uses the fork-owned feed, not the packaged app-update.yml.
    applyUpdaterFeedConfig()
    // Before the installer hands off, run the full quit cleanup and mark the app
    // as quitting so before-quit's guard returns early instead of cancelling
    // Squirrel.Mac's quit with preventDefault (#891).
    setBeforeUpdateInstallHook(async () => {
      isQuitting = true
      windowManager?.setAppQuitting(true)
      await performQuitCleanup()
    })
    // If quitAndInstall throws after the cleanup above already ran, the process
    // is a zombie: sessions flushed but no watchers/messaging/lock, and isQuitting
    // makes the next quit skip the flush. The only honest recovery is a controlled
    // relaunch into a fresh process (#891).
    setInstallQuitFailedHook(() => {
      mainLog.error('[auto-update] quitAndInstall failed after cleanup — relaunching')
      dialog.showMessageBoxSync({
        type: 'error',
        title: 'Update failed',
        message: 'The update could not be installed.',
        detail: `${PRODUCT_NAME} will restart now. The update will be retried on the next launch.`,
      })
      app.relaunch()
      app.exit(0)
    })
    if (app.isPackaged) {
      checkForUpdatesOnLaunch().catch(err => {
        mainLog.error('[auto-update] Launch check failed:', err)
      })
      // fork: re-check on a randomized 2–7h interval for long-lived instances
      startPeriodicUpdateChecks()
    } else {
      mainLog.info('[auto-update] Skipping auto-update in dev mode')
    }

    // Process pending deep link from cold start
    if (pendingDeepLink) {
      mainLog.info('Processing pending deep link:', pendingDeepLink)
      await handleDeepLink(pendingDeepLink, windowManager, moduleSink ?? undefined, moduleClientResolver ?? undefined)
      pendingDeepLink = null
    }

    mainLog.info('App initialized successfully')
    if (isDebugMode) {
      mainLog.info('Debug mode enabled - logs at:', getLogFilePath())
    }
    mainLog.info('Messaging gateway log path:', getMessagingGatewayLogFilePath())
  } catch (error) {
    mainLog.error('Failed to initialize app:', error instanceof Error ? error.message : error, (error as any)?.stack)
    // Continue anyway - the app will show errors in the UI
  }

  // macOS: Re-create window when dock icon is clicked
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && windowManager) {
      // Open first workspace or last focused
      const workspaces = getWorkspaces()
      if (workspaces.length > 0) {
        const savedState = loadWindowState()
        const wsId = savedState?.lastFocusedWorkspaceId || workspaces[0].id
        // Verify workspace still exists
        if (workspaces.some(ws => ws.id === wsId)) {
          windowManager.createWindow({ workspaceId: wsId })
        } else {
          windowManager.createWindow({ workspaceId: workspaces[0].id })
        }
      }
    }
  })
})

app.on('window-all-closed', () => {
  if (process.env.CRAFT_HEADLESS) return  // headless server stays alive
  // On macOS, apps typically stay active until explicitly quit
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// Track if we're in the process of quitting (to avoid re-entry)
let isQuitting = false

/**
 * Capture the current multi-window state and persist it to disk.
 * Called from two sites:
 *   - before-quit (normal quit path, reason='before-quit')
 *   - installUpdate hook (auto-update path, reason='pre-update'), because
 *     electron-updater destroys BrowserWindows between quitAndInstall and
 *     before-quit firing — by the time before-quit runs, getWindowStates()
 *     returns an empty array and would clobber the on-disk state.
 * Returns the number of windows saved, or -1 if windowManager isn't ready.
 */
function captureAndSaveWindowState(reason: 'before-quit' | 'pre-update'): number {
  if (!windowManager) return -1
  const windows = windowManager.getWindowStates()
  const focusedWindow = BrowserWindow.getFocusedWindow()
  const lastFocusedWorkspaceId = focusedWindow
    ? windowManager.getWorkspaceForWindow(focusedWindow.webContents.id) ?? undefined
    : undefined
  saveWindowState({ windows, lastFocusedWorkspaceId })
  mainLog.info('[window-state] saved', { windowCount: windows.length, reason })
  return windows.length
}

// Flush sessions and release all quit-time resources. Shared by the normal quit
// path (before-quit) and the update-install handoff (beforeUpdateInstallHook), so
// the two cleanup sequences can't drift (#891).
let quitCleanupRan = false
async function performQuitCleanup(): Promise<void> {
  // Idempotent: a failed update install may retry, and the update path plus a
  // subsequent quit must not dispose already-disposed services.
  if (quitCleanupRan) {
    mainLog.info('Quit cleanup already ran, skipping')
    return
  }
  quitCleanupRan = true

  if (sessionManager) {
    try {
      await sessionManager.flushAllSessions()
      mainLog.info('Flushed all pending session writes')
    } catch (error) {
      // Only reachable when the queue could not reach quiescence, which means
      // session writes may be LOST by the exit below. Said plainly so the log
      // does not read like an ordinary cleanup hiccup.
      mainLog.error('Session writes did NOT all reach disk before quit; some may be lost:', error)
    }
    // Clean up SessionManager resources (file watchers, timers, etc.)
    sessionManager.cleanup()
  }

  // Release Crafty's global shortcut, window and native host
  craftyController?.dispose()

  // Clean up browser pane instances
  if (browserPaneManager) {
    browserPaneManager.destroyAll()
  }

  // Clean up OAuth flow store (stop periodic cleanup timer)
  if (oauthFlowStore) {
    oauthFlowStore.dispose()
  }

  // Stop all model refresh timers
  getModelRefreshService().stopAll()

  // Stop messaging gateways so the WhatsApp worker subprocess exits cleanly.
  if (messagingHandle) {
    try {
      await messagingHandle.dispose()
    } catch (err) {
      mainLog.error('[messaging] dispose failed:', err)
    }
  }

  // fork(PLAN-012): tear down the embedded trigger server (close listener,
  // drain sessions) and destroy the tray. Preserves desired-state (enabled).
  if (triggerServerSupervisor) {
    try {
      await triggerServerSupervisor.dispose()
    } catch (err) {
      mainLog.error('[trigger-server] dispose failed:', err)
    }
  }
  // fork(PLAN-020): tear down the WebUI listener without touching desired-state.
  if (webUiSupervisorRef) {
    try {
      await webUiSupervisorRef.dispose()
    } catch (err) {
      mainLog.error('[webui] dispose failed:', err)
    }
  }
  // fork(PLAN-014): tear down the webhook receiver (retry timer) + per-workspace
  // AutomationSystems built for webhook dispatch. Owned here, not by the
  // supervisor, so start/stop cycles reuse the same receiver handle.
  if (embeddedWebhooks) {
    try {
      await embeddedWebhooks.dispose()
    } catch (err) {
      mainLog.error('[webhooks] dispose failed:', err)
    }
  }
  if (triggerServerTray) {
    try { triggerServerTray.destroy() } catch { /* ignore */ }
  }

  // Clean up power manager (release power blocker)
  const { cleanup: cleanupPowerManager } = await import('./power-manager')
  cleanupPowerManager()

  // Release the server lock file so the next launch doesn't see a stale PID.
  releaseServerLock()
}

// Save window state and clean up resources before quitting
app.on('before-quit', async (event) => {
  // Avoid re-entry when we call app.exit()
  if (isQuitting) return
  isQuitting = true

  // Ensure Cmd+Q/app quit bypasses layered window close interception (Cmd+W behavior).
  windowManager?.setAppQuitting(true)

  if (windowManager) {
    const windows = windowManager.getWindowStates()
    // Empty-snapshot guard: during update-quit, electron-updater has already
    // destroyed all BrowserWindows by the time before-quit fires. The pre-update
    // hook already saved the real state — don't let this late save overwrite it.
    if (windows.length === 0 && isUpdating()) {
      mainLog.warn('[window-state] skip save: empty snapshot during update-quit (pre-update snapshot wins)')
    } else {
      captureAndSaveWindowState('before-quit')
    }
    // Diagnostic correlation with installUpdate's [update-flow] log. During an
    // update-quit, record it to the dedicated always-on auto-update log (#891)
    // so the install/quit handoff is diagnosable in production; normal quits
    // stay on the debug-only main log.
    const isUpdateQuit = isUpdating()
    const beforeQuitSave = {
      windowCount: windows.length,
      electronWindowCount: BrowserWindow.getAllWindows().length,
      isUpdating: isUpdateQuit,
      reason: isUpdateQuit ? 'update-quit' : 'user-quit',
    }
    if (isUpdateQuit) {
      autoUpdateLog.info('before-quit save', beforeQuitSave)
    } else {
      mainLog.info('[update-flow] before-quit save', beforeQuitSave)
    }
  }

  // Normal quit: flush + clean up, then exit. The update-install path does NOT
  // reach here — installUpdate's beforeUpdateInstallHook already ran
  // performQuitCleanup and set isQuitting, so the guard at the top returns early
  // and Squirrel.Mac's quit proceeds uninterrupted so the update installs (#891).
  if (sessionManager) {
    event.preventDefault()
    await performQuitCleanup()
    app.exit(0)
  }
})

// Handle uncaught exceptions — forward to Sentry explicitly since registering
// a custom handler can interfere with @sentry/electron's automatic capture.
process.on('uncaughtException', (error) => {
  mainLog.error('Uncaught exception:', error)
  Sentry.captureException(error)
})

process.on('unhandledRejection', (reason, promise) => {
  mainLog.error('Unhandled rejection at:', promise, 'reason:', reason)
  Sentry.captureException(reason instanceof Error ? reason : new Error(String(reason)))
})
