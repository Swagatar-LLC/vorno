import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildClaudeSubprocessEnv } from '../options.ts';

const original = process.env.CLAUDE_CODE_ARTIFACT;

afterEach(() => {
  if (original === undefined) delete process.env.CLAUDE_CODE_ARTIFACT;
  else process.env.CLAUDE_CODE_ARTIFACT = original;
});

describe('Artifact tool gate (R2-B1)', () => {
  it('drops an ambient CLAUDE_CODE_ARTIFACT from process.env', () => {
    process.env.CLAUDE_CODE_ARTIFACT = '1';
    expect(buildClaudeSubprocessEnv().CLAUDE_CODE_ARTIFACT).toBeUndefined();
  });

  it('drops CLAUDE_CODE_ARTIFACT from overrides and the connection env too', () => {
    process.env.CLAUDE_CODE_ARTIFACT = '1';
    const env = buildClaudeSubprocessEnv({ CLAUDE_CODE_ARTIFACT: '1' }, { CLAUDE_CODE_ARTIFACT: '1' });
    expect(env.CLAUDE_CODE_ARTIFACT).toBeUndefined();
  });

  it('never offers Artifact or OfferChromeSetup to a session', async () => {
    const modPath = join(import.meta.dir, '..', 'claude-disallowed-tools.ts');
    expect(existsSync(modPath)).toBe(true);
    const { CLAUDE_DISALLOWED_SDK_TOOLS } = await import(modPath);
    expect(CLAUDE_DISALLOWED_SDK_TOOLS).toContain('Artifact');
    expect(CLAUDE_DISALLOWED_SDK_TOOLS).toContain('OfferChromeSetup');
    // The session launch must build its list from that constant.
    const src = readFileSync(join(import.meta.dir, '..', 'claude-agent.ts'), 'utf8');
    expect(src).toContain('const disallowedTools: string[] = [...CLAUDE_DISALLOWED_SDK_TOOLS];');
  });
});
