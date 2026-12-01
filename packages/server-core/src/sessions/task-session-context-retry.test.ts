import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveSession } from '../../../shared/src/sessions/storage.ts'
import { saveTaskSpec, type TaskSpec } from '../../../shared/src/tasks/index.ts'
import { TestAgent, createMockBackendConfig, createMockWorkspace } from '../../../shared/src/agent/__tests__/test-utils.ts'
import { SessionManager, createManagedSession } from './SessionManager.ts'

// PR #245 review r4749164915: a task session's first turn that ends before the model (a skill
// mention that does not resolve) used to consume the task context, so the corrected retry never
// carried the goal. Real SessionManager.sendMessage -> real BaseAgent.chat; TestAgent records what
// chatImpl, i.e. the model, receives.
describe('task session context after a turn that never reached the model', () => {
  let tmpRoot: string
  let sm: SessionManager

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-task-context-retry-'))
    sm = new SessionManager()
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  async function taskSession(id: string) {
    const spec: TaskSpec = {
      id: 'gitignore-it',
      title: 'Gitignore the workspace',
      goal: 'Add a .gitignore that covers build output.',
      acceptance_criteria: 'git status shows no build output.',
      runner: 'conduct',
      nodes: [{ id: 'main', title: 'Gitignore the workspace', prompt: 'x', kind: 'session' }],
    }
    saveTaskSpec(tmpRoot, spec)
    const workspace = createMockWorkspace({ id: 'ws-test', rootPath: tmpRoot })
    const managed = createManagedSession({ id, name: 'Gitignore the workspace', taskSlug: 'gitignore-it' }, workspace as never, { messagesLoaded: true })
    ;(sm as any).sessions.set(id, managed)
    await saveSession({ id, workspaceRootPath: tmpRoot, createdAt: 1, lastUsedAt: 1, messages: [], tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 } } as any)
    const agent = new TestAgent(createMockBackendConfig({ workspace }))
    ;(agent as any).getModel ??= () => 'test-model'
    ;(agent as any).setAllSources ??= () => {}
    ;(sm as any).getOrCreateAgent = async () => agent
    // Hermetic: the real pre-turn checks read the developer's decision-layer settings.
    ;(sm as any).startPreTurnDecisions = async () => ({ thinkingOverride: null, suggestionHint: null })
    const events: unknown[] = []
    sm.setEventSink((_channel: unknown, _target: unknown, event: unknown) => { events.push(event ?? _channel) })
    return { managed, agent, events }
  }

  it('resends the task context on the retry after a missing-skill turn, then only once', async () => {
    const { managed, agent, events } = await taskSession('missing-skill')

    await sm.sendMessage(managed.id, 'do the task [skill:no-such-skill]')
    expect(agent.chatCalls.length).toBe(0)
    expect(events.some(e => JSON.stringify(e).includes('Skill(s) not found'))).toBe(true)
    expect(managed.taskContextFingerprint).toBeUndefined()

    await sm.sendMessage(managed.id, 'do the task')
    expect(agent.chatCalls[0]!.message).toContain('Goal:\nAdd a .gitignore that covers build output.')
    expect(agent.chatCalls[0]!.message.endsWith('do the task')).toBe(true)
    expect(managed.taskContextFingerprint).toBeString()

    await sm.sendMessage(managed.id, 'thanks')
    expect(agent.chatCalls[1]!.message).toBe('thanks')
  })
})
