/**
 * A1 evidence rows D1, D2 (row 1) and D3 for the v0.16.2 integration: the fork
 * shutdown admission (`admitSend` / `sendAdmissions`) composed with upstream's
 * per-session admission slot (`reserveAdmission` / `sendInSlot`), the queued
 * replay, and accepted-steer recovery at turn end.
 *
 * Hermetic: the agent, pre-turn decisions and the connection are stubbed, the
 * same way `message-admission.test.ts` does it. D2 row 2 (quit before the slot
 * body runs) is covered by `queued-replay-recovery.test.ts` ("keeps the durable
 * marker when the replay is refused by a shutdown").
 */
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sessionPersistenceQueue } from '@craft-agent/shared/sessions'
import { getSessionFilePath } from '../../../shared/src/sessions/storage.ts'
import * as backendFactory from '../../../shared/src/agent/backend/factory.ts'
import { SessionManager, createManagedSession } from './SessionManager.ts'

type Turn = { message: string; release: () => void }
type Ev = { type: string; sessionId?: string; [key: string]: unknown }

describe('A1 session admission evidence', () => {
  let tmpRoot: string
  let sm: SessionManager
  let events: Ev[]
  let completions: string[]
  let unsubscribe: () => void

  beforeEach(() => {
    sessionPersistenceQueue.reopenAfterFlushAll()
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-a1-evidence-'))
    sm = new SessionManager()
    events = []
    sm.setEventSink((_channel, _target, event) => events.push(event as never))
    ;(sm as any).decisionFeatureActive = () => false
    ;(sm as any).startPreTurnDecisions = async () => ({ thinkingOverride: null, suggestionHint: null })
    spyOn(backendFactory, 'resolveSessionConnection').mockReturnValue({ providerType: 'anthropic', midStreamBehavior: 'queue' } as any)
    completions = []
    unsubscribe = sm.onSessionComplete(evt => { completions.push(evt.sessionId) })
  })

  afterEach(() => {
    unsubscribe()
    mock.restore()
    sessionPersistenceQueue.reopenAfterFlushAll()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  /** A session whose agent holds each turn open until the test releases it. */
  function idleSession(id: string, agentExtras: Record<string, unknown> = {}) {
    const workspace = { id: 'ws-a1', name: 'A1 Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    const managed = createManagedSession({ id, name: 'a1 evidence' }, workspace as never, { messagesLoaded: true })
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, managed)
    const turns: Turn[] = []
    const agent = {
      getModel: () => 'claude-sonnet-4-6',
      setAllSources: () => {},
      getSessionId: () => 'sdk-session',
      forceAbort: () => {},
      dispose: () => {},
      chat: async function* (message: string) {
        let release!: () => void
        const held = new Promise<void>(resolve => { release = resolve })
        turns.push({ message, release })
        await held
        yield { type: 'complete' }
      },
      ...agentExtras,
    }
    ;(sm as any).getOrCreateAgent = async (m: { agent?: unknown }) => { m.agent = agent; return agent }
    return { managed, turns, agent }
  }

  function admissionCount(): number {
    return (sm as unknown as { sendAdmissions: Map<symbol, unknown> }).sendAdmissions.size
  }

  function persistedMessages(sessionId: string): Array<Record<string, unknown>> {
    const path = getSessionFilePath(tmpRoot, sessionId)
    if (!existsSync(path)) return []
    return readFileSync(path, 'utf-8').trim().split('\n').slice(1).map(line => JSON.parse(line))
  }

  async function waitFor(condition: () => boolean, what: string) {
    for (let i = 0; i < 400; i++) {
      if (condition()) return
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    throw new Error(`timed out waiting for ${what}`)
  }

  async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
    return Promise.race([promise.then(() => true, () => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))])
  }

  const count = (type: string, id: string) => events.filter(e => e.type === type && e.sessionId === id).length

  describe('D1: shutdown admission outside the per-session slot', () => {
    it('two sends issued in the same tick keep FIFO order', async () => {
      const id = 'd1-fifo'
      const { managed, turns } = idleSession(id)
      const outcomes: string[] = []
      const ack = (_m: string, o: string) => { outcomes.push(o) }

      // Same tick, no await between them.
      const a = sm.sendMessage(id, 'first', undefined, undefined, undefined, undefined, undefined, ack)
      const b = sm.sendMessage(id, 'second', undefined, undefined, undefined, undefined, undefined, ack)

      await waitFor(() => outcomes.length === 2, 'both acks')
      expect(outcomes).toEqual(['started', 'queued'])
      expect(managed.messages.filter(m => m.role === 'user').map(m => m.content)).toEqual(['first', 'second'])
      expect(managed.messageQueue.map(q => q.message)).toEqual(['second'])

      await waitFor(() => turns.length === 1, 'the first turn')
      turns[0]!.release()
      await waitFor(() => turns.length === 2, 'the queued send to replay')
      expect(turns.map(t => t.message)).toEqual(['first', 'second'])
      turns[1]!.release()
      await Promise.all([a, b])
      await waitFor(() => !managed.isProcessing && count('complete', id) === 1, 'complete')
      expect(admissionCount()).toBe(0)
    })

    it('a quit during the slot wait refuses the waiting send with nothing persisted', async () => {
      const id = 'd1-slot-quit'
      const { managed, turns } = idleSession(id)
      // Something else (an account switch, a project move) holds the session's
      // admission slot, so the send below claims its shutdown admission and
      // then waits for the slot.
      const occupied = (sm as any).reserveAdmission(id) as { ready: Promise<void>; release: () => void }

      let rejected: unknown
      const send = sm.sendMessage(id, 'sent while the slot was held').catch(e => { rejected = e })
      await new Promise(resolve => setTimeout(resolve, 10))
      // Visible to shutdown while it waits.
      expect(admissionCount()).toBe(1)
      expect(managed.messages).toHaveLength(0)

      const flush = sm.flushAllSessions()
      // Shutdown has begun (and is waiting on the admission); free the slot.
      await new Promise(resolve => setTimeout(resolve, 10))
      occupied.release()

      await send
      await flush
      expect(rejected).toBeInstanceOf(Error)
      expect((rejected as Error).message).toContain('shutting down')
      expect(admissionCount()).toBe(0)
      expect(managed.messages).toHaveLength(0)
      expect(managed.messageQueue).toHaveLength(0)
      expect(managed.isProcessing).toBe(false)
      expect(turns).toHaveLength(0)
      expect(persistedMessages(id).filter(m => m.content === 'sent while the slot was held')).toHaveLength(0)
      expect(events.filter(e => e.type === 'user_message' && e.sessionId === id)).toHaveLength(0)
    }, 15000)
  })

  describe('D2: queued replay owns its admission inside the slot', () => {
    it('a quit between queue shift and turn claim waits for the replay and keeps the message durable', async () => {
      const id = 'd2-shift-claim'
      const { managed, turns } = idleSession(id)
      managed.messages = [{ id: 'msg_q1', role: 'user', content: 'queued before the quit', timestamp: Date.now() - 1000, isQueued: true }]
      managed.messageQueue = [{ message: 'queued before the quit', messageId: 'msg_q1', attachments: undefined, storedAttachments: undefined, options: undefined }]
      ;(sm as any).persistSession(managed)
      await (sm as any).flushSession(id)

      // Hold the replay inside `sendAdmittedMessage` after `takeQueuedTurn`
      // shifted the queue and before `beginTurnFromAdmittedSend` claims a turn.
      // `clearStoredPendingPlan` is the first await after the refusal point.
      let reached = false
      let releaseHold!: () => void
      const hold = new Promise<void>(resolve => { releaseHold = resolve })
      ;(sm as any).clearStoredPendingPlan = async () => { reached = true; await hold }

      ;(sm as any).processNextQueuedMessage(id)
      await waitFor(() => reached, 'the replay to pass the refusal point')
      expect(managed.messageQueue).toHaveLength(0)  // shifted
      expect(managed.isProcessing).toBe(false)      // not claimed
      expect(admissionCount()).toBe(1)

      const flush = sm.flushAllSessions()
      // Shutdown waits for the replay rather than closing over it.
      expect(await settlesWithin(flush, 100)).toBe(false)

      releaseHold()
      await flush
      expect(admissionCount()).toBe(0)
      expect(turns).toHaveLength(0)
      expect(managed.isProcessing).toBe(false)
      const stored = persistedMessages(id).filter(m => m.id === 'msg_q1')
      expect(stored).toHaveLength(1)
      expect(stored[0]!.isQueued).toBe(true)
      expect(count('typed_error', id)).toBe(0)
    }, 15000)
  })

  describe('D3: steer recovery and replay failure at turn end', () => {
    it('an accepted steer handed back undelivered at turn end is re-queued and runs', async () => {
      const id = 'd3-steer'
      ;(backendFactory.resolveSessionConnection as any).mockReturnValue({ providerType: 'pi', midStreamBehavior: 'steer' })
      const pending: Array<{ message: string; messageId?: string }> = []
      const { managed, turns } = idleSession(id, {
        canSteerNow: () => true,
        isStreamingTurn: () => true,
        redirect: (message: string, opts?: { messageId?: string }) => { pending.push({ message, messageId: opts?.messageId }); return true },
        // The backend never delivered it: hand everything back.
        takePendingSteers: () => pending.splice(0),
      })

      const outcomes: string[] = []
      const ack = (_m: string, o: string) => { outcomes.push(o) }
      void sm.sendMessage(id, 'first', undefined, undefined, undefined, undefined, undefined, ack)
      await waitFor(() => turns.length === 1, 'the first turn')
      await sm.sendMessage(id, 'steer that never went out', undefined, undefined, undefined, undefined, undefined, ack)
      expect(outcomes).toEqual(['started', 'steered'])
      expect(pending).toHaveLength(1)

      turns[0]!.release()
      await waitFor(() => turns.length === 2, 'the handed-back steer to run')
      expect(turns[1]!.message).toBe('steer that never went out')
      // One bubble, not a duplicate.
      expect(managed.messages.filter(m => m.content === 'steer that never went out')).toHaveLength(1)
      turns[1]!.release()
      await waitFor(() => !managed.isProcessing && count('complete', id) === 1, 'complete')
      expect(completions.filter(s => s === id)).toHaveLength(1)
      expect(managed.messages.find(m => m.content === 'steer that never went out')?.isQueued).toBeFalsy()
    })

    it('a replay failing before it claims a turn fires complete and the turn outcome exactly once', async () => {
      const id = 'd3-replay-fails'
      const { managed, turns } = idleSession(id)
      void sm.sendMessage(id, 'first')
      await waitFor(() => turns.length === 1, 'the first turn')
      expect((await sm.admitMessage(id, 'queued then fails')).outcome).toBe('queued')

      // The replay throws after it shifted the queue and before it claims a
      // turn: showing the message as processing fails (a failing event sink).
      const sendEvent = (sm as any).sendEvent.bind(sm)
      let thrown = false
      ;(sm as any).sendEvent = (event: { type: string; status?: string }, workspaceId?: string) => {
        if (!thrown && event.type === 'user_message' && event.status === 'processing') {
          thrown = true
          throw new Error('event sink failed')
        }
        return sendEvent(event, workspaceId)
      }

      turns[0]!.release()
      await waitFor(() => thrown, 'the failing replay')
      await waitFor(() => count('complete', id) >= 1, 'complete')
      await new Promise(resolve => setTimeout(resolve, 50))

      expect(count('typed_error', id)).toBe(1)
      expect(count('complete', id)).toBe(1)
      expect(completions.filter(s => s === id)).toHaveLength(1)
      expect(turns).toHaveLength(1)
      expect(managed.isProcessing).toBe(false)
      expect(managed.turnFinalization).toBeUndefined()
      expect(managed.pendingQueueReplays ?? 0).toBe(0)
      expect(admissionCount()).toBe(0)
    })
  })
})
