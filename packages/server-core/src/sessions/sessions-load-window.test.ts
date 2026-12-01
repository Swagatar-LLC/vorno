/**
 * Sessions load in the background after initialize() returns (craft-agents#1113).
 * In that window a by-id lookup against the session map must wait for the load
 * rather than report a session that exists as not found. Each consumer here is
 * called while the load is held; the session is ingested and the gate settled
 * only afterwards, so a consumer that reads the map directly reports not found.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { getSessionFilePath, sessionPersistenceQueue, writeSessionJsonl, type StoredSession } from '@craft-agent/shared/sessions'
import { createPagesSessionExecutor } from '../pages/session-executor.ts'
import { SessionManager, createManagedSession } from './SessionManager.ts'

const WS = 'ws_load_window'
type Any = any // eslint-disable-line @typescript-eslint/no-explicit-any

describe('lookups during the background session load', () => {
  let root: string
  let sm: SessionManager
  let inner: Any

  beforeEach(() => {
    sessionPersistenceQueue.reopenAfterFlushAll()
    root = mkdtempSync(join(tmpdir(), 'sm-load-window-'))
    mkdirSync(join(root, 'statuses'), { recursive: true })
    sm = new SessionManager()
    inner = sm as Any
    inner.sendEvent = () => {}
    inner.decisionFeatureActive = () => false
    inner.getOrCreateAgent = async () => ({
      getModel: () => 'm', setAllSources: () => {}, getSessionId: () => 'sdk',
      chat: async function* () { yield { type: 'complete' } },
    })
    // The state initialize() leaves behind: fast path done, disk load pending.
    inner.sessionsLoadStarted = true
  })

  afterEach(() => {
    sessionPersistenceQueue.reopenAfterFlushAll()
    rmSync(root, { recursive: true, force: true })
  })

  /** Ingest the session and settle the load gate a few ticks after the consumer has started. */
  function finishLoadLater(id: string) {
    const filePath = getSessionFilePath(root, id)
    mkdirSync(dirname(filePath), { recursive: true })
    writeSessionJsonl(filePath, {
      id, workspaceRootPath: root, name: 'loaded', sessionStatus: 'todo',
      createdAt: Date.now(), lastUsedAt: Date.now(), messages: [],
    } as unknown as StoredSession)
    setTimeout(() => {
      const managed = createManagedSession(
        { id, name: 'loaded', sessionStatus: 'todo', createdAt: Date.now() },
        { id: WS, name: 'w', rootPath: root, createdAt: Date.now() } as never,
        { messagesLoaded: true },
      )
      inner.sessions.set(id, managed)
      inner.sessionsGate.markReady()
    }, 20)
  }

  it('app-event session action resolves its target after the load', async () => {
    const history: Array<{ outcome: unknown; ok: boolean }> = []
    inner.appendSessionActionHistory = async (_r: string, _a: unknown, outcome: unknown, ok: boolean) => { history.push({ outcome, ok }) }
    finishLoadLater('s-action')
    await inner.executeAutomationSessionAction(WS, root, { type: 'set-labels', target: { id: 's-action' }, add: [], matcherId: 'm1' })
    expect(history).toHaveLength(1)
    expect(history[0]!.ok).toBe(true)
  })

  it('a send to an existing session waits for the load instead of throwing not found', async () => {
    finishLoadLater('s-send')
    let thrown: unknown
    await sm.sendMessage('s-send', 'hello').catch(e => { thrown = e })
    expect(thrown).toBeUndefined()
    expect(inner.sessions.get('s-send').messages.some((m: Any) => m.content === 'hello')).toBe(true)
  })

  it('a Page callback resolves its session after the load', async () => {
    const execute = createPagesSessionExecutor({
      sessionManager: sm,
      workspaceId: WS,
      workspaceRootPath: root,
      log: { debug() {}, info() {}, warn() {}, error() {} } as never,
    })
    finishLoadLater('s-page')
    const outcome = await execute(
      { pageSlug: 'p', grantId: 'g', sessionId: 's-page', message: 'clicked' },
      { signal: new AbortController().signal },
    )
    expect(outcome).toMatchObject({ ok: true })
  })

  it('tryDeliverPageCallback resolves its session after the load', async () => {
    finishLoadLater('s-cb')
    const result = await sm.tryDeliverPageCallback('s-cb', 'clicked', { workspaceId: WS })
    expect(result.ok).toBe(true)
  })

  it('containment holds: a session in another workspace is still not found after the load', async () => {
    finishLoadLater('s-foreign')
    const history: Array<{ ok: boolean }> = []
    inner.appendSessionActionHistory = async (_r: string, _a: unknown, _o: unknown, ok: boolean) => { history.push({ ok }) }
    await inner.executeAutomationSessionAction('ws_other', root, { type: 'set-labels', target: { id: 's-foreign' }, add: [], matcherId: 'm1' })
    expect(history).toEqual([{ ok: false }])
  })

  it('an instance that never started a load does not wait', async () => {
    const fresh = new SessionManager()
    let settled = false
    void fresh.whenSessionsLoaded().then(() => { settled = true })
    await new Promise(r => setTimeout(r, 0))
    expect(settled).toBe(true)
  })
})
