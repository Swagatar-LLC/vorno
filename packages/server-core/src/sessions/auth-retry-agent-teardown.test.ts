import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SessionManager, createManagedSession } from './SessionManager.ts'

// Issue #195: every path that replaces a session's agent must tear the old one
// down, because the agent owns a memory provider and that provider may own a
// worker process. The idle sweep, archive, delete and runtime refresh go
// through dispose()/disposeForRestart(); the auth retry drops the reference
// instead, so the abandoned agent's worker is never retired.

describe('auth retry tears down the agent it replaces', () => {
  let tmpRoot: string
  let sm: SessionManager

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-auth-retry-teardown-'))
    sm = new SessionManager()
    ;(sm as any).decisionFeatureActive = () => false
    ;(sm as any).persistSession = () => {}
    ;(sm as any).flushSession = async () => {}
    sm.setEventSink(() => {})
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('disposes the old agent exactly once before the resend', async () => {
    const workspace = { id: 'ws_test', name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    const managed = createManagedSession({ id: 'auth-retry', name: 'auth retry' }, workspace as never, { messagesLoaded: true }) as any
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(managed.id, managed)

    const dispose = jest.fn()
    const disposeForRestart = jest.fn(async () => {})
    const destroy = jest.fn()
    const oldAgent = { dispose, disposeForRestart, destroy, isProcessing: () => false }
    managed.agent = oldAgent
    managed.lastSentMessage = 'retry me'

    let agentAtResend: unknown = 'not resent'
    ;(sm as any).sendMessage = async () => { agentAtResend = managed.agent }

    expect((sm as any).attemptAuthRetry(managed.id, managed, workspace.id)).toBe(true)
    for (let i = 0; i < 20 && agentAtResend === 'not resent'; i++) {
      await new Promise(resolve => setImmediate(resolve))
    }

    expect(agentAtResend).toBeNull()
    const teardowns = dispose.mock.calls.length + disposeForRestart.mock.calls.length + destroy.mock.calls.length
    expect(teardowns).toBe(1)
  })
})
