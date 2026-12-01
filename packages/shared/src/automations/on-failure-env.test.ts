/**
 * R1 N1 / R2 N2: onFailure webhooks must not expand against all of process.env, and failure
 * context (error text) must never be expanded as a template (single pass). Same class as the
 * session-action fix (buildPromptEnv). Captured by a local Bun.serve endpoint.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { runOnFailureActions } from './on-failure.ts';

const CANARY = 'R2N2_SECRET_CANARY';
const CANARY_VALUE = 'sk-canary-should-never-leave-the-host';
const WH = 'CRAFT_WH_R2N2_TOKEN';

let server: ReturnType<typeof Bun.serve> | null = null;
afterEach(() => {
  server?.stop(true);
  server = null;
  delete process.env[CANARY];
  delete process.env[WH];
});

function startCapture(): { url: string; requests: Array<{ raw: string; headers: Headers; path: string }> } {
  const requests: Array<{ raw: string; headers: Headers; path: string }> = [];
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      requests.push({ raw: await req.text(), headers: req.headers, path: new URL(req.url).pathname });
      return new Response('ok', { status: 200 });
    },
  });
  return { url: `http://localhost:${server.port}`, requests };
}

describe('onFailure webhook env (secret canary)', () => {
  it('does not expand ${VAR} in error text against process.env (default body)', async () => {
    process.env[CANARY] = CANARY_VALUE;
    const { url, requests } = startCapture();
    await runOnFailureActions({
      onFailure: [{ type: 'webhook', url: `${url}/hook` }],
      workspaceRootPath: '/tmp',
      context: { automationId: 'm1', failureKind: 'outcome', error: `boom \${${CANARY}} $${CANARY}` },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.raw).not.toContain(CANARY_VALUE);
    expect(requests[0]!.raw).toContain(`\${${CANARY}}`);
  });

  it('does not expand arbitrary process.env in an explicit body', async () => {
    process.env[CANARY] = CANARY_VALUE;
    const { url, requests } = startCapture();
    await runOnFailureActions({
      onFailure: [{ type: 'webhook', url: `${url}/hook`, body: { leak: `\${${CANARY}}` }, bodyFormat: 'json' }],
      workspaceRootPath: '/tmp',
      context: { automationId: 'm1', failureKind: 'outcome' },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.raw).not.toContain(CANARY_VALUE);
  });

  it('still expands user CRAFT_WH_* secrets in url and headers', async () => {
    process.env[WH] = 'wh-token-1';
    const { url, requests } = startCapture();
    await runOnFailureActions({
      onFailure: [{ type: 'webhook', url: `${url}/\${${WH}}`, headers: { Authorization: `Bearer \${${WH}}` } }],
      workspaceRootPath: '/tmp',
      context: { automationId: 'm1', failureKind: 'outcome' },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.path).toBe('/wh-token-1');
    expect(requests[0]!.headers.get('authorization')).toBe('Bearer wh-token-1');
  });
});
