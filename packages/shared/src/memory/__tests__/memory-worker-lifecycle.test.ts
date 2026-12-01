/**
 * Issue #195: memory-provider workers must not outlive their owner.
 *
 * Ownership under test: an agent owns exactly one MemoryProvider (built in
 * the BaseAgent constructor); a `headroom-mcp` provider owns at most one stdio
 * worker, spawned lazily on first use. So after an owner is torn down, the
 * number of workers this process owns must be back at baseline.
 *
 * The worker here is a local stand-in (fixtures/fake-memory-mcp-server.ts)
 * reached through the provider's own interpreter override
 * (VORNO_HEADROOM_PYTHON), so these cases run everywhere, need no Headroom
 * install, and exercise the real registry -> provider -> stdio client path.
 * The opt-in block at the end repeats the agent cycle against the real
 * Headroom worker.
 *
 * Workers are identified as direct children of this test process that were
 * not there at baseline. Process evidence is pid, ppid, age and RSS only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PiAgent } from '../../agent/pi-agent.ts';
import type { BackendConfig } from '../../agent/backend/types.ts';
import { TestAgent, createMockBackendConfig, createMockWorkspace } from '../../agent/__tests__/test-utils.ts';
import { createHeadroomMcpProvider } from '../headroom-mcp-provider.ts';

type Proc = { pid: number; ppid: number; etime: string; rssKiB: number };

function children(): Proc[] {
  // Arguments are never read. The executable name is read only to drop the
  // `ps` that this call itself spawned, and is never printed.
  const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,etime=,rss=,comm='], { encoding: 'utf8' });
  const rows: Proc[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m || Number(m[2]) !== process.pid) continue;
    if (/(^|\/)ps$/.test(m[5]!.trim())) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), etime: m[3]!, rssKiB: Number(m[4]) });
  }
  return rows;
}

let baseline = new Set<number>();
const owned = () => children().filter((p) => !baseline.has(p.pid));
const log = (label: string, procs = owned()) => {
  const rss = procs.reduce((sum, p) => sum + p.rssKiB, 0);
  console.log(`[195] ${label}: count=${procs.length} rssMiB=${(rss / 1024).toFixed(1)} ${JSON.stringify(procs)}`);
  return procs;
};
/** Poll until the owned set reaches `want` or the deadline passes; worker exit is asynchronous. */
async function settleTo(want: number, ms = 2000): Promise<Proc[]> {
  const end = Date.now() + ms;
  let procs = owned();
  while (procs.length !== want && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 50));
    procs = owned();
  }
  return procs;
}

const dirs: string[] = [];
const scratch = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

function memoryWorkspace() {
  const rootPath = scratch('i195-ws-');
  writeFileSync(
    join(rootPath, 'config.json'),
    JSON.stringify({
      id: 'ws_i195',
      name: 'i195',
      slug: 'i195',
      defaults: { memory: { enabled: true, provider: 'headroom-mcp', autoLoad: true, autoSave: false, topK: 3 } },
      createdAt: 1,
      updatedAt: 1,
    }),
  );
  return createMockWorkspace({ id: 'ws_i195', rootPath });
}

const savedEnv = {
  python: process.env.VORNO_HEADROOM_PYTHON,
  mode: process.env.FAKE_MEMORY_MCP_MODE,
};
let fakePython = '';

beforeAll(() => {
  const dir = scratch('i195-fake-');
  fakePython = join(dir, 'python');
  const server = join(import.meta.dir, 'fixtures', 'fake-memory-mcp-server.ts');
  // The provider invokes `<python> -m <module> --db <path> ...`; the stand-in ignores its argv.
  writeFileSync(fakePython, `#!/bin/sh\nexec "${process.execPath}" "${server}"\n`);
  chmodSync(fakePython, 0o755);
  process.env.VORNO_HEADROOM_PYTHON = fakePython;
  baseline = new Set(children().map((p) => p.pid));
});

afterEach(async () => {
  // Never leave a leaked worker behind for the next case: terminate only PIDs this file spawned.
  for (const p of owned()) {
    try { process.kill(p.pid, 'SIGTERM'); } catch { /* already gone */ }
  }
  await settleTo(0);
  delete process.env.FAKE_MEMORY_MCP_MODE;
});

