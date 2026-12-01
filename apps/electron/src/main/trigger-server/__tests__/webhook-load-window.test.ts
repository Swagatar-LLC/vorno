/**
 * Webhook session actions arriving while the startup session load is still in
 * progress must wait for it, not drop the action as target-not-found. The fake
 * holds `whenSessionsLoaded` and only adds the session when it releases.
 */
import { describe, test, expect } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDesktopWebhookExecutors, type WebhookSessionManager } from '../webhook-executors';
import type { PendingSessionAction } from '@craft-agent/shared/automations';

describe('webhook session action during the startup session load', () => {
  test('waits for the load and delivers to the session it then finds', async () => {
    const sessions: Array<{ id: string; labels: string[] }> = [];
    const sent: string[] = [];
    const load = Promise.withResolvers<void>();
    const sm = {
      async executePromptAutomation() { return { sessionId: 'x' }; },
      async getSession() { return null; },
      getSessions() { return sessions as never; },
      whenSessionsLoaded: () => load.promise,
      async setSessionStatus() {},
      setSessionLabels() {},
      async sendMessage(id: string) { sent.push(id); },
      applyContextProfile() { return { rejection: null, applied: [] }; },
    } satisfies WebhookSessionManager;
    const ex = createDesktopWebhookExecutors(sm);
    const action = { type: 'send-message', message: 'go', target: { id: 'sess-1' }, matcherId: 'm1' } as PendingSessionAction;
    const pending = ex.executeSessionAction({ workspaceId: 'ws1', rootPath: mkdtempSync(join(tmpdir(), 'wh-load-')) }, action);
    setTimeout(() => { sessions.push({ id: 'sess-1', labels: [] }); load.resolve(); }, 20);
    const res = await pending;
    expect(res).toMatchObject({ ok: true, sessionId: 'sess-1' });
    expect(sent).toEqual(['sess-1']);
  });
});
