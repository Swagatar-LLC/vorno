/**
 * Host capability switches for features merged from upstream that Vorno does
 * not enable (SUV-0076, PLAN-058; contract "new capability posture").
 *
 * These are compile-time constants on purpose, not preferences: a stored
 * setting, a renderer toggle or an RPC cannot turn them on. Enabling one is a
 * one-line change in a reviewed PR plus Jeff's capability decision, because
 * each reaches outside the app with ambient authority:
 *
 * - Crafty: global shortcut, macOS Accessibility/Screen Recording, clipboard.
 * - PR auto-merge: asks GitHub to merge with the user's credentials.
 * - PR auto-fix: starts agent turns from background PR polling.
 *
 * Enforce them where the action executes (IPC/RPC handler, tool handler,
 * scheduler), not only where it is listed or rendered.
 */

/** Native Crafty (upstream v0.16.x): shortcut, pie menu, permission prompts. */
export const CRAFTY_AVAILABLE: boolean = false

/** `pr_set_auto_merge` tool and `prWatch:setAutoMerge` RPC. */
export const PR_AUTO_MERGE_AVAILABLE: boolean = false

/** PR review auto-fix monitor and `prWatch:setAutoFix` RPC. */
export const PR_AUTO_FIX_AVAILABLE: boolean = false

/** Refusal text shared by every gated entry point. */
export function hostCapabilityDisabledMessage(feature: string): string {
  return `${feature} is turned off in this build of Vorno.`
}
