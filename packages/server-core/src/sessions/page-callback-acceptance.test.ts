/**
 * SUV-0064 — Page callback acceptance, against the REAL SessionManager.
 *
 * The executor and RPC suites use fakes that model the primitive's contract.
 * These tests exercise the actual `sendMessage` path, because every defect this
 * file guards against lives in that method's *ordering* — which mutations
 * happen before the guard, and how much runs between the guard and the commit.
 * A fake cannot get that wrong, so a fake cannot prove it right.
 */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  getPendingPlanExecution,
  getSessionFilePath,
  setPendingPlanExecution,
  sessionPersistenceQueue,
  writeSessionJsonl,
  type StoredSession,
} from '@craft-agent/shared/sessions'
// The mirror rebuild is the ONE caller `listSessionsWithPendingPlan` exists
// for — the public `listSessions` strips `pendingPlanExecution` at runtime so
// unsent draft text cannot ride a wire payload. Hydrating through the public
// one here would test a managed session the host never actually builds; this
// is the same import `SessionManager` itself uses.
import { listSessionsWithPendingPlan as listSessions } from '@craft-agent/shared/sessions/internal'
import * as backendFactory from '../../../shared/src/agent/backend/factory.ts'
import { SessionManager, createManagedSession } from './SessionManager.ts'

const WORKSPACE_ID = 'ws_callback'
const SESSION_ID = 'sess_callback_target'
const BODY = 'Refresh the quarterly numbers.'

