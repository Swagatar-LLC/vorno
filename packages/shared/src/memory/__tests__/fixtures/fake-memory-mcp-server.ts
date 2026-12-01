/**
 * A stand-in memory worker for lifecycle tests (issue #195).
 *
 * Speaks just enough MCP over newline-delimited stdio for
 * `HeadroomMcpMemoryProvider` to reach `ready`: initialize, tools/list with
 * the two memory tools, tools/call. Like the real worker it exits when stdin
 * closes, so a test that sees it alive knows nobody closed its client.
 *
 * FAKE_MEMORY_MCP_MODE selects behaviour:
 *   ok          answer every call at once (default)
 *   slow-probe  delay tools/call by FAKE_MEMORY_MCP_DELAY_MS (default 400)
 *   slow-after-probe  answer the first tools/call (the probe) at once, delay the rest
 *   error-probe answer tools/call with a JSON-RPC error
 */
import { createInterface } from 'node:readline';

const mode = process.env.FAKE_MEMORY_MCP_MODE ?? 'ok';
const delayMs = Number(process.env.FAKE_MEMORY_MCP_DELAY_MS ?? 400);
let toolCalls = 0;

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const tool = (name: string) => ({
  name,
  description: name,
  inputSchema: { type: 'object', properties: {} },
});

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (line.trim() === '') return;
  const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown> };
  if (msg.id === undefined) return; // notification
  switch (msg.method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-memory', version: '0.0.0' },
        },
      });
      return;
    case 'tools/list':
      send({ jsonrpc: '2.0', id: msg.id, result: { tools: [tool('memory_search'), tool('memory_save')] } });
      return;
    case 'tools/call': {
      toolCalls += 1;
      const reply = () =>
        mode === 'error-probe'
          ? send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'fake backend failure' } })
          : send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'No memories found.' }] } });
      if (mode === 'slow-probe' || (mode === 'slow-after-probe' && toolCalls > 1)) setTimeout(reply, delayMs);
      else reply();
      return;
    }
    default:
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
rl.on('close', () => process.exit(0));
