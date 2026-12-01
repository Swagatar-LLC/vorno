/**
 * Claude Artifact publication is off in Vorno (factory-v0162 P2). The channel stays declared in
 * the protocol for wire compatibility, but no server-side handler is registered, so a direct call
 * is refused by the transport with CHANNEL_NOT_FOUND, whatever the workspace's Pages setting.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { isPagesEnabled } from '@craft-agent/shared/pages/capability'
import { WsRpcServer } from '../../transport/server'
import { WsRpcClient } from '../../transport/client'
import type { RpcServer } from '../../transport/types'
import type { HandlerDeps } from '../handler-deps'
import { HANDLED_CHANNELS, registerPagesHandlers } from './pages'

const CHANNEL = RPC_CHANNELS.pages.PUBLISH_CLAUDE_ARTIFACT
const TEST_TOKEN = 'test-token-with-enough-entropy-to-pass'
const teardown: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const fn of teardown.splice(0).reverse()) {
    try { await fn() } catch { /* best-effort */ }
  }
})

const deps = {
  platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  sessionManager: { notifyConfigFileChange() {}, enqueuePageThumbnail() {}, getSessions: () => [] },
} as unknown as HandlerDeps

/** A workspace root whose persisted config sets Pages on or off. */
function workspaceRoot(pagesEnabled: boolean): string {
  const root = mkdtempSync(join(tmpdir(), `claude-artifact-${pagesEnabled ? 'on' : 'off'}-`))
  writeFileSync(join(root, 'config.json'), JSON.stringify({ id: root, name: 'w', slug: 'w', defaults: { pages: { enabled: pagesEnabled } } }))
  teardown.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}

describe('pages:publishClaudeArtifact is not handled', () => {
  it('is still declared in the protocol (wire compatibility)', () => {
    expect(CHANNEL).toBe('pages:publishClaudeArtifact')
  })

  it('is absent from HANDLED_CHANNELS', () => {
    expect((HANDLED_CHANNELS as readonly string[]).includes(CHANNEL)).toBe(false)
  })

  for (const pagesEnabled of [true, false]) {
    it(`registers no handler for it (Pages ${pagesEnabled ? 'enabled' : 'disabled'})`, () => {
      const root = workspaceRoot(pagesEnabled)
      expect(isPagesEnabled(root)).toBe(pagesEnabled)
      const registered = new Map<string, unknown>()
      const server: RpcServer = {
        handle(channel, handler) { registered.set(channel, handler) },
        push() {},
        async invokeClient() { return undefined },
        hasClientCapability() { return false },
        findClientsWithCapability() { return [] },
      } as RpcServer
      registerPagesHandlers(server, deps)
      expect(registered.size).toBeGreaterThan(0)
      expect(registered.has(CHANNEL)).toBe(false)
      // Every other declared channel is still registered: only this one was removed.
      for (const channel of HANDLED_CHANNELS) expect(registered.has(channel)).toBe(true)
    })

    it(`a transport-level call gets CHANNEL_NOT_FOUND (Pages ${pagesEnabled ? 'enabled' : 'disabled'})`, async () => {
      const root = workspaceRoot(pagesEnabled)
      const server = new WsRpcServer({
        host: '127.0.0.1',
        port: 0,
        requireAuth: true,
        validateToken: async (t) => t === TEST_TOKEN,
        serverId: 'test',
      })
      registerPagesHandlers(server, deps)
      await server.listen()
      teardown.push(() => server.close())

      const client = new WsRpcClient(`ws://127.0.0.1:${server.port}`, {
        token: TEST_TOKEN,
        workspaceId: root,
        clientCapabilities: [],
        autoReconnect: false,
      })
      client.connect()
      teardown.push(() => client.destroy())
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('client never connected')), 2000)
        const off = client.onConnectionStateChanged((state) => {
          if (state.status === 'connected') { clearTimeout(t); off(); resolve() }
          else if (state.status === 'failed' || state.status === 'disconnected') { clearTimeout(t); off(); reject(new Error(`status=${state.status}`)) }
        })
      })

      let caught: unknown
      try {
        await client.invoke(CHANNEL, root, 'some-page')
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(Error)
      expect((caught as { code?: string }).code).toBe('CHANNEL_NOT_FOUND')
      expect((caught as Error).message).toContain('No handler for: pages:publishClaudeArtifact')
    })
  }
})
