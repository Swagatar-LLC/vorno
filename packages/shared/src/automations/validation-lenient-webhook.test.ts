/**
 * A1 / S3: the lenient loader (runtime and Automations screen) runs the fork webhook rules too.
 * A duplicate hook slug, or a hook on a non-webhook event, is reported by name and only that
 * matcher is skipped; the rest of the file still loads.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { loadAutomationsConfigLenient } from './validation.ts';

const H1 = `sha256:${'1'.repeat(64)}`;
const H2 = `sha256:${'2'.repeat(64)}`;
const H3 = `sha256:${'3'.repeat(64)}`;

describe('loadAutomationsConfigLenient webhook rules', () => {
  let warn: ReturnType<typeof spyOn>;
  beforeEach(() => { warn = spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { warn.mockRestore(); });

  it('reports and skips the second matcher with a duplicate hook slug', () => {
    const { config, issues } = loadAutomationsConfigLenient({
      version: 2,
      automations: {
        WebhookReceived: [
          { id: 'first', hook: { slug: 'ci', tokenHash: H1 }, actions: [{ type: 'prompt', prompt: 'a' }] },
          { id: 'dupe', hook: { slug: 'ci', tokenHash: H2 }, actions: [{ type: 'prompt', prompt: 'b' }] },
          { id: 'other', hook: { slug: 'deploy', tokenHash: H3 }, actions: [{ type: 'prompt', prompt: 'c' }] },
        ],
      },
    });
    expect(config.automations.WebhookReceived?.map(m => m.id)).toEqual(['first', 'other']);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ event: 'WebhookReceived', index: 1, id: 'dupe' });
    expect(issues[0]!.messages.join('\n')).toContain('Duplicate hook slug "ci"');
  });

  it('reports and skips a hook on a non-webhook event, keeping the rest of that event', () => {
    const { config, issues } = loadAutomationsConfigLenient({
      version: 2,
      automations: {
        LabelAdd: [
          { id: 'misplaced', hook: { slug: 'ci', tokenHash: H1 }, actions: [{ type: 'prompt', prompt: 'a' }] },
          { id: 'fine', matcher: 'bug', actions: [{ type: 'prompt', prompt: 'b' }] },
        ],
        WebhookReceived: [
          { id: 'real', hook: { slug: 'ci', tokenHash: H2 }, actions: [{ type: 'prompt', prompt: 'c' }] },
        ],
      },
    });
    expect(config.automations.LabelAdd?.map(m => m.id)).toEqual(['fine']);
    // The misplaced matcher's slug does not reserve "ci" for the real webhook.
    expect(config.automations.WebhookReceived?.map(m => m.id)).toEqual(['real']);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ event: 'LabelAdd', index: 0, id: 'misplaced' });
    expect(issues[0]!.messages.join('\n')).toContain('"hook" is only valid on WebhookReceived matchers, not LabelAdd');
  });
});