describe('tryDeliverPageCallback (real SessionManager)', () => {
  let root: string
  let sm: SessionManager

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'page-callback-accept-'))
    mkdirSync(join(root, 'statuses'), { recursive: true })
    sm = new SessionManager()
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  type WriteHandle = { generation: number; receipt: Promise<{ ok: boolean; error?: string }> }

  /**
   * Replace a private SessionManager method, refusing to stub something that
   * isn't there.
   *
   * A monkeypatch keyed by a string survives a rename in silence: the stub
   * lands on a property nothing calls, the real path runs, and the test passes
   * while proving nothing. That is not hypothetical here — five tests in this
   * file went on stubbing `flushSessionChecked` after it was replaced by
   * `persistSessionChecked`, and all five stayed green because the assertions
   * were fine and the construction no longer reached the path. The `typeof`
   * check turns the next rename into a red test instead of a quiet one.
   *
   * `make` receives the bound original so a stub can wrap rather than replace —
   * holding a real write is more faithful than inventing a fake result.
   */
  function stubMethod(key: string, make: (original: (...a: never[]) => unknown) => unknown): () => void {
    const holder = sm as unknown as Record<string, unknown>
    const original = holder[key]
    if (typeof original !== 'function') {
      throw new Error(
        `SessionManager.${key} is not a method — this stub would be a silent no-op. ` +
          'Was it renamed? Point the test at the seam that actually runs.',
      )
    }
    const bound = (original as (...a: never[]) => unknown).bind(sm)
    holder[key] = make(bound)
    return () => {
      holder[key] = original
    }
  }

  function seed(over: Record<string, unknown> = {}) {
    const filePath = getSessionFilePath(root, SESSION_ID)
    mkdirSync(dirname(filePath), { recursive: true })
    writeSessionJsonl(filePath, {
      id: SESSION_ID,
      workspaceRootPath: root,
      name: 'Quarterly review',
      sessionStatus: 'todo',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [],
    } as unknown as StoredSession)

    const managed = createManagedSession(
      { id: SESSION_ID, name: 'Quarterly review', sessionStatus: 'todo', createdAt: Date.now() },
      { id: WORKSPACE_ID, name: 'Callback WS', rootPath: root, createdAt: Date.now() } as never,
    ) as unknown as Record<string, unknown>
    managed.messagesLoaded = true
    managed.messages = []
    Object.assign(managed, over)
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(SESSION_ID, managed)
    return managed as unknown as {
      messages: Array<{ role: string; content: string }>
      isProcessing: boolean
      isArchived?: boolean
      sessionStatus?: string
      lastSentOptions?: Record<string, unknown>
    }
  }

  /**
   * Real pending-plan state, written through the storage API the product uses
   * and left ONLY where the product leaves it — on the stored record.
   *
   * An earlier version of this wrote an invented `*.pending-plan.json` path and
   * asserted it still existed — which proved nothing, because
   * `clearStoredPendingPlanExecution` never touches such a file. The state
   * actually lives on `pendingPlanExecution` inside the session record, so the
   * only assertion worth making reads it back through `getPendingPlanExecution`.
   *
   * An earlier version also mirrored it onto the managed session. That state is
   * impossible: `headerToMetadata` strips `pendingPlanExecution` before
   * `createManagedSession`, so no managed session in the product ever carries
   * it, and a test that invents one is validating fiction. The hydration at the
   * callback's commit is what has to make the write preserve it.
   */
  async function seedPendingPlan(): Promise<void> {
    await setPendingPlanExecution(root, SESSION_ID, 'plans/do-the-thing.md', 'draft text')
    // Fail loudly here rather than let the real assertion below pass vacuously
    // against state that was never written.
    expect(getPendingPlanExecution(root, SESSION_ID)?.planPath).toBe('plans/do-the-thing.md')
  }

  /**
   * Replace the managed session with one built from real `listSessions`
   * metadata — the startup path. If `headerToMetadata` strips a field, it is
   * missing here, which is the whole point.
   */
  function hydrateFromDisk(): Record<string, unknown> {
    const meta = listSessions(root).find((m) => m.id === SESSION_ID)!
    expect(meta).toBeDefined()
    const managed = createManagedSession(
      meta as never,
      { id: WORKSPACE_ID, name: 'Callback WS', rootPath: root, createdAt: Date.now() } as never,
    ) as unknown as Record<string, unknown>
    managed.messagesLoaded = true
    managed.messages = []
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(SESSION_ID, managed)
    return managed
  }

  it('delivers and commits the message', async () => {
    const managed = seed()
    const outcome = await sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID })

    expect(outcome).toMatchObject({ ok: true })
    const delivered = managed.messages.filter((m) => m.role === 'user')
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.content).toBe(BODY)
  })

  it('refuses a cross-workspace target without touching the session', async () => {
    const managed = seed()
    const outcome = await sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: 'ws_other' })

    expect(outcome).toMatchObject({ ok: false, code: 'session-not-found' })
    expect(managed.messages).toHaveLength(0)
  })

  it('refuses a busy target and leaves no message', async () => {
    const managed = seed({ isProcessing: true })
    const outcome = await sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID })

    expect(outcome).toMatchObject({ ok: false, code: 'session-busy' })
    expect(managed.messages).toHaveLength(0)
  })

  it('refuses an archived target and leaves no message', async () => {
    const managed = seed({ isArchived: true })
    const outcome = await sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID })

    expect(outcome).toMatchObject({ ok: false, code: 'session-closed' })
    expect(managed.messages).toHaveLength(0)
  })

  it('refuses when already aborted, with no message and no mutation', async () => {
    const managed = seed()
    const controller = new AbortController()
    controller.abort()

    const outcome = await sm.tryDeliverPageCallback(SESSION_ID, BODY, {
      workspaceId: WORKSPACE_ID,
      signal: controller.signal,
    })

    expect(outcome).toMatchObject({ ok: false, code: 'cancelled' })
    expect(managed.messages).toHaveLength(0)
  })

  /**
   * The defect this exists for: `sendMessage` cleared pending plan execution
   * before it decided anything, so a callback about to be REFUSED still
   * destroyed a plan the user had not answered.
   *
   * Getting real coverage of it is fiddly, and an earlier version of this test
   * did not have any. It seeded a plan, called with an already-busy session,
   * and asserted survival — but `tryDeliverPageCallback` early-outs on that
   * state and never enters `sendMessage` at all, so the clearing code was never
   * reached. The delivery case was masked differently: `persistSession` writes
   * managed state back, restoring the field even when the clear had run. Both
   * passed with the defect injected.
   *
   * So this drives a refusal at the GUARD — inside `sendMessage`, past the
   * point the clear would have executed — by making the session read idle at
   * the synchronous early-out and busy at the guard.
   */
  it('never clears pending plan execution when the guard refuses inside sendMessage', async () => {
    const managed = seed() as unknown as Record<string, unknown>
    await seedPendingPlan()

    // Make the session read idle at the synchronous early-out and busy at the
    // guard. That is precisely the state change the guard exists to catch, and
    // modelling it with an accessor is deterministic — a timer cannot be made
    // to land inside `ensureMessagesLoaded`, whose only await here is a
    // microtask.
    let reads = 0
    Object.defineProperty(managed, 'isProcessing', {
      configurable: true,
      get() { reads += 1; return reads > 1 },
    })

    const outcome = await sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID })

    // Refused INSIDE `sendMessage`, past the point the clearing code sits in
    // the preamble — which is what makes the assertion below meaningful.
    expect(reads).toBeGreaterThan(1)
    expect(outcome).toMatchObject({ ok: false, code: 'session-busy' })

    // A page's button is not the user moving on: the plan the user has not
    // answered survives a callback that was refused on its way through.
    const survived = getPendingPlanExecution(root, SESSION_ID)
    expect(survived).not.toBeNull()
    expect(survived!.planPath).toBe('plans/do-the-thing.md')
    expect(survived!.draftInputSnapshot).toBe('draft text')
  })

  /**
   * The delivery path, from the representation the product actually produces.
   *
   * This previously had no honest assertion available: `persistSession`
   * rebuilds the header from managed state, and `headerToMetadata` strips
   * `pendingPlanExecution` on the way in, so a delivered callback's write
   * destroyed a plan the user had not answered — not by clearing it, but by
   * writing a record that had never heard of it. Mirroring the field onto
   * managed made the old test pass by inventing a state the product cannot
   * reach. The fix hydrates it at the commit instead, so the assertion below is
   * about real behaviour.
   */
  it('preserves a pending plan across a callback turn and its later persists', async () => {
    seed()
    await seedPendingPlan()
    // Rebuild the managed session the way STARTUP does — from `listSessions`
    // metadata — so the mirror has to survive `headerToMetadata` rather than
    // being handed to it. Setting the field directly would bypass the very
    // projection that used to drop it.
    const managed = hydrateFromDisk()

    const outcome = await sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID })
    expect(outcome).toMatchObject({ ok: true })
    expect(getPendingPlanExecution(root, SESSION_ID)).not.toBeNull()

    // A callback turn writes more than once — title, labels, SDK id, token
    // usage. Every one of those rebuilds the header from managed state, so a
    // mirror that only survived the FIRST write would still lose the plan.
    ;(managed as unknown as { name: string }).name = 'a generated title'
    ;(sm as unknown as { persistSession(m: unknown): void }).persistSession(managed)
    await sm.flushSession(SESSION_ID)
    ;(managed as unknown as { labels: string[] }).labels = ['triage']
    ;(sm as unknown as { persistSession(m: unknown): void }).persistSession(managed)
    await sm.flushSession(SESSION_ID)

    const survived = getPendingPlanExecution(root, SESSION_ID)
    expect(survived).not.toBeNull()
    expect(survived!.planPath).toBe('plans/do-the-thing.md')
    expect(survived!.draftInputSnapshot).toBe('draft text')
  })

  it('never puts the pending plan on the wire, while persistence keeps it', async () => {
    seed()
    await seedPendingPlan()
    const managed = hydrateFromDisk()
    // The mirror is genuinely there in memory — this is not passing because the
    // hydration failed.
    expect(managed.pendingPlanExecution).toBeDefined()

    // `draftInputSnapshot` is whatever the user had typed and not sent. It
    // belongs on disk for recovery and nowhere else — this projection feeds
    // every session-list push, so shipping it would put unsent user text on the
    // wire for every session, repeatedly, to every connected client.
    const listed = sm.getSessions(WORKSPACE_ID).find((x) => x.id === SESSION_ID)!
    expect(listed).toBeDefined()
    expect((listed as unknown as Record<string, unknown>).pendingPlanExecution).toBeUndefined()
    expect(JSON.stringify(listed)).not.toContain('draft text')

    const single = await sm.getSession(SESSION_ID)
    expect((single as unknown as Record<string, unknown>).pendingPlanExecution).toBeUndefined()
    expect(JSON.stringify(single)).not.toContain('draft text')

    // ...and persistence still has it, which is the whole point of the mirror.
    expect(getPendingPlanExecution(root, SESSION_ID)?.draftInputSnapshot).toBe('draft text')
  })

  it('keeps the mirror in step when compaction completes', async () => {
    seed()
    await seedPendingPlan()
    const managed = hydrateFromDisk()
    expect((managed.pendingPlanExecution as { awaitingCompaction: boolean }).awaitingCompaction).toBe(true)

    await sm.markCompactionComplete(SESSION_ID)

    // Every owner of this state updates disk and mirror together. A stale
    // mirror here would have a later persist write `awaitingCompaction: true`
    // back — un-completing a compaction that had finished, and sending reload
    // recovery back to waiting for something that already happened.
    expect((managed.pendingPlanExecution as { awaitingCompaction: boolean }).awaitingCompaction).toBe(false)

    ;(managed as unknown as { name: string }).name = 'later write'
    ;(sm as unknown as { persistSession(m: unknown): void }).persistSession(managed)
    await sm.flushSession(SESSION_ID)

    expect(getPendingPlanExecution(root, SESSION_ID)?.awaitingCompaction).toBe(false)
  })

  it('keeps a dismissed plan absent across later persists', async () => {
    seed()
    await seedPendingPlan()
    const managed = hydrateFromDisk()

    // The user dismisses it through the owning API, which must clear BOTH — or
    // the next persist writes the dismissed plan straight back and offers to
    // resume work the user already moved past.
    await sm.clearPendingPlanExecution(SESSION_ID)
    expect(getPendingPlanExecution(root, SESSION_ID)).toBeNull()
    expect(managed.pendingPlanExecution).toBeUndefined()

    ;(managed as unknown as { name: string }).name = 'later write'
    ;(sm as unknown as { persistSession(m: unknown): void }).persistSession(managed)
    await sm.flushSession(SESSION_ID)

    expect(getPendingPlanExecution(root, SESSION_ID)).toBeNull()
  })

  it('reports durable:false when the write fails, and never claims otherwise', async () => {
    seed()

    // The queue catches its own write errors, so an unchecked flush resolves
    // just as happily after a failed write. Without the checked receipt the
    // page would be told its message was saved while the disk said otherwise.
    //
    // A REAL failure rather than a stubbed one: occupying the temp path with a
    // directory makes the actual write fail with EISDIR. Nothing here can quietly
    // stop reaching the path — if the injection ever stopped working the write
    // would succeed and this assertion would flip.
    mkdirSync(`${getSessionFilePath(root, SESSION_ID)}.tmp`, { recursive: true })

    const outcome = await sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID })
    // Delivered — the message is really in the transcript — but explicitly
    // not durable. Both halves matter: claiming failure would be as wrong as
    // claiming durability.
    expect(outcome).toMatchObject({ ok: true, durable: false })
    // And the claim matches the disk: the body never landed.
    expect(readFileSync(getSessionFilePath(root, SESSION_ID), 'utf-8')).not.toContain(BODY)
  })

  it('reports durable:true only when the write really succeeded', async () => {
    seed()
    const outcome = await sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID })

    expect(outcome).toMatchObject({ ok: true, durable: true })
    // And the message is genuinely on disk, not merely reported as such.
    const reloaded = readFileSync(getSessionFilePath(root, SESSION_ID), 'utf-8')
    expect(reloaded).toContain(BODY)
  })

  it('a NON-callback send still clears pending plan execution', () => {
    // The control for the test above. Without it, "the plan survived" would
    // pass just as happily if the clearing call had been deleted outright, and
    // the assertion would be about nothing. A user's own send is the caller
    // that legitimately means "I have moved on".
    const source = readFileSync(join(import.meta.dir, 'SessionManager.ts'), 'utf-8')
    expect(source).toContain('await this.clearStoredPendingPlan(managed)')
    // And the method really is the clear, not a same-named stub: naming both
    // halves keeps this honest if the wrapper is ever repointed.
    expect(source).toContain('return clearStoredPendingPlanExecution(managed.workspace.rootPath, managed.id)')
  })

  /**
   * Two callbacks racing one idle session. `isProcessing` cannot separate them:
   * a turn does not start until well after the message is pushed, so both see
   * an idle session, both pass the guard, and both commit — two page-authored
   * messages into one session, neither aware of the other.
   */
  it('serialises concurrent callbacks to the same session', async () => {
    const managed = seed()

    const [first, second] = await Promise.all([
      sm.tryDeliverPageCallback(SESSION_ID, 'first', { workspaceId: WORKSPACE_ID }),
      sm.tryDeliverPageCallback(SESSION_ID, 'second', { workspaceId: WORKSPACE_ID }),
    ])

    const outcomes = [first, second]
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1)
    const refused = outcomes.find((o) => !o.ok)!
    // Reported as busy, because from the loser's side that is what it is — a
    // turn is about to start — and distinguishing it would leak one page's
    // activity to another.
    expect(refused).toMatchObject({ ok: false, code: 'session-busy' })
    expect(managed.messages.filter((m) => m.role === 'user')).toHaveLength(1)
  })

  it('holds the reservation past the caller\'s answer, until the send settles', async () => {
    seed()
    const held = (sm as unknown as { pageCallbackReservations: Set<string> }).pageCallbackReservations

    // The caller is answered at durability. On a session's FIRST message
    // `sendMessage` then flushes again for title generation before
    // `setProcessing`, so a reservation released when the caller returns leaves
    // a window with `isProcessing` still false — and a second callback could
    // commit into it. The reservation must therefore outlive the answer.
    const outcome = await sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID })
    expect(outcome.ok).toBe(true)

    // Either still reserved, or already processing — never neither, which is
    // the state that admits an overlapping turn.
    const managed = (sm as unknown as { sessions: Map<string, { isProcessing: boolean }> }).sessions.get(SESSION_ID)!
    expect(held.has(SESSION_ID) || managed.isProcessing).toBe(true)
  })

  it('releases the reservation so a later callback can still be delivered', async () => {
    const managed = seed()

    await sm.tryDeliverPageCallback(SESSION_ID, 'first', { workspaceId: WORKSPACE_ID })

    // The reservation now outlives the caller's answer and is released when the
    // SEND settles, so let that settle before asserting release.
    await new Promise((r) => setTimeout(r, 50))

    // A delivery starts a turn, so the session is legitimately busy afterwards
    // — that is `session-busy` doing its job, not a leak. Clear it to isolate
    // the property under test: whether the RESERVATION was released.
    ;(managed as unknown as Record<string, unknown>).isProcessing = false

    // A reservation that leaked would make the session permanently un-callable,
    // which fails closed but is still a bug: the page's button stops working
    // with no way for the user to tell why.
    const later = await sm.tryDeliverPageCallback(SESSION_ID, 'second', { workspaceId: WORKSPACE_ID })

    expect(later).toMatchObject({ ok: true })
    expect(managed.messages.filter((m) => m.role === 'user')).toHaveLength(2)
  })

  it('releases the reservation after a REFUSED callback too', async () => {
    const managed = seed({ isArchived: true })
    await sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID })

    // The refusal path never reserved, so nothing should be held. Un-archive
    // and the next callback must work.
    ;(managed as unknown as Record<string, unknown>).isArchived = false
    await expect(sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID }))
      .resolves.toMatchObject({ ok: true })
  })

  it('does not wait for the whole turn — it resolves once the message is durable', async () => {
    seed()
    // `sendMessage` does not return until the agent turn completes. If this
    // primitive waited for that, every callback would be as slow as the turn it
    // started, the broker would hold its mutating queue slot throughout, and
    // its deadline could not help — the caller would be blocked on work that
    // had already succeeded. Durability is the last thing this promises.
    const started = Date.now()
    const outcome = await sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID })
    expect(outcome.ok).toBe(true)
    // Generous bound: the assertion is "does not await a turn", not a benchmark.
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('counts overlapping ordinary sends instead of sharing one flag', async () => {
    // Two user sends for one session share a key. With a Set, whichever
    // finished first deleted the shared entry while the other was still
    // pre-handoff, and a callback could commit alongside the survivor — the
    // exact overlap the announcement exists to prevent.
    const counts = (sm as unknown as { ordinarySendsInFlight: Map<string, number> }).ordinarySendsInFlight
    const announce = (sm as unknown as { announceOrdinarySend(id: string): void }).announceOrdinarySend.bind(sm)
    const withdraw = (sm as unknown as { withdrawOrdinarySend(id: string): void }).withdrawOrdinarySend.bind(sm)

    announce(SESSION_ID)
    announce(SESSION_ID)
    expect(counts.get(SESSION_ID)).toBe(2)

    withdraw(SESSION_ID)
    // One send finished; the other has not, so the session is still announced
    // and a callback must still stand down.
    expect(counts.has(SESSION_ID)).toBe(true)

    withdraw(SESSION_ID)
    expect(counts.has(SESSION_ID)).toBe(false)
    // Over-withdrawing must not go negative or resurrect an entry.
    withdraw(SESSION_ID)
    expect(counts.has(SESSION_ID)).toBe(false)
  })

  it('keeps refusing until every overlapping announcement is withdrawn', async () => {
    seed()
    const announce = (sm as unknown as { announceOrdinarySend(id: string): void }).announceOrdinarySend.bind(sm)
    const withdraw = (sm as unknown as { withdrawOrdinarySend(id: string): void }).withdrawOrdinarySend.bind(sm)

    // Two user sends outstanding. One finishing must not clear the
    // announcement for the other — with a flag it did, and a callback then
    // committed alongside the survivor.
    announce(SESSION_ID)
    announce(SESSION_ID)
    withdraw(SESSION_ID)

    await expect(sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID }))
      .resolves.toMatchObject({ ok: false, code: 'session-busy' })

    // Only when the second withdraws is the session free for a callback.
    withdraw(SESSION_ID)
    await expect(sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID }))
      .resolves.toMatchObject({ ok: true })
  })

  it('clears the accepted-turn marker when the send throws BEFORE the handover', async () => {
    const managed = seed() as unknown as Record<string, unknown>

    // Inject the throw where it actually matters: between the commit and the
    // `isProcessing` handover. The harness's own failure happens *after* the
    // handover, which already clears the marker — so using it would prove
    // nothing. `persistSessionChecked` sits squarely in the window.
    const restore = stubMethod('persistSessionChecked', () => () => {
      throw new Error('disk gone')
    })

    try {
      const outcome = await sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID })
      // Committed, but never persisted — so delivered and explicitly not durable.
      expect(outcome).toMatchObject({ ok: true, durable: false })
    } finally {
      restore()
    }
    await new Promise((r) => setTimeout(r, 50))

    // A marker left set with `isProcessing` false is the worst residue
    // available: every later user message queues behind a turn that will never
    // start, and the session goes quiet with no error the user can see.
    expect(managed.pageCallbackTurnPendingToken).toBeUndefined()
  })

  /**
   * User priority is a rule about WHEN, not a blanket precedence.
   *
   * Before a callback commits, the user wins and the callback stands down.
   * After it commits there is an accepted turn to be behind, so the user's
   * message queues rather than committing alongside it — otherwise two turns
   * start in one session.
   */
  it('queues a real user send that interleaves after a callback has committed', async () => {
    const managed = seed() as unknown as Record<string, unknown> & {
      messages: Array<{ role: string; content: string }>
      messageQueue: Array<{ message: string }>
      pageCallbackTurnPendingToken?: symbol
    }

    // Hold the callback inside its flush so the interleaving is real: the
    // callback has committed, its turn has not started, and the user send
    // arrives in exactly that window. Setting the marker by hand and then
    // sending would prove nothing about the ordering the product produces.
    let releaseFlush!: () => void
    const flushing = new Promise<void>((resolve) => { releaseFlush = resolve })
    // Wrap rather than replace: the real write still happens, and only the
    // RECEIPT is held, so the callback sits in the accepted-but-not-started
    // window with genuine state behind it.
    const restore = stubMethod('persistSessionChecked', (original) => (managed: never) => {
      const handle = original(managed) as WriteHandle
      return { generation: handle.generation, receipt: flushing.then(() => handle.receipt) }
    })

    // Since v0.16.2 sends to one session are ordered by upstream's admission
    // slot: the user send waits behind the callback until the callback's turn
    // has been claimed. Hold that turn open (no real backend in this suite) so
    // the user send meets it running and queues behind it, which is the
    // property: never committed alongside the accepted callback turn.
    let releaseTurn!: () => void
    const turnHeld = new Promise<void>((resolve) => { releaseTurn = resolve })
    const restoreTurn = stubMethod('setUpTurnAgent', () => async () => {
      await turnHeld
      throw new Error('test: turn released')
    })

    const callback = sm.tryDeliverPageCallback(SESSION_ID, 'from the page', { workspaceId: WORKSPACE_ID })

    // Wait for the real commit — the marker is set at the push, before the flush.
    for (let i = 0; i < 50 && managed.pageCallbackTurnPendingToken === undefined; i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    expect(managed.pageCallbackTurnPendingToken).toBeDefined()
    expect(managed.isProcessing).toBe(false)

    // A genuine user send, in the gap, through the ordinary path.
    const userSend = sm.sendMessage(SESSION_ID, 'from the user').catch(() => {})

    // Let it get past its own preamble awaits and reach the branch decision
    // WHILE the flush is still held. Releasing first would let the callback's
    // turn start, and the send would then queue on `isProcessing` — passing
    // this test without the marker ever being consulted.
    await new Promise((r) => setTimeout(r, 30))
    expect(managed.isProcessing).toBe(false)

    releaseFlush()
    await callback
    await userSend
    restore()

    // The user is never dropped — both messages exist — but the user's is
    // queued behind the accepted turn rather than committing alongside it.
    const users = managed.messages.filter((m) => m.role === 'user')
    expect(users.map((m) => m.content)).toContain('from the page')
    expect(users.map((m) => m.content)).toContain('from the user')
    // Specifically THAT message queued — a length check would pass on anything
    // happening to be in the queue, including the callback's own turn.
    expect(managed.messageQueue.map((e) => e.message)).toContain('from the user')
    releaseTurn()
    restoreTurn()
  })

  it('a stale reservation owner cannot release its successor', () => {
    const reserve = (sm as unknown as { reservePageCallback(id: string, t: symbol): symbol }).reservePageCallback.bind(sm)
    const release = (sm as unknown as { releasePageCallback(id: string, t: symbol): void }).releasePageCallback.bind(sm)
    const held = (sm as unknown as { pageCallbackReservations: Map<string, symbol> }).pageCallbackReservations

    const first = Symbol('A')
    const second = Symbol('B')
    reserve(SESSION_ID, first)
    // B takes over while A is still settling — A's deferred release must not
    // clear it, or the next send sees an idle session and commits alongside B.
    reserve(SESSION_ID, second)

    release(SESSION_ID, first)
    expect(held.get(SESSION_ID)).toBe(second)

    release(SESSION_ID, second)
    expect(held.has(SESSION_ID)).toBe(false)
  })

  it('resolves promptly with durable:false rather than waiting out the turn', async () => {
    seed()
    const restore = stubMethod('persistSessionChecked', () => () => ({
      generation: 1,
      receipt: Promise.resolve({ ok: false, error: 'ENOSPC: no space left on device' }),
    }))

    // Make everything AFTER the receipt slow, so "resolved at the receipt" and
    // "resolved when the send settled" are distinguishable rather than both
    // being instant in this harness. It has to be an ASYNC hold: a synchronous
    // spin blocks the event loop, so the already-resolved promise could not run
    // either way and the measurement would prove nothing.
    const smAny = sm as unknown as { getOrCreateAgent(...a: unknown[]): Promise<unknown> }
    const originalGetAgent = smAny.getOrCreateAgent.bind(sm)
    smAny.getOrCreateAgent = async () => {
      await new Promise((r) => setTimeout(r, 300))
      throw new Error('no agent in this harness')
    }

    try {
      const started = Date.now()
      const outcome = await sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID })
      // A write failure is an answer, and it has to come back at the moment it
      // is known. Resolving only on success left the caller to discover a disk
      // error by timing out, which makes it look like a slow turn — and lets
      // the broker's deadline record a timeout over a delivered message.
      expect(outcome).toMatchObject({ ok: true, durable: false })
      expect(Date.now() - started).toBeLessThan(250)
    } finally {
      smAny.getOrCreateAgent = originalGetAgent
      restore()
    }
  })

  it('queues a user send without claiming an interruption that never happened', async () => {
    const managed = seed() as unknown as Record<string, unknown> & {
      messageQueue: Array<{ message: string }>
      wasInterrupted?: boolean
      pageCallbackTurnPendingToken?: symbol
    }

    let releaseFlush!: () => void
    const flushing = new Promise<void>((resolve) => { releaseFlush = resolve })
    // Wrap rather than replace: the real write still happens, and only the
    // RECEIPT is held, so the callback sits in the accepted-but-not-started
    // window with genuine state behind it.
    const restore = stubMethod('persistSessionChecked', (original) => (managed: never) => {
      const handle = original(managed) as WriteHandle
      return { generation: handle.generation, receipt: flushing.then(() => handle.receipt) }
    })

    // Since v0.16.2 sends to one session are ordered by upstream's admission
    // slot: the user send waits behind the callback until the callback's turn
    // has been claimed. Hold that turn open (no real backend in this suite) so
    // the user send meets it running and queues behind it, which is the
    // property: never committed alongside the accepted callback turn.
    let releaseTurn!: () => void
    const turnHeld = new Promise<void>((resolve) => { releaseTurn = resolve })
    const restoreTurn = stubMethod('setUpTurnAgent', () => async () => {
      await turnHeld
      throw new Error('test: turn released')
    })

    const callback = sm.tryDeliverPageCallback(SESSION_ID, 'from the page', { workspaceId: WORKSPACE_ID })
    for (let i = 0; i < 50 && managed.pageCallbackTurnPendingToken === undefined; i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    const userSend = sm.sendMessage(SESSION_ID, 'from the user').catch(() => {})
    await new Promise((r) => setTimeout(r, 30))

    releaseFlush()
    await callback
    await userSend
    restore()

    expect(managed.messageQueue.map((e) => e.message)).toContain('from the user')
    // No turn was running, so nothing was interrupted. Claiming otherwise makes
    // the replayed turn inject "your previous response was interrupted" in
    // front of a turn that had not started.
    expect(managed.wasInterrupted).toBeFalsy()
    releaseTurn()
    restoreTurn()
  })

  it('stands down for an announced ordinary send', async () => {
    seed()
    ;(sm as unknown as { announceOrdinarySend(id: string): void }).announceOrdinarySend(SESSION_ID)

    // A page yields to a person. The reverse never happens: nothing consults
    // this set on a user's behalf, so no user send is ever delayed by it.
    await expect(sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID }))
      .resolves.toMatchObject({ ok: false, code: 'session-busy' })
  })

  it('signals commit before it resolves, and reports durability separately', async () => {
    seed()
    const events: string[] = []

    const outcome = await sm.tryDeliverPageCallback(SESSION_ID, BODY, {
      workspaceId: WORKSPACE_ID,
      onCommitted: () => events.push('committed'),
    })

    // Commit is phase one and must have already fired by the time the caller
    // gets an answer — that ordering is what lets the broker stop treating the
    // action as cancellable before it can possibly be cancelled.
    expect(events).toEqual(['committed'])
    expect(outcome.ok).toBe(true)
    // Phase two is reported, not assumed. In this harness the flush fails (no
    // session platform), which is exactly the case worth distinguishing: the
    // message is real and live, but it is not on disk.
    expect(outcome).toHaveProperty('durable')
  })

  it('never blocks a callback to a DIFFERENT session', async () => {
    // The reservation is per session, not global: one page's in-flight callback
    // must not make every other session un-callable.
    seed()
    const otherId = 'sess_callback_other'
    const other = createManagedSession(
      { id: otherId, name: 'Other', sessionStatus: 'todo', createdAt: Date.now() },
      { id: WORKSPACE_ID, name: 'Callback WS', rootPath: root, createdAt: Date.now() } as never,
    ) as unknown as Record<string, unknown>
    other.messagesLoaded = true
    other.messages = []
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(otherId, other)

    const [a, b] = await Promise.all([
      sm.tryDeliverPageCallback(SESSION_ID, 'one', { workspaceId: WORKSPACE_ID }),
      sm.tryDeliverPageCallback(otherId, 'two', { workspaceId: WORKSPACE_ID }),
    ])
    expect(a).toMatchObject({ ok: true })
    expect(b).toMatchObject({ ok: true })
  })

  it('does not retry a Page callback turn after an auth failure', async () => {
    const managed = seed() as unknown as Record<string, unknown>
    await sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID })

    // The retry path resends `lastSentMessage` verbatim after refreshing the
    // token. For a callback that would re-deliver page-authored text with NO
    // grant validation, NO activation ticket and NO consent — the entire
    // authorization chain is upstream of `sendMessage` and is not re-run.
    expect(managed.lastSentWasPageCallback).toBe(true)
    const retried = (sm as unknown as {
      attemptAuthRetry(id: string, m: unknown, ws: string): boolean
    }).attemptAuthRetry(SESSION_ID, managed, WORKSPACE_ID)
    expect(retried).toBe(false)
  })

  it('never leaves the internal delivery seam on replayable options', async () => {
    const managed = seed()
    await sm.tryDeliverPageCallback(SESSION_ID, BODY, { workspaceId: WORKSPACE_ID })

    // `lastSentOptions` is replayed verbatim by the auth-retry path. A closure
    // surviving onto it would either be dropped by serialization (silently
    // disabling the guard) or re-run against a world that has moved on.
    expect(managed.lastSentOptions?.pageCallback).toBeUndefined()
    expect(JSON.stringify(managed.lastSentOptions ?? {})).not.toContain('pageCallback')
  })

  /**
   * An abort that lands after the commit must not unsay a delivered message.
   * The commit hook fires before `flushSession`, so this is the window that
   * would otherwise audit real work as a timeout.
   */
  it('reports success for an abort that lands after the commit', async () => {
    const managed = seed()
    const controller = new AbortController()

    const outcome = await sm.tryDeliverPageCallback(SESSION_ID, BODY, {
      workspaceId: WORKSPACE_ID,
      signal: controller.signal,
    })
    controller.abort()

    expect(outcome).toMatchObject({ ok: true })
    expect(managed.messages.filter((m) => m.role === 'user')).toHaveLength(1)
  })

  /**
   * The adjacency itself, pinned against the source.
   *
   * Every behavioral test above passes just as happily with an `await` inserted
   * between the guard and the push — the window it opens is a race, and races
   * do not fail deterministically. So the structural property is asserted
   * directly: whatever else changes in `sendMessage`, nothing may yield between
   * the veto and the commit.
   */
  it('has no await between the delivery guard and the message commit', () => {
    const source = readFileSync(join(import.meta.dir, 'SessionManager.ts'), 'utf-8')

    const guardAt = source.indexOf('const vetoed = pageCallback?.guard()')
    const commitAt = source.indexOf('pageCallback.markCommitted()')
    expect(guardAt).toBeGreaterThan(-1)
    expect(commitAt).toBeGreaterThan(guardAt)

    // The mid-stream branch sits between the two textually but is unreachable
    // for a callback: the guard refuses `session-busy`, so `isProcessing` is
    // false by the time control gets here. Excising it by brace-matching keeps
    // the assertion about the path a callback ACTUALLY takes — and keeps it
    // honest, because a slice that quietly ignored a reachable branch would
    // pass while the window was wide open.
    const branchAt = source.indexOf('if (managed.isProcessing || managed.pageCallbackTurnPending', guardAt)
    expect(branchAt).toBeGreaterThan(guardAt)
    expect(branchAt).toBeLessThan(commitAt)

    let depth = 0
    let branchEnd = -1
    for (let i = source.indexOf('{', branchAt); i < commitAt; i++) {
      if (source[i] === '{') depth++
      else if (source[i] === '}') {
        depth--
        if (depth === 0) { branchEnd = i + 1; break }
      }
    }
    expect(branchEnd).toBeGreaterThan(branchAt)

    const reachable = source.slice(guardAt, branchAt) + source.slice(branchEnd, commitAt)
    // Comments discuss awaits by name; strip them before looking for real ones.
    const code = reachable
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
      .join('\n')

    expect(code).not.toMatch(/\bawait\b/)
    expect(code).not.toMatch(/\byield\b/)

    // And the branch really is unreachable for a callback, which is the premise
    // the excision rests on: the guard refuses busy before control gets here.
    const guards = readFileSync(join(import.meta.dir, 'page-callback-guards.ts'), 'utf-8')
    expect(guards).toContain("if (target.isProcessing) return 'session-busy'")
  })

  /**
   * The same property on the other side of the guard: for the callback path,
   * nothing may mutate session state before the veto runs.
   */
  it('performs no state mutation before the delivery guard on the callback path', () => {
    const source = readFileSync(join(import.meta.dir, 'SessionManager.ts'), 'utf-8')
    // Anchored on the method that CONTAINS the guard. SUV-0066 split the
    // admitted-send body out into `runAdmittedSend`; the v0.16.2 merge moved
    // it on into `sendAdmittedMessage`, which runs inside upstream's
    // per-session admission slot. Anchoring on an outer method makes the slice
    // span the slot helpers too, and their awaits then read as yields on the
    // callback path — a failure that says nothing about the property under test.
    const sendAt = source.indexOf('  private async sendAdmittedMessage(')
    const guardAt = source.indexOf('const vetoed = pageCallback?.guard()')
    expect(sendAt).toBeGreaterThan(-1)
    expect(guardAt).toBeGreaterThan(sendAt)

    const preamble = source.slice(sendAt, guardAt)

    // Brace-match EVERY `if (!pageCallback)` block, the same way the adjacency
    // test matches the mid-stream branch. A `lastIndexOf` search would only
    // prove a branch opens somewhere earlier in the file — it would keep
    // passing with every mutation moved out after the closing brace, which is
    // exactly the regression this is meant to catch.
    //
    // All of them, not the first: the preamble legitimately carries more than
    // one exempt branch, because the mutations do not all belong at the same
    // point. Clearing the stored plan is irreversible, so it sits below the
    // shutdown refusal point while pinning the host and claiming the retry slot
    // sit above it. Matching only the first branch would quietly stop checking
    // whichever mutations moved into a later one.
    const branches: Array<[number, number]> = []
    for (let from = 0; ;) {
      const branchAt = preamble.indexOf('if (!pageCallback) {', from)
      if (branchAt === -1) break
      let depth = 0
      let branchEnd = -1
      for (let i = preamble.indexOf('{', branchAt); i < preamble.length; i++) {
        if (preamble[i] === '{') depth++
        else if (preamble[i] === '}') {
          depth--
          if (depth === 0) { branchEnd = i + 1; break }
        }
      }
      expect(branchEnd).toBeGreaterThan(branchAt)
      branches.push([branchAt, branchEnd])
      from = branchEnd
    }
    expect(branches.length).toBeGreaterThan(0)

    const insideBranch = branches.map(([s, e]) => preamble.slice(s, e)).join('\n')
    let outsideBranch = ''
    let cursor = 0
    for (const [s, e] of branches) { outsideBranch += preamble.slice(cursor, s); cursor = e }
    outsideBranch += preamble.slice(cursor)

    // Each of these mutates: pins the browser host, claims the retry slot, or
    // deletes a stored plan. All three must sit INSIDE a non-callback branch
    // and nowhere else before the guard.
    //
    // The plan clear is named by its METHOD rather than the free function it
    // wraps, because the method is the seam `quit-flush.test.ts` holds open to
    // prove a quit landing mid-clear still finishes. Asserting the free
    // function here would pass just as happily with that seam inlined away.
    for (const mutation of [
      'this.setLastMessageClientId(',
      'claimAutoRetryPending(',
      'this.clearStoredPendingPlan(',
    ]) {
      expect(insideBranch).toContain(mutation)
      expect(outsideBranch).not.toContain(mutation)
    }

    // And the callback path's one permitted await really is the only one.
    const callbackReachable = outsideBranch
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
      .join('\n')
    expect(callbackReachable.match(/\bawait\b/g) ?? []).toHaveLength(1)
    expect(callbackReachable).toContain('await this.ensureMessagesLoaded(managed)')
  })
})

