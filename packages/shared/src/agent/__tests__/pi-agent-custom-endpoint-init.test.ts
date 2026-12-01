/**
 * A1 D8: the init message the Pi subprocess receives for a custom-endpoint connection carries
 * baseUrl, customEndpoint and piAuthProvider. The runtime is produced by the real piDriver
 * (connection -> runtime), and the subprocess is a real child process that records the JSONL it
 * reads on stdin, so this checks the bytes on the wire, not a spy on an internal method.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAgent } from '../pi-agent.ts'
import { piDriver } from '../backend/internal/drivers/pi.ts'
import type { BackendConfig } from '../backend/types.ts'

const dirs: string[] = []
const agents: PiAgent[] = []

afterEach(() => {
  for (const a of agents.splice(0)) {
    try { a.destroy() } catch { /* ignore */ }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A stand-in pi-agent-server: appends every stdin line to a file and answers init with ready. */
function writeFakeServer(dir: string, logPath: string): string {
  const path = join(dir, 'fake-pi-server.js')
  writeFileSync(path, `
const fs = require('fs');
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  fs.appendFileSync(${JSON.stringify(logPath)}, line + '\\n');
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'init') process.stdout.write(JSON.stringify({ type: 'ready', callbackPort: 0 }) + '\\n');
});
`)
  return path
}

function buildConfig(rootPath: string, serverPath: string): BackendConfig {
  const connection = {
    slug: 'my-local-llm',
    name: 'Local LLM',
    providerType: 'pi',
    authType: 'api_key',
    piAuthProvider: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    customEndpoint: { api: 'openai-completions', supportsImages: false },
    models: [{ id: 'qwen3-coder', contextWindow: 131_072 }],
    createdAt: Date.now(),
  } as any
  const runtime = piDriver.buildRuntime({
    context: {
      provider: 'pi',
      authType: 'api_key',
      resolvedModel: 'qwen3-coder',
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
    connectionSlug: 'my-local-llm',
    workspace: { id: 'ws-d8', name: 'D8', rootPath } as any,
    session: {
      id: 'session-d8',
      workspaceRootPath: rootPath,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    } as any,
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

describe('PiAgent init payload for a custom endpoint (A1 D8)', () => {
  it('sends baseUrl, customEndpoint and piAuthProvider to the subprocess', async () => {
    const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'pi-d8-'))
    dirs.push(dir)
    const logPath = join(dir, 'stdin.jsonl')
    const serverPath = writeFakeServer(dir, logPath)

    const agent = new PiAgent(buildConfig(dir, serverPath))
    agents.push(agent)
    // No stored credential: the custom endpoint path must still spawn (keyless local endpoints).
    ;(agent as any).getPiAuth = async () => undefined
    // Post-ready steps talk to a real server; not under test here.
    ;(agent as any).requestSetAutoCompaction = async () => true
    ;(agent as any).assertBackendSessionToolParity = () => {}
    ;(agent as any).syncProxyTools = () => {}

    await (agent as any).spawnSubprocess()
    await waitFor(() => existsSync(logPath) && readFileSync(logPath, 'utf8').includes('"init"'))

    const init = readFileSync(logPath, 'utf8')
      .split('\n').filter(Boolean).map(l => JSON.parse(l))
      .find(m => m.type === 'init')

    expect(init).toBeDefined()
    expect(init.baseUrl).toBe('http://127.0.0.1:11434/v1')
    expect(init.customEndpoint).toEqual({ api: 'openai-completions', supportsImages: false })
    expect(init.piAuthProvider).toBe('openai')
    expect(init.customModels).toEqual([{ id: 'qwen3-coder', contextWindow: 131_072 }])
    // Custom endpoint mode never falls back to a global key.
    expect(init.apiKey ?? '').toBe('')
  }, 20_000)
})
