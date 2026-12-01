/**
 * The webhook send-message executor must not record a send whose turn failed
 * at setup as ok. Under the no-throw setup contract `sendMessage` resolves; the
 * outcome channel (`sendMessageWithOutcome`) is what reports the failure.
 */
import { describe, test, expect } from 'bun:test';
import { mkdtempSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDesktopWebhookExecutors, type WebhookSessionManager } from '../webhook-executors';
import type { PendingSessionAction } from '@craft-agent/shared/automations';

function historyEntries(root: string): Array<{ ok?: boolean }> {
  const out: Array<{ ok?: boolean }> = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === 'automations-history.jsonl') {
        for (const l of readFileSync(p, 'utf-8').trim().split('\n')) out.push(JSON.parse(l));
      }
    }
  };
  walk(root);
  return out;
}

describe('webhook send-message: setup failure', () => {
  test('a send that resolves with a failed turn is recorded ok:false and reported failed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wh-send-fail-'));
    const sm = {
      async executePromptAutomation() { return { sessionId: 'x' }; },
      async getSession() { return null; },
      getSessions() { return [{ id: 'sess-1', workspaceId: 'ws1', labels: [] }] as never; },
      async setSessionStatus() {},
      setSessionLabels() {},
      async sendMessage() {},
      async sendMessageWithOutcome() { return { ok: false as const, error: 'backend could not start' }; },
      applyContextProfile() { return { rejection: null, applied: [] }; },
    } satisfies WebhookSessionManager;
    const ex = createDesktopWebhookExecutors(sm);
    const action = { type: 'send-message', message: 'go', target: { id: 'sess-1' }, matcherId: 'm1' } as PendingSessionAction;
    const res = await ex.executeSessionAction({ workspaceId: 'ws1', rootPath: root }, action);
    expect(res.ok).toBe(false);
    const history = historyEntries(root);
    expect(history.some(h => h.ok === false)).toBe(true);
    expect(history.some(h => h.ok === true)).toBe(false);
  });
});
