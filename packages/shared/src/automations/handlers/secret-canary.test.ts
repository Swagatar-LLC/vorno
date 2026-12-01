/**
 * A1 / S3 secret canary (CONTRACT decision 3): sender-controlled webhook body values are never
 * expanded a second time, and the process environment never reaches an expanded action string.
 *
 * Paths covered:
 * - session actions: SessionActionHandler -> expandActionString(value, buildPromptEnv(...), body)
 * - prompt actions:  PromptHandler -> expandEnvVars(prompt, buildPromptEnv(...))
 *
 * Red check: the fork-base (b450294c) session-action expansion is reproduced inline as
 * `forkBaseExpandActionString`; `CANARY_RED=1 bun test <this file>` runs the same assertions
 * against it and they fail (the secret leaks, body values are re-expanded).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { SessionActionHandler, expandActionString } from './session-action-handler.ts';
import { PromptHandler } from './prompt-handler.ts';
import { WorkspaceEventBus } from '../event-bus.ts';
import { buildPromptEnv, expandEnvVars } from '../utils.ts';
import { resolveJsonPathLiteString } from '../webhook-ingest/jsonpath-lite.ts';
import type { AutomationsConfig, AutomationEvent, AutomationMatcher, PendingPrompt, PendingSessionAction } from '../types.ts';

const SECRET = 'canary-7f3a9c-do-not-leak';

/** b450294c utils.ts expandEnvVars: two passes, so a value inserted by the first is re-scanned. */
function forkBaseExpandEnvVars(str: string, env: Record<string, string>): string {
  return str
    .replace(/\$\{([^}]+)\}/g, (_, varName) => env[varName] ?? '')
    .replace(/\$([A-Z_][A-Z0-9_]*)/gi, (_, varName) => env[varName] ?? '');
}
/** b450294c session-action-handler.ts expandActionString (with buildEnvFromPayload env below). */
function forkBaseExpandActionString(value: string, env: Record<string, string>, body: unknown): string {
  const withPaths = value.replace(/\$\.[A-Za-z0-9_.[\]"']+/g, (m) => resolveJsonPathLiteString(body, m));
  return forkBaseExpandEnvVars(withPaths, env);
}
function forkBaseEnv(event: AutomationEvent, payload: any): Record<string, string> {
  const processEnv = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
  return { ...processEnv, ...buildPromptEnv(event, payload) };
}
const RED = process.env.CANARY_RED === '1';
const expand = RED ? forkBaseExpandActionString : expandActionString;
const envFor = RED ? forkBaseEnv : buildPromptEnv;
const expandPrompt = RED ? forkBaseExpandEnvVars : expandEnvVars;

const BODY = {
  msg: '$CANARY_SECRET',
  m2: '${CANARY_SECRET}',
  m3: '$CRAFT_WEBHOOK_HOOK',
  m4: '${CRAFT_SESSION_ID}',
};

function webhookPayload() {
  return {
    workspaceId: 'ws_test',
    sessionId: 'sess-1',
    timestamp: Date.now(),
    hookId: 'hook-1',
    hookSlug: 'ci',
    eventId: 'evt-1',
    payloadPath: '/tmp/ws/webhooks/ci/evt-1.json',
    payloadCount: 1,
    headers: {},
    body: BODY,
  };
}

const provider = (automations: Record<string, AutomationMatcher[]>) => ({
  getConfig: () => ({ automations } as unknown as AutomationsConfig),
  getMatchersForEvent: (event: AutomationEvent) => automations[event] ?? [],
});

beforeEach(() => { process.env.CANARY_SECRET = SECRET; });
afterEach(() => { delete process.env.CANARY_SECRET; });

describe('session action expansion (single pass)', () => {
  test('body values stay literal and the secret never appears', () => {
    const payload = webhookPayload();
    const env = envFor('WebhookReceived', payload as any);
    const out = expand('x $.msg $.m2 $.m3 $.m4', env, payload.body);
    expect(out).not.toContain(SECRET);
    expect(out).toBe('x $CANARY_SECRET ${CANARY_SECRET} $CRAFT_WEBHOOK_HOOK ${CRAFT_SESSION_ID}');
  });

  test('a template that names the secret directly expands to empty', () => {
    const payload = webhookPayload();
    const env = envFor('WebhookReceived', payload as any);
    expect(expand('$CANARY_SECRET', env, payload.body)).toBe('');
    expect(expand('${CANARY_SECRET}', env, payload.body)).toBe('');
    // Template-authored CRAFT_* vars still expand.
    expect(expand('$CRAFT_WEBHOOK_HOOK/${CRAFT_SESSION_ID}', env, payload.body)).toBe('ci/sess-1');
  });

  test('through the handler: send-message, set-labels and the selector deliver literal body text', async () => {
    const bus = new WorkspaceEventBus('ws_test');
    const actions: PendingSessionAction[] = [];
    const handler = new SessionActionHandler(
      { workspaceId: 'ws_test', workspaceRootPath: '/tmp/ws', onSessionActions: (a) => actions.push(...a) },
      provider({
        WebhookReceived: [{
          id: 'ci',
          hook: { slug: 'ci', tokenHash: 'x' },
          actions: [
            { type: 'send-message', session: { label: '$.m3' }, message: 'x $.msg $.m2 $.m3 $.m4 $CANARY_SECRET' },
            { type: 'set-labels', session: { id: '$.msg' }, add: ['$.m2'] },
          ],
        } as unknown as AutomationMatcher],
      }),
    );
    handler.subscribe(bus);
    await bus.emit('WebhookReceived', webhookPayload() as any);

    expect(actions.length).toBe(2);
    expect(JSON.stringify(actions)).not.toContain(SECRET);
    const send = actions.find(a => (a as any).type === 'send-message' || (a as any).action?.type === 'send-message') as any;
    expect(JSON.stringify(send)).toContain('x $CANARY_SECRET ${CANARY_SECRET} $CRAFT_WEBHOOK_HOOK ${CRAFT_SESSION_ID} ');
    expect(JSON.stringify(send)).toContain('"label":"$CRAFT_WEBHOOK_HOOK"');
    const labels = actions.find(a => a !== send) as any;
    expect(JSON.stringify(labels)).toContain('"id":"$CANARY_SECRET"');
    expect(JSON.stringify(labels)).toContain('${CANARY_SECRET}');
    handler.dispose?.();
    bus.dispose();
  });
});

describe('prompt action expansion', () => {
  // Same expansion function and env the PromptHandler uses (prompt-handler.ts), swapped under CANARY_RED.
  test('expansion unit: secret empty, braced event data not re-expanded', () => {
    const payload = webhookPayload();
    const env = envFor('WebhookReceived', payload as any);
    expect(expandPrompt('[$CANARY_SECRET][${CANARY_SECRET}]', env)).toBe('[][]');
    const out = expandPrompt('${CRAFT_EVENT_DATA}', env);
    expect(out).not.toContain(SECRET);
    expect(JSON.parse(out).body).toEqual(BODY);
  });

  async function runPrompt(prompt: string): Promise<PendingPrompt> {
    const bus = new WorkspaceEventBus('ws_test');
    let got: PendingPrompt[] = [];
    const handler = new PromptHandler(
      { workspaceId: 'ws_test', sessionId: 'sess-1', onPromptsReady: (p: PendingPrompt[]) => { got = p; } } as any,
      provider({
        WebhookReceived: [{
          id: 'ci-prompt',
          hook: { slug: 'ci', tokenHash: 'x' },
          labels: ['$CANARY_SECRET'],
          actions: [{ type: 'prompt', prompt }],
        } as unknown as AutomationMatcher],
      }),
    );
    handler.subscribe(bus);
    await bus.emit('WebhookReceived', webhookPayload() as any);
    handler.dispose();
    bus.dispose();
    expect(got.length).toBe(1);
    return got[0]!;
  }

  test('the secret never appears in the prompt or labels', async () => {
    const p = await runPrompt('hook $CRAFT_WEBHOOK_HOOK secret=[$CANARY_SECRET] [${CANARY_SECRET}] data=$CRAFT_EVENT_DATA');
    expect(JSON.stringify({ prompt: p.prompt, labels: p.labels })).not.toContain(SECRET);
    expect(p.prompt).toContain('hook ci secret=[] []');
    expect(p.labels).toEqual(['']);
  });

  test('body values carried in $CRAFT_EVENT_DATA stay literal (bare form)', async () => {
    const p = await runPrompt('data=$CRAFT_EVENT_DATA');
    const data = JSON.parse(p.prompt.slice('data='.length));
    expect(data.body).toEqual(BODY);
  });

  test('body values carried in ${CRAFT_EVENT_DATA} stay literal (braced form)', async () => {
    const p = await runPrompt('data=${CRAFT_EVENT_DATA}');
    expect(p.prompt).not.toContain(SECRET);
    const data = JSON.parse(p.prompt.slice('data='.length));
    expect(data.body).toEqual(BODY);
  });
});
