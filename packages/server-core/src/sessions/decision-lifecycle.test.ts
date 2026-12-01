import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveSession } from '../../../shared/src/sessions/storage.ts'
import * as backendFactory from '../../../shared/src/agent/backend/factory.ts'
import * as midTurnMessages from '../decisions/mid-turn-messages.ts'
import * as smartTitles from '../decisions/smart-titles.ts'
import * as semanticLabels from '../decisions/semantic-labels.ts'
import * as suggestions from '../decisions/suggestions.ts'
import { SessionManager, createManagedSession, isInQueuedContinuation } from './SessionManager.ts'

const tick = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)) }
async function waitFor(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  if (!condition()) throw new Error(`timed out waiting for ${what}`)
}

// Session-lifecycle guarantees around the decision points: ordering, no aborts from a decided
// steer, no turn after a stop, merges by reference, and user renames win over refreshes.
describe('decision points in the session lifecycle', () => {
  let tmpRoot: string
  let sm: SessionManager

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-decision-lifecycle-'))
    sm = new SessionManager()
    // Hermetic: never read the developer's decision-layer settings.
    ;(sm as any).decisionFeatureActive = () => false
    ;(sm as any).persistSession = () => {}
    ;(sm as any).flushSession = async () => {}
    sm.setEventSink(() => {})
  })

  afterEach(() => {
    mock.restore()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  async function session(id: string) {
    const workspace = { id: 'ws-test', name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    const managed = createManagedSession({ id, name: 'lifecycle test' }, workspace as never, { messagesLoaded: true })
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, managed)
    await saveSession({ id, workspaceRootPath: tmpRoot, createdAt: 1, lastUsedAt: 1, messages: [], tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 } } as any)
    return managed
  }

  describe('mid-turn messages', () => {
    function liveAgent(opts: { canSteer: () => boolean }) {
      const redirects: string[] = []
      return {
        redirects,
        agent: { redirect: (message: string) => { redirects.push(message); return true }, canSteerNow: opts.canSteer } as any,
      }
    }

    it('records messages in send order at once, then steers only the one the model calls a correction', async () => {
      const managed = await session('order')
      managed.isProcessing = true
      const { agent, redirects } = liveAgent({ canSteer: () => true })
      managed.agent = agent
      ;(sm as any).decisionFeatureActive = (feature: string) => feature === 'midTurnMessages'
      ;(sm as any).markQueuedContinuation = async () => {}
      const answers = new Map<string, (delivery: 'steer' | 'queue') => void>()
      ;(sm as any).decideMidTurnDelivery = (_managed: unknown, message: string) => new Promise(resolve => answers.set(message, resolve))

      await sm.sendMessage(managed.id, 'also add a changelog entry')
      await sm.sendMessage(managed.id, 'wait, use tabs not spaces')
      // Both are recorded and queued before any decision is back.
      expect(managed.messages.filter(m => m.role === 'user').map(m => m.content)).toEqual(['also add a changelog entry', 'wait, use tabs not spaces'])
      expect(managed.messageQueue.map(entry => entry.message)).toEqual(['also add a changelog entry', 'wait, use tabs not spaces'])

      // Answers arrive in reverse order.
      answers.get('wait, use tabs not spaces')!('steer')
      answers.get('also add a changelog entry')!('queue')
      await tick()
      expect(redirects).toEqual(['wait, use tabs not spaces'])
      expect(managed.messageQueue.map(entry => entry.message)).toEqual(['also add a changelog entry'])
      expect(managed.messages.find(m => m.content === 'wait, use tabs not spaces')?.isQueued).toBe(false)
    })

    it('keeps a promoted recoverable steer durable until backend settlement', async () => {
      const managed = await session('promoted-durable')
      managed.isProcessing = true
      const { agent } = liveAgent({ canSteer: () => true })
      agent.takePendingSteers = () => []
      managed.agent = agent
      // ponytail: private test seam replaces only decisions and settlement; real send/queue code runs.
      const host = sm as unknown as {
        decisionFeatureActive(feature: string): boolean
        markQueuedContinuation(): Promise<void>
        decideMidTurnDelivery(): Promise<'steer'>
        recoverPendingSteers(m: typeof managed): void
      }
      host.decisionFeatureActive = feature => feature === 'midTurnMessages'
      host.markQueuedContinuation = async () => {}
      let decide!: (value: 'steer') => void
      host.decideMidTurnDelivery = () => new Promise(resolve => { decide = resolve })
      await sm.sendMessage(managed.id, 'correct that')
      const payload = managed.messageQueue[0]!
      const message = managed.messages.find(m => m.id === payload.messageId)!
      expect(message.isQueued).toBe(true)
      decide('steer')
      await tick()
      expect(managed.messageQueue).toHaveLength(0)
      expect(managed.acceptedSteers?.get(message.id)).toBe(payload)
      expect(message.isQueued).toBe(true)
      expect(message.queuedSkillSlugs).toBeUndefined()
      host.recoverPendingSteers(managed)
      expect(message.isQueued).toBe(false)
      expect(message.queuedSkillSlugs).toBeUndefined()
      expect(managed.acceptedSteers?.size).toBe(0)
    })

    it('never steers when the backend cannot take a steer right now, or the turn has ended', async () => {
      spyOn(backendFactory, 'resolveSessionConnection').mockReturnValue({ providerType: 'anthropic', midStreamBehavior: 'queue' } as any)
      const managed = await session('steer-guard')
      managed.isProcessing = true
      let canSteer = false
      const { agent, redirects } = liveAgent({ canSteer: () => canSteer })
      managed.agent = agent
      ;(sm as any).decisionFeatureActive = (feature: string) => feature === 'midTurnMessages'
      ;(sm as any).markQueuedContinuation = async () => {}
      let answer!: (delivery: 'steer') => void
      ;(sm as any).decideMidTurnDelivery = () => new Promise(resolve => { answer = resolve })

      await sm.sendMessage(managed.id, 'fix the typo first')
      answer('steer')
      await tick()
      expect(redirects).toEqual([])
      expect(managed.messageQueue.map(entry => entry.message)).toEqual(['fix the typo first'])

      canSteer = true
      await sm.sendMessage(managed.id, 'and rename the file')
      managed.processingGeneration++  // that turn ended and a new one began before the answer
      answer('steer')
      await tick()
      expect(redirects).toEqual([])
      expect(managed.messageQueue.map(entry => entry.message)).toEqual(['fix the typo first', 'and rename the file'])

      await sm.sendMessage(managed.id, 'use tabs')
      answer('steer')
      await tick()
      expect(redirects).toEqual(['use tabs'])
    })

    // Found in a harness test run: "call it X" was steered while "when you create the event
    // later," replayed alone, so the agent read the second half as "create the event now".
    describe('a message split over two sends', () => {
      const FIRST = 'when you create the calendar event later,'
      const SECOND = 'call it "Balaton team day" and don\'t invite anyone yet'

      async function splitSend() {
        const managed = await session('split')
        managed.isProcessing = true
        const { agent, redirects } = liveAgent({ canSteer: () => true })
        managed.agent = agent
        ;(sm as any).decisionFeatureActive = (feature: string) => feature === 'midTurnMessages'
        const deliveries = new Map<string, (delivery: 'steer' | 'queue') => void>()
        ;(sm as any).decideMidTurnDelivery = (_managed: unknown, message: string) => new Promise(resolve => deliveries.set(message, resolve))
        const continuations: Array<(same: boolean) => void> = []
        spyOn(midTurnMessages, 'isContinuation').mockImplementation(() => new Promise(resolve => continuations.push(resolve)))
        await sm.sendMessage(managed.id, FIRST)
        await sm.sendMessage(managed.id, SECOND)
        return { managed, redirects, deliveries, continuations }
      }

      it('waits for the continuation check before steering the second half', async () => {
        const { managed, redirects, deliveries, continuations } = await splitSend()
        deliveries.get(FIRST)!('queue')
        deliveries.get(SECOND)!('steer')  // the steer answer comes back first
        await tick()
        expect(redirects).toEqual([])
        continuations[0]!(true)
        await tick()
        expect(redirects).toEqual([])
        expect(managed.messageQueue.map(entry => entry.message)).toEqual([FIRST, SECOND])
        expect(managed.messageQueue[1]!.mergeWith).toBe(managed.messageQueue[0])

        const replays: string[] = []
        ;(sm as any).sendAdmittedMessage = async (_admission: unknown, _endAdmission: unknown, _id: string, message: string) => { replays.push(message) }
        managed.isProcessing = false  // the turn ended
        ;(sm as any).processNextQueuedMessage(managed.id)
        await tick()
        expect(replays).toEqual([`${FIRST}\n\n${SECOND}`])
      })

      it('does not steer the first half once a later message is known to continue it', async () => {
        const { redirects, deliveries, continuations } = await splitSend()
        continuations[0]!(true)
        await tick()
        deliveries.get(FIRST)!('steer')
        deliveries.get(SECOND)!('steer')
        await tick()
        expect(redirects).toEqual([])
      })

      it('steers the second half on its own when it is a separate request', async () => {
        const { redirects, deliveries, continuations } = await splitSend()
        deliveries.get(FIRST)!('queue')
        continuations[0]!(false)
        deliveries.get(SECOND)!('steer')
        await tick()
        expect(redirects).toEqual([SECOND])
      })
    })

    it('recognises either half of a queued continuation', () => {
      const a = { message: 'A' }
      const b = { message: 'B', mergeWith: a }
      const c = { message: 'C' }
      expect(isInQueuedContinuation([a, b, c], a)).toBe(true)
      expect(isInQueuedContinuation([a, b, c], b)).toBe(true)
      expect(isInQueuedContinuation([a, b, c], c)).toBe(false)
      // The earlier half already left the queue (steered or replayed): nothing to keep together.
      expect(isInQueuedContinuation([b, c], b)).toBe(false)
    })
  })

  it('records whether the request used the suggested source once it is over, across an activation retry', async () => {
    const managed = await session('suggestion-use')
    const followUps: Array<{ used: string[] }> = []
    spyOn(suggestions, 'suggestionFollowUp').mockImplementation((_trace, used) => { followUps.push({ used: [...used] }) })
    const calendar = { kind: 'source' as const, slug: 'google-calendar', name: 'Google Calendar', description: 'Calendar', path: '/ws/sources/google-calendar' }
    managed.suggestionTrace = { trace: { result: {} as never, choice: calendar, hinted: false, candidates: [calendar] }, used: new Set() }

    await (sm as any).processEvent(managed, { type: 'tool_start', toolName: 'mcp__session__source_test', toolUseId: 't1', input: { sourceSlug: 'google-calendar' } })
    // The activation schedules a hidden re-send of the request: not over yet.
    managed.autoRetryTimer = setTimeout(() => {}, 60_000)
    await (sm as any).onProcessingStopped(managed.id, 'complete')
    expect(followUps).toEqual([])
    clearTimeout(managed.autoRetryTimer)
    managed.autoRetryTimer = undefined

    await (sm as any).onProcessingStopped(managed.id, 'complete')
    expect(followUps).toEqual([{ used: ['source:google-calendar'] }])
    expect(managed.suggestionTrace).toBeUndefined()
  })

  it('keeps the suggestion follow-up open while an auth retry re-sends the request', async () => {
    const managed = await session('suggestion-auth-retry')
    const followUps: Array<{ used: string[] }> = []
    spyOn(suggestions, 'suggestionFollowUp').mockImplementation((_trace, used) => { followUps.push({ used: [...used] }) })
    const calendar = { kind: 'source' as const, slug: 'google-calendar', name: 'Google Calendar', description: 'Calendar', path: '/ws/sources/google-calendar' }
    managed.suggestionTrace = { trace: { result: {} as never, choice: calendar, hinted: false, candidates: [calendar] }, used: new Set() }

    // The failed attempt's chat loop stops while the resend is still scheduled.
    managed.authRetryInProgress = true
    await (sm as any).onProcessingStopped(managed.id, 'interrupted')
    expect(followUps).toEqual([])
    expect(managed.suggestionTrace).toBeDefined()

    managed.authRetryInProgress = false
    await (sm as any).onProcessingStopped(managed.id, 'complete')
    expect(followUps).toEqual([{ used: [] }])
  })

  it('does not start a turn that was stopped during the pre-turn checks', async () => {
    const managed = await session('stop-before-start')
    const chats: string[] = []
    ;(sm as any).getOrCreateAgent = async () => ({
      getModel: () => 'claude-sonnet-4-6',
      setAllSources: () => {},
      getSessionId: () => 'sdk-session',
      chat: async function* (message: string) { chats.push(message); yield { type: 'complete' } },
    })
    let answer!: (value: { thinkingOverride: null; suggestionHint: null }) => void
    ;(sm as any).startPreTurnDecisions = () => new Promise(resolve => { answer = resolve })

    const sending = sm.sendMessage(managed.id, 'hello')
    await waitFor(() => typeof answer === 'function', 'the pre-turn checks')
    await sm.cancelProcessing(managed.id)
    answer({ thinkingOverride: null, suggestionHint: null })
    await sending

    expect(chats).toEqual([])
    expect(managed.isProcessing).toBe(false)
  })

  it('starts the next turn despite a stop flag a handoff left behind', async () => {
    const managed = await session('stale-stop')
    managed.stopRequested = true  // plan submission / auth handoffs end the turn without clearing it
    const chats: string[] = []
    ;(sm as any).getOrCreateAgent = async () => ({
      getModel: () => 'claude-sonnet-4-6',
      setAllSources: () => {},
      getSessionId: () => 'sdk-session',
      chat: async function* (message: string) { chats.push(message); yield { type: 'complete' } },
    })
    await sm.sendMessage(managed.id, 'go ahead')
    expect(chats).toEqual(['go ahead'])
  })

  it('merges queued continuations by reference, not by position', async () => {
    const managed = await session('merge')
    const replays: string[] = []
    ;(sm as any).sendAdmittedMessage = async (_admission: unknown, _endAdmission: unknown, _id: string, message: string) => { replays.push(message) }
    const a = { message: 'A', messageId: 'a' }
    const steer = { message: 'S', messageId: 's' }
    const b = { message: 'B', messageId: 'b', mergeWith: a }
    managed.messageQueue = [a, steer, b]
    ;(sm as any).processNextQueuedMessage(managed.id)
    ;(sm as any).processNextQueuedMessage(managed.id)
    await tick()
    expect(replays).toEqual(['A', 'S'])

    const c = { message: 'C', messageId: 'c' }
    const d = { message: 'D', messageId: 'd', mergeWith: c }
    managed.messageQueue = [c, d]
    ;(sm as any).processNextQueuedMessage(managed.id)
    await tick()
    expect(replays.at(-1)).toBe('C\n\nD')
    expect(managed.replayMergedIds?.get('c')).toEqual(['c', 'd'])
  })

  it('notifies automations with a complete snapshot when semantic labels arrive', async () => {
    const managed = await session('semantic-notify')
    managed.labels = ['existing']
    const snapshots: unknown[] = []
    ;(sm as any).automationSystems.set(tmpRoot, {
      updateSessionMetadata: async (id: string, next: unknown) => { snapshots.push({ id, next }) },
    })
    spyOn(semanticLabels, 'evaluateSemanticLabelsForMessage').mockResolvedValue([
      { labelId: 'new-label', value: '', matchedText: 'request', via: 'semantic' },
    ])
    await (sm as any).applySemanticAutoLabels(managed, 'request', [])
    expect(snapshots).toEqual([{ id: managed.id, next: {
      permissionMode: managed.permissionMode, labels: ['existing', 'new-label'],
      isFlagged: managed.isFlagged, sessionStatus: managed.sessionStatus, sessionName: managed.name,
    } }])
    await (sm as any).applySemanticAutoLabels(managed, 'request again', [])
    expect(snapshots).toHaveLength(1)
  })

  it('discards title regeneration after the shutdown freeze', async () => {
    const managed = await session('shutdown-title')
    managed.autoTitle = managed.name
    managed.messages.push({ id: 'u', role: 'user', content: 'a request', timestamp: 1 } as any)
    let answer!: (value: string) => void
    managed.agent = { regenerateTitle: () => new Promise<string>(resolve => { answer = resolve }) } as any
    let persisted = 0
    ;(sm as any).persistSession = () => { persisted++ }
    const title = managed.name
    const refresh = sm.refreshTitle(managed.id)
    await waitFor(() => !!answer, 'regeneration')
    ;(sm as any).shuttingDown = true
    answer('Late title')
    expect((await refresh).success).toBe(false)
    expect(managed.name).toBe(title)
    expect(managed.autoTitle).toBe(title)
    expect(persisted).toBe(0)
  })

  it('discards title drift and semantic labels when shutdown wins their awaits', async () => {
    const managed = await session('shutdown-decisions')
    managed.autoTitle = managed.name
    managed.labels = []
    managed.messages = Array.from({ length: 4 }, (_, i) => ({ id: `u${i}`, role: 'user', content: 'request', timestamp: i }))
    let drift!: (value: boolean) => void
    let smallTalk!: (value: boolean) => void
    let labels!: (value: Awaited<ReturnType<typeof semanticLabels.evaluateSemanticLabelsForMessage>>) => void
    spyOn(smartTitles, 'isSmallTalk').mockImplementation(() => new Promise(resolve => { smallTalk = resolve }))
    spyOn(smartTitles, 'titleNoLongerFits').mockImplementation(() => new Promise(resolve => { drift = resolve }))
    spyOn(semanticLabels, 'evaluateSemanticLabelsForMessage').mockImplementation(() => new Promise(resolve => { labels = resolve }))
    let mutations = 0
    ;(sm as any).refreshTitle = async () => { mutations++ }
    ;(sm as any).applyAutoLabelMatches = () => { mutations++ }
    const smallTalkWork = (sm as any).generateTitleUnlessSmallTalk(managed, 'hello')
    const titleWork = (sm as any).refreshTitleIfDrifted(managed)
    const labelWork = (sm as any).applySemanticAutoLabels(managed, 'request', [])
    await waitFor(() => !!drift && !!labels && !!smallTalk, 'decision requests')
    ;(sm as any).shuttingDown = true
    drift(true)
    smallTalk(true)
    labels([{ labelId: 'late-label', value: '', matchedText: 'request' }])
    await Promise.all([titleWork, labelWork, smallTalkWork])
    expect(mutations).toBe(0)
    expect(managed.titleDeferred).not.toBe(true)
    expect(managed.labels).toEqual([])
  })

  it('keeps a title the user set while an automatic refresh was generating', async () => {
    const managed = await session('rename')
    managed.name = 'Old automatic title'
    managed.messages.push({ id: 'u1', role: 'user', content: 'plan the release', timestamp: 1 } as any)
    managed.agent = {
      regenerateTitle: async () => {
        managed.name = 'My own title'
        return 'New automatic title'
      },
    } as any
    const result = await sm.refreshTitle(managed.id, { onlyIfName: 'Old automatic title' })
    expect(result.success).toBe(false)
    expect(managed.name).toBe('My own title')
  })
})
