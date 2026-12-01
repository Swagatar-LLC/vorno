/**
 * R1-B2 (contract decision 5): PiAgent's real spawn path must
 *  - only fall back to the legacy (Anthropic) API key when the connection's provider is Anthropic
 *    (`mayUseLegacyKey`), and
 *  - build the child's environment with buildPiSubprocessEnv, which drops connection credentials
 *    something put into process.env after startup.
 * The subprocess is a real child that records its stdin JSONL and its environment.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAgent } from '../pi-agent.ts'
import { piDriver } from '../backend/internal/drivers/pi.ts'
import type { BackendConfig } from '../backend/types.ts'

const CANARY_KEY = 'CLAUDE_CODE_OAUTH_TOKEN'
const startupCanary = process.env[CANARY_KEY]
const LEGACY = 'legacy-anthropic-key-canary-r1b2'

const dirs: string[] = []
const agents: PiAgent[] = []

afterEach(() => {
  for (const a of agents.splice(0)) {
    try { a.destroy() } catch { /* ignore */ }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  if (startupCanary === undefined) delete process.env[CANARY_KEY]
  else process.env[CANARY_KEY] = startupCanary
})

function writeFakeServer(dir: string, logPath: string, envPath: string): string {
  const path = join(dir, 'fake-pi-server.js')
  writeFileSync(path, `
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(envPath)}, JSON.stringify(process.env));
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  fs.appendFileSync(${JSON.stringify(logPath)}, line + '\\n');
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'init') process.stdout.write(JSON.stringify({ type: 'ready', callbackPort: 0 }) + '\\n');
});
`)
  return path
}

function buildConfig(rootPath: string, serverPath: string, piAuthProvider: string): BackendConfig {
  const connection = {
    slug: 'pi-conn',
    name: 'Pi',
    providerType: 'pi',
    authType: 'api_key',
    piAuthProvider,
    createdAt: Date.now(),
  } as any
  const runtime = piDriver.buildRuntime({
    context: {
      provider: 'pi',
      authType: 'api_key',
      resolvedModel: 'some-model',
      capabilities: { needsHttpPoolServer: false },
      connection,
    } as any,
    coreConfig: {} as any,
    hostRuntime: {} as any,
    resolvedPaths: { piServerPath: serverPath, nodeRuntimePath: process.execPath } as any,
  })
  return {
    provider: 'pi',
    providerType: 'pi',
    authType: 'api_key',
    connectionSlug: 'pi-conn',
    workspace: { id: 'ws-b2', name: 'B2', rootPath } as any,
    session: { id: 'session-b2', workspaceRootPath: rootPath, createdAt: Date.now(), lastUsedAt: Date.now() } as any,
    isHeadless: true,
    runtime,
  } as any
}

async function waitFor(pred: () => boolean, ms = 10_000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error('timed out')
    await new Promise(r => setTimeout(r, 25))
  }
}

async function spawnAndRead(piAuthProvider: string): Promise<{ init: any; env: Record<string, string> }> {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'pi-b2-'))
  dirs.push(dir)
  const logPath = join(dir, 'stdin.jsonl')
  const envPath = join(dir, 'env.json')
  const agent = new PiAgent(buildConfig(dir, writeFakeServer(dir, logPath, envPath), piAuthProvider))
  agents.push(agent)
  ;(agent as any).getPiAuth = async () => undefined
  ;(agent as any).getApiKey = async () => LEGACY
  ;(agent as any).requestSetAutoCompaction = async () => true
  ;(agent as any).assertBackendSessionToolParity = () => {}
  ;(agent as any).syncProxyTools = () => {}

  await (agent as any).spawnSubprocess()
  await waitFor(() => existsSync(logPath) && readFileSync(logPath, 'utf8').includes('"init"') && existsSync(envPath))
  const init = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).find(m => m.type === 'init')
  return { init, env: JSON.parse(readFileSync(envPath, 'utf8')) }
}

describe('PiAgent spawn: legacy key and subprocess env (R1-B2)', () => {
  it('does not send the legacy Anthropic key to a non-Anthropic provider', async () => {
    const { init } = await spawnAndRead('openai')
    expect(init).toBeDefined()
    expect(JSON.stringify(init)).not.toContain(LEGACY)
  }, 20_000)

  it('still sends the legacy key to an Anthropic connection (flag reaches its consumer)', async () => {
    const { init } = await spawnAndRead('anthropic')
    expect(init.apiKey).toBe(LEGACY)
  }, 20_000)

  it('builds the child env with buildPiSubprocessEnv: post-startup credentials do not leak', async () => {
    process.env[CANARY_KEY] = 'ambient-claude-token-canary-r1b2'
    const { env } = await spawnAndRead('openai')
    expect(env[CANARY_KEY]).toBe(startupCanary as any)
    expect(JSON.stringify(env)).not.toContain('ambient-claude-token-canary-r1b2')
    expect(env.CRAFT_SESSION_DIR).toBeDefined()
  }, 20_000)
})
