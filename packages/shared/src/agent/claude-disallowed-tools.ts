/**
 * SDK tools a Claude session is never offered (passed as `disallowedTools` at launch).
 *
 * - EnterPlanMode/ExitPlanMode: safe mode replaces plan mode (user-controlled via UI)
 * - AskUserQuestion: needs an interactive option picker the host does not render
 * - Skill: skills are loaded by the host, not the SDK
 * - Artifact: publishes content to claude.ai with no host gate or prompt (R2-B1). The only
 *   sanctioned publisher is pages/claude-artifact.ts, which runs its own query and sets
 *   CLAUDE_CODE_ARTIFACT on its own env after the shared builder strips it.
 * - OfferChromeSetup: offers a browser-extension setup flow the host does not support (R2 N6)
 */
export const CLAUDE_DISALLOWED_SDK_TOOLS: readonly string[] = [
  'EnterPlanMode',
  'ExitPlanMode',
  'AskUserQuestion',
  'Skill',
  'Artifact',
  'OfferChromeSetup',
];
