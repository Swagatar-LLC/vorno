import { describe, expect, it } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { hostCapabilityDisabledMessage, PR_AUTO_FIX_AVAILABLE, PR_AUTO_MERGE_AVAILABLE } from '@craft-agent/core/host-capabilities'
import { registerPrWatchHandlers } from './pr-watch'

// SUV-0076 / key P1: auto-merge and auto-fix are off on this host. The RPC is the gate, not the renderer.
function register() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const touched: string[] = []
  const sessionManager = new Proxy({}, {
    get: (_t, prop: string | symbol) => {
      if (prop === 'waitForInit') return async () => {}
      if (prop === 'getSessions') return () => []
      if (prop === 'onTurnComplete') return () => {}
      if (prop === 'then') return undefined
      return () => { touched.push(String(prop)); return undefined }
    },
  })
  const server = { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { handlers.set(channel, fn) } }
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerPrWatchHandlers(server as any, { platform: { logger }, sessionManager } as any)
  return { handlers, touched }
}

describe('prWatch RPC host gates (P1)', () => {
  it('the constants are off in this build', () => {
    expect(PR_AUTO_MERGE_AVAILABLE).toBe(false)
    expect(PR_AUTO_FIX_AVAILABLE).toBe(false)
  })

  it('setAutoMerge enabled:true refuses without touching the session or GitHub', async () => {
    const { handlers, touched } = register()
    const result = await handlers.get(RPC_CHANNELS.prWatch.SET_AUTO_MERGE)!({ clientId: 'c' }, 's1', '7', true, 'squash')
    expect(result).toEqual({ ok: false, error: hostCapabilityDisabledMessage('PR auto-merge') })
    expect(touched).toEqual([])
  })

  it('setAutoMerge enabled:false also refuses while off, without touching the session or GitHub (R2 N8)', async () => {
    const { handlers, touched } = register()
    const origFetch = globalThis.fetch
    let fetched = 0
    globalThis.fetch = (async () => { fetched++; throw new Error('no network in tests') }) as unknown as typeof fetch
    try {
      const result = await handlers.get(RPC_CHANNELS.prWatch.SET_AUTO_MERGE)!({ clientId: 'c' }, 's1', '7', false)
      expect(result).toEqual({ ok: false, error: hostCapabilityDisabledMessage('PR auto-merge') })
    } finally {
      globalThis.fetch = origFetch
    }
    expect(touched).toEqual([])
    expect(fetched).toBe(0)
  })

  it('pr_set_auto_merge tool callback refuses for both values without resolving the registry', async () => {
    const { buildPrWatchToolCallbacks } = await import('../../pr-watch/tool-callbacks')
    let registryReads = 0
    const callbacks = buildPrWatchToolCallbacks({
      sessionId: 's1',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionManager: {} as any,
      getRegistry: () => { registryReads++; throw new Error('registry must not be used while off') },
    })
    for (const enabled of [true, false]) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await callbacks.setAutoMerge({ ref: '7', enabled } as any)
      expect(result).toEqual({ ok: false, error: hostCapabilityDisabledMessage('PR auto-merge') })
    }
    expect(registryReads).toBe(0)
  })

  it('setAutoFix enabled:true refuses without persisting anything', async () => {
    const { handlers, touched } = register()
    const result = await handlers.get(RPC_CHANNELS.prWatch.SET_AUTO_FIX)!({ clientId: 'c' }, 's1', 'github.com/acme/app#7', true)
    expect(result).toEqual({ ok: false, error: hostCapabilityDisabledMessage('PR auto-fix') })
    expect(touched).toEqual([])
  })
})