/**
 * A page callback must never land in sendMessage's queue branch. When a queued
 * replay is due on an idle session (`pendingQueueReplays > 0`), upstream's
 * admission queues any send behind it; a callback there would be persisted and
 * run as a turn while `tryDeliverPageCallback` reported it refused. Invariant:
 * delivered iff reported delivered. The callback is refused as `session-busy`
 * before anything commits, and a retry once the replay has drained is
 * delivered exactly once and reported committed.
 */
describe('page callback behind a due queued replay', () => {
  const WS = 'ws_cb_replay'
  type Any = any // eslint-disable-line @typescript-eslint/no-explicit-any
  let root: string
  let sm: SessionManager
  let inner: Any

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cb-replay-'))
    mkdirSync(join(root, 'statuses'), { recursive: true })
    sm = new SessionManager()
    inner = sm as Any
    spyOn(backendFactory, 'resolveSessionConnection').mockReturnValue({ providerType: 'pi', midStreamBehavior: 'queue' } as Any)
  })

  afterEach(() => {
    mock.restore()
    sessionPersistenceQueue.reopenAfterFlushAll()
    rmSync(root, { recursive: true, force: true })
  })

  function seed(id: string, opts: { cold?: boolean; diskMessages?: Any[] } = {}) {
    const filePath = getSessionFilePath(root, id)
    mkdirSync(dirname(filePath), { recursive: true })
    writeSessionJsonl(filePath, {
      id, workspaceRootPath: root, name: 'cb', sessionStatus: 'todo',
      createdAt: Date.now(), lastUsedAt: Date.now(), messages: opts.diskMessages ?? [],
    } as unknown as StoredSession)
    const managed = createManagedSession(
      { id, name: 'cb', sessionStatus: 'todo', createdAt: Date.now() },
      { id: WS, name: 'cb', rootPath: root, createdAt: Date.now() } as never,
    ) as Any
    managed.messageQueue = []
    if (!opts.cold) { managed.messagesLoaded = true; managed.messages = [] }
    inner.sessions.set(id, managed)
    return managed
  }

  function gatedAgent() {
    const calls: string[] = []
    const gates: Array<PromiseWithResolvers<void>> = []
    const agent = {
      getModel: () => 'claude-sonnet-4-6',
      setAllSources: () => {},
      getSessionId: () => 'sdk-session',
      chat: async function* (message: string) {
        const gate = Promise.withResolvers<void>()
        calls.push(message)
        gates.push(gate)
        await gate.promise
        yield { type: 'complete' }
      },
    }
    inner.getOrCreateAgent = async () => agent
    return { calls, gates }
  }

  async function until(cond: () => boolean, label: string, ms = 4000) {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (cond()) return
      await new Promise(r => setTimeout(r, 2))
    }
    throw new Error(`timed out waiting for: ${label}`)
  }
  const tick = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)) }
  const pageText = (m: Any) => m.messages.filter((x: Any) => x.content === 'page button text').length

  /** Hold onProcessingStopped's tail open at its first await (browser visuals clear). */
  function holdStopTail() {
    const held: Array<PromiseWithResolvers<void>> = []
    let armed = true
    inner.getBrowserPaneManagerForSession = () => ({
      clearVisualsForSession: async () => {
        if (!armed) return
        const g = Promise.withResolvers<void>()
        held.push(g)
        await g.promise
      },
      unbindAllForSession: () => {},
    })
    return { held, disarm: () => { armed = false; held.forEach(h => h.resolve()) } }
  }

  async function retryDeliversOnce(m: Any, calls: string[], gates: Array<PromiseWithResolvers<void>>) {
    let committed = false
    const retry = await sm.tryDeliverPageCallback(m.id, 'page button text', { workspaceId: WS, onCommitted: () => { committed = true } })
    expect(retry.ok).toBe(true)
    expect(committed).toBe(true)
    await until(() => calls.includes('page button text'), 'retry turn')
    gates[gates.length - 1]!.resolve()
    await until(() => !m.isProcessing, 'idle after retry'); await tick()
    expect(pageText(m)).toBe(1)
    expect(calls.filter(c => c === 'page button text').length).toBe(1)
  }

  it('cold session holding a recovered queued message: refused as busy, nothing persisted, retry delivered once', async () => {
    const m = seed('cb_cold', { cold: true, diskMessages: [{ type: 'user', id: 'm-q', content: 'queued before quit', isQueued: true, timestamp: 1 }] })
    const { calls, gates } = gatedAgent()
    let committed = false
    const result = await sm.tryDeliverPageCallback(m.id, 'page button text', { workspaceId: WS, onCommitted: () => { committed = true } })
    expect(result).toEqual({ ok: false, code: 'session-busy' })
    expect(committed).toBe(false)
    await until(() => calls.length >= 1, 'recovered replay turn')
    gates[0]!.resolve()
    await until(() => !m.isProcessing && (m.pendingQueueReplays ?? 0) === 0, 'replay drained'); await tick()
    expect(pageText(m)).toBe(0)
    expect(calls).toEqual(['queued before quit'])
    await retryDeliversOnce(m, calls, gates)
  }, 20000)

  it('warm session between a turn ending and its queued replay claiming: refused as busy, retry delivered once', async () => {
    const m = seed('cb_warm')
    const { calls, gates } = gatedAgent()
    const tail = holdStopTail()
    const pA = sm.sendMessage(m.id, 'A')
    await until(() => calls.length === 1, 'A running')
    await sm.sendMessage(m.id, 'queued user msg')
    gates[0]!.resolve()
    await until(() => tail.held.length === 1, 'A tail held')
    expect(m.isProcessing).toBe(false)
    const result = await sm.tryDeliverPageCallback(m.id, 'page button text', { workspaceId: WS })
    expect(result).toEqual({ ok: false, code: 'session-busy' })
    tail.disarm()
    await until(() => calls.length === 2, 'replay'); gates[1]!.resolve()
    await pA
    await until(() => !m.isProcessing && (m.pendingQueueReplays ?? 0) === 0, 'replay drained'); await tick()
    expect(pageText(m)).toBe(0)
    expect(calls).toEqual(['A', 'queued user msg'])
    await retryDeliversOnce(m, calls, gates)
  }, 20000)
})
