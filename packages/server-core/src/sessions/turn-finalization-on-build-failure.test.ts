/**
 * Adapted from 244e5dc8 for the v0.16.2 integration (A1 D5). Changes are
 * limited to the error contract -- a setup failure after the turn claimed the
 * session resolves and is reported as one `error` event (tests 1, 2, 4) -- and
 * the persisted-message filter in test 3: the JSONL store writes `type`, not
 * `role` (on the fork base too), so the original filter matched nothing.
 *
 * SUV-0066 — a send that has taken a turn finalises that turn, even when the
 * backend never gets built.
 *
 * `beginTurnFromAdmittedSend` is where a send stops being a candidate and
 * becomes the owner of a turn: `isProcessing` goes true and a finalisation
 * deferred is minted. Everything the send does AFTER that point and BEFORE the
 * chat loop's own `try` — the OAuth refresh, `getOrCreateAgent` (backend
 * construction and `postInit` both live inside it), the source-server build —
 * was outside every handler. A throw there escaped `sendMessage` with the flag
 * still true and the deferred still unreleased, so:
 *
 *   - the session was wedged in "processing" with nothing running,
 *   - `stopActiveTurnsForShutdown` waited out its whole 5s bound on a deferred
 *     no one could resolve, and `flushAllSessions` then reported an unclean
 *     shutdown,
 *   - the turn was finalised, if at all, only by whichever CALLER happened to
 *     catch the rejection (`processNextQueuedMessage`'s `.catch`,
 *     `attemptAuthRetry`'s) — so the RPC path got nothing, and the two callers
 *     that did compensate are now at risk of finalising a second time.
 *
 * Backend construction and `postInit` are two stages of one call and the send
 * path cannot tell them apart, which is exactly why one guard covers both. The
 * construction case here is UNSTUBBED — a bare `SessionManager` has no platform
 * services, so `buildBackendHostRuntimeContext()` throws for real while
 * `managed.agent` is still null. The `postInit` case is injected at the
 * `getOrCreateAgent` seam, with the backend already assigned to the session,
 * because that is the state the real code is in when `postInit` is awaited.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sessionPersistenceQueue } from '@craft-agent/shared/sessions'
import { getSessionFilePath } from '@craft-agent/shared/sessions/storage'
import { SessionManager, createManagedSession } from './SessionManager.ts'

const WORKSPACE_ID = 'ws_build_failure'

describe('a turn owned by a send that then fails to build its backend', () => {
  let root: string
  let sm: SessionManager
  let events: Array<{ type: string; sessionId?: string }>
  let completions: string[]
  let unsubscribe: () => void

  beforeEach(() => {
    // The persistence queue is a process-wide singleton, and the shutdown tests
    // below freeze it. Without this, the first test to quit would make every
    // later test's write be refused.
    sessionPersistenceQueue.reopenAfterFlushAll()
    root = mkdtempSync(join(tmpdir(), 'sm-build-failure-'))
    sm = new SessionManager()
    events = []
    ;(sm as unknown as {
      sendEvent(e: { type: string; sessionId?: string }, w?: string): void
    }).sendEvent = (e) => { events.push(e) }
    completions = []
    unsubscribe = sm.onSessionComplete(evt => { completions.push(evt.sessionId) })
  })

  afterEach(() => {
    unsubscribe()
    // Harness only: the last test freezes the process-wide queue, and a later
    // suite in the same run (mark-all-read) would find its writes refused.
    sessionPersistenceQueue.reopenAfterFlushAll()
    rmSync(root, { recursive: true, force: true })
  })

  function seed(id: string, extra: Record<string, unknown> = {}) {
    const workspace = { id: WORKSPACE_ID, name: 'Build Failure WS', rootPath: root, createdAt: Date.now() }
    const managed = createManagedSession(
      { id, name: 'build failure' },
      workspace as never,
      { messagesLoaded: true },
    ) as unknown as Record<string, unknown>
    Object.assign(managed, extra)
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, managed)
    return managed
  }

  /** Every persisted message for a session, header line excluded. */
  function persistedMessages(sessionId: string): Array<Record<string, unknown>> {
    const path = getSessionFilePath(root, sessionId)
    if (!existsSync(path)) return []
    return readFileSync(path, 'utf-8').trim().split('\n').slice(1).map(l => JSON.parse(l))
  }

  function admissionCount(): number {
    return (sm as unknown as { sendAdmissions: Map<symbol, unknown> }).sendAdmissions.size
  }

  /**
   * Fail inside `getOrCreateAgent` at the `postInit` stage: the backend object
   * has been constructed and assigned to the session, and the awaited
   * `postInit()` rejects.
   */
  function failAtPostInit(message: string): void {
    ;(sm as unknown as {
      getOrCreateAgent(m: Record<string, unknown>): Promise<unknown>
    }).getOrCreateAgent = async (managed) => {
      managed.agent = { getModel: () => 'test-model', forceAbort: () => {}, dispose: () => {} }
      throw new Error(message)
    }
  }

  it('backend construction throws: the turn is finalised, not left running', async () => {
    const id = 'build-construction'
    const managed = seed(id)

    let thrown: unknown
    await sm.sendMessage(id, 'hello').catch(e => { thrown = e })

    // Integration contract (A1 D5): the send resolves; the failure is reported
    // as exactly one `error` event carrying the cause.
    expect(thrown).toBeUndefined()
    const errors = events.filter(e => e.type === 'error' && e.sessionId === id) as Array<{ error?: string }>
    expect(errors).toHaveLength(1)
    expect(errors[0]!.error).toContain('setSessionPlatform')

    expect(managed.isProcessing).toBe(false)
    expect(managed.turnFinalization).toBeUndefined()
    expect(admissionCount()).toBe(0)

    // Surfaced, not swallowed.
    expect(events.some(e => e.type === 'error' && e.sessionId === id)).toBe(true)

    // Finalised exactly once.
    expect(events.filter(e => e.type === 'complete' && e.sessionId === id)).toHaveLength(1)
    expect(completions.filter(s => s === id)).toHaveLength(1)
  })

  it('postInit throws: the turn is finalised, not left running', async () => {
    const id = 'build-postinit'
    const managed = seed(id)
    failAtPostInit('postInit failed: credential injection rejected')

    let thrown: unknown
    await sm.sendMessage(id, 'hello').catch(e => { thrown = e })

    expect(thrown).toBeUndefined()
    const errors = events.filter(e => e.type === 'error' && e.sessionId === id) as Array<{ error?: string }>
    expect(errors).toHaveLength(1)
    expect(errors[0]!.error).toContain('postInit failed')

    expect(managed.isProcessing).toBe(false)
    expect(managed.turnFinalization).toBeUndefined()
    expect(admissionCount()).toBe(0)
    expect(events.some(e => e.type === 'error' && e.sessionId === id)).toBe(true)
    expect(events.filter(e => e.type === 'complete' && e.sessionId === id)).toHaveLength(1)
    expect(completions.filter(s => s === id)).toHaveLength(1)
  })

  it('the failed turn reaches disk with its queued marker cleared', async () => {
    // The durable marker is what replays a message across a restart. A turn
    // that ran and failed has been RUN — re-arming the marker would replay the
    // same poison message on every launch, and `onProcessingStopped` would
    // replay it immediately too, since draining the queue is the last thing it
    // does. The message stays in the transcript, unqueued, and the user gets a
    // retry instead of a loop.
    const id = 'build-marker'
    seed(id)

    await sm.sendMessage(id, 'hello').catch(() => {})
    await sm.flushAllSessions()

    const userMessages = persistedMessages(id).filter(m => m.type === 'user')
    expect(userMessages).toHaveLength(1)
    expect(userMessages[0]!.content).toBe('hello')
    expect(userMessages[0]!.isQueued).toBeFalsy()
    expect(userMessages[0]!.queuedSkillSlugs).toBeUndefined()
  }, 20000)

  it('a replayed queued message that fails to build finalises once, not twice', async () => {
    // `processNextQueuedMessage`'s `.catch` calls `onProcessingStopped('error')`
    // itself — it had to, because nothing else would. Now that the owner
    // finalises, that call must find the turn already finished and add nothing:
    // a second pass re-emits `complete` and re-fires the Tasks Conductor seam,
    // which advances a workflow node twice.
    const id = 'build-replay'
    const managed = seed(id)
    const queued = {
      message: 'queued hello',
      messageId: 'msg_queued_1',
      attachments: undefined,
      storedAttachments: undefined,
      options: undefined,
    }
    managed.messages = [{
      id: queued.messageId,
      role: 'user',
      content: queued.message,
      timestamp: Date.now(),
      isQueued: true,
    }]
    managed.messageQueue = [queued]

    ;(sm as unknown as { processNextQueuedMessage(id: string): void }).processNextQueuedMessage(id)
    // Let the deferred send run and its rejection propagate.
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(managed.isProcessing).toBe(false)
    expect(managed.turnFinalization).toBeUndefined()
    expect(admissionCount()).toBe(0)
    expect(managed.messageQueue).toHaveLength(0)

    // The retry affordance the replay path owns still fires.
    // Integration contract: the failure inside the replayed send surfaces as `error`.
    expect(events.some(e => e.type === 'error' && e.sessionId === id)).toBe(true)

    // ...and it did not cost a second finalisation.
    expect(events.filter(e => e.type === 'complete' && e.sessionId === id)).toHaveLength(1)
    expect(completions.filter(s => s === id)).toHaveLength(1)
  })

  it('an immediate shutdown does not spend the turn-drain bound', async () => {
    // The before-picture: `flushAllSessions` sat on an unreleasable deferred for
    // the full 5s bound and then reported an unclean shutdown.
    const id = 'build-shutdown'
    seed(id)

    await sm.sendMessage(id, 'hello').catch(() => {})

    const startedAt = Date.now()
    await sm.flushAllSessions()
    expect(Date.now() - startedAt).toBeLessThan(1000)
  }, 20000)
})