afterAll(() => {
  if (savedEnv.python === undefined) delete process.env.VORNO_HEADROOM_PYTHON;
  else process.env.VORNO_HEADROOM_PYTHON = savedEnv.python;
  if (savedEnv.mode !== undefined) process.env.FAKE_MEMORY_MCP_MODE = savedEnv.mode;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function drain(agent: TestAgent) {
  for await (const _ of agent.chat('hello')) { /* consume */ }
}

function piAgent(workspace: ReturnType<typeof createMockWorkspace>): PiAgent {
  const config = {
    provider: 'pi',
    workspace,
    session: {
      id: `i195-pi-${Math.random().toString(36).slice(2)}`,
      workspaceRootPath: workspace.rootPath,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      workingDirectory: workspace.rootPath,
    },
    isHeadless: true,
  } as unknown as BackendConfig;
  return new PiAgent(config);
}

describe('issue #195: an owner retires its memory worker', () => {
  it('control: provider.dispose() retires and reaps the worker it spawned', async () => {
    const provider = createHeadroomMcpProvider({ workspaceRootPath: memoryWorkspace().rootPath, topK: 3 });
    expect((await provider.describe()).state).toBe('ready');
    const [worker] = log('control after probe');
    expect(worker).toBeDefined();
    await provider.dispose();
    const after = log('control after dispose', await settleTo(0));
    expect(after.length).toBe(0);
  }, 30_000);

  it('BaseAgent: repeated create -> turn -> dispose cycles return to baseline', async () => {
    const workspace = memoryWorkspace();
    const counts: number[] = [];
    for (let cycle = 1; cycle <= 5; cycle++) {
      const agent = new TestAgent(createMockBackendConfig({ workspace }));
      await drain(agent); // host-invoked memory read: probe -> spawn
      log(`base cycle ${cycle} after turn`);
      agent.dispose(); // the call SessionManager makes on delete, idle sweep and refresh
      counts.push(log(`base cycle ${cycle} after dispose`, await settleTo(0)).length);
    }
    expect(counts).toEqual([0, 0, 0, 0, 0]);
  }, 60_000);

  it('PiAgent.destroy() retires the worker its provider spawned', async () => {
    const agent = piAgent(memoryWorkspace());
    await agent.getMemoryProvider().search({ query: 'x' });
    log('pi destroy after search');
    agent.destroy();
    expect(log('pi destroy after destroy', await settleTo(0)).length).toBe(0);
  }, 30_000);

  it('PiAgent.disposeForRestart() retires the worker its provider spawned', async () => {
    const agent = piAgent(memoryWorkspace());
    await agent.getMemoryProvider().search({ query: 'x' });
    log('pi restart after search');
    await agent.disposeForRestart(); // SessionManager.disposeManagedAgentRuntime prefers this
    expect(log('pi restart after disposeForRestart', await settleTo(0)).length).toBe(0);
  }, 30_000);

  it('provider: dispose() during an in-flight probe leaves no worker', async () => {
    process.env.FAKE_MEMORY_MCP_MODE = 'slow-probe';
    const provider = createHeadroomMcpProvider({ workspaceRootPath: memoryWorkspace().rootPath, topK: 3 });
    const probing = provider.describe();
    await new Promise((r) => setTimeout(r, 150)); // worker spawned, probe call pending
    await provider.dispose();
    await probing;
    expect(log('race after dispose+probe', await settleTo(0)).length).toBe(0);
  }, 30_000);

  it('provider: a call after dispose() does not spawn a new worker', async () => {
    const provider = createHeadroomMcpProvider({ workspaceRootPath: memoryWorkspace().rootPath, topK: 3 });
    await provider.search({ query: 'x' });
    await provider.dispose();
    log('late-call after dispose', await settleTo(0));
    // BaseAgent's unawaited post-turn save can land here after teardown.
    await provider.save({ facts: [{ content: 'late' }] });
    expect(log('late-call after late save', await settleTo(0)).length).toBe(0);
  }, 30_000);

  it('provider: a failed probe call closes the worker it started', async () => {
    process.env.FAKE_MEMORY_MCP_MODE = 'error-probe';
    const provider = createHeadroomMcpProvider({ workspaceRootPath: memoryWorkspace().rootPath, topK: 3 });
    try {
      expect((await provider.describe()).state).toBe('absent');
      // Before dispose(): dispose() would also close a failed client the probe still references.
      expect(log('failed-probe before dispose', await settleTo(0)).length).toBe(0);
    } finally {
      await provider.dispose();
    }
    expect(log('failed-probe after dispose', await settleTo(0)).length).toBe(0);
  }, 30_000);

  it('BaseAgent: double teardown disposes the provider exactly once', async () => {
    const agent = new TestAgent(createMockBackendConfig({ workspace: memoryWorkspace() }));
    await drain(agent);
    const dispose = spyOn(agent.getMemoryProvider(), 'dispose');
    agent.dispose();
    agent.destroy();
    await agent.disposeMemoryProvider();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(log('base double teardown', await settleTo(0)).length).toBe(0);
  }, 30_000);

  it('PiAgent: destroy() then disposeForRestart() disposes the provider exactly once', async () => {
    const agent = piAgent(memoryWorkspace());
    await agent.getMemoryProvider().search({ query: 'x' });
    const dispose = spyOn(agent.getMemoryProvider(), 'dispose');
    agent.destroy();
    await agent.disposeForRestart();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(log('pi double teardown', await settleTo(0)).length).toBe(0);
  }, 30_000);

  it('provider: dispose() racing an in-flight save leaves no worker, then stays terminal', async () => {
    process.env.FAKE_MEMORY_MCP_MODE = 'slow-after-probe';
    const provider = createHeadroomMcpProvider({ workspaceRootPath: memoryWorkspace().rootPath, topK: 3 });
    expect((await provider.describe()).state).toBe('ready');
    const saving = provider.save({ facts: [{ content: 'one' }, { content: 'two' }] });
    await new Promise((r) => setTimeout(r, 100)); // first memory_save is pending in the worker
    const [first, second] = [provider.dispose(), provider.dispose()];
    expect(second).toBe(first); // one disposal, shared by every caller
    await first;
    const saved = await saving; // must settle, never reject
    expect(saved.available).toBe(false);
    expect(log('save race after dispose', await settleTo(0)).length).toBe(0);
    expect((await provider.search({ query: 'late' })).available).toBe(false);
    expect((await provider.describe()).state).toBe('absent');
    expect(log('save race after late calls', await settleTo(0)).length).toBe(0);
  }, 30_000);
});

const RUN_INTEGRATION = process.env.VORNO_TEST_HEADROOM_MEMORY === '1';

describe.skipIf(!RUN_INTEGRATION)('opt-in: issue #195 against the real Headroom worker', () => {
  it('BaseAgent create -> turn -> dispose x10 returns to baseline every cycle', async () => {
    // Real interpreter discovery, isolated temp workspace database, fixed user scope.
    if (savedEnv.python === undefined) delete process.env.VORNO_HEADROOM_PYTHON;
    else process.env.VORNO_HEADROOM_PYTHON = savedEnv.python;
    try {
      const workspace = memoryWorkspace();
      const counts: number[] = [];
      for (let cycle = 1; cycle <= 10; cycle++) {
        const agent = new TestAgent(createMockBackendConfig({ workspace }));
        await drain(agent);
        log(`real cycle ${cycle} after turn`);
        agent.dispose();
        counts.push(log(`real cycle ${cycle} after dispose`, await settleTo(0, 3000)).length);
      }
      expect(counts).toEqual(Array(10).fill(0));
    } finally {
      process.env.VORNO_HEADROOM_PYTHON = fakePython;
    }
  }, 180_000);

  it('a probe whose handshake never completes leaves no worker after dispose', async () => {
    // A worker that accepts the spawn but never speaks MCP: tools/list times out (20 s).
    const dir = scratch('i195-hang-');
    const hang = join(dir, 'python');
    writeFileSync(hang, '#!/bin/sh\nexec /bin/sleep 600\n');
    chmodSync(hang, 0o755);
    const provider = createHeadroomMcpProvider({ workspaceRootPath: memoryWorkspace().rootPath, topK: 3, pythonPath: hang });
    expect((await provider.describe()).state).toBe('absent');
    await provider.dispose();
    expect(log('hang after dispose', await settleTo(0)).length).toBe(0);
  }, 60_000);
});
