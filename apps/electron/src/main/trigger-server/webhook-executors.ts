/**
 * Embedded (desktop) webhook executors — fork(PLAN-014)
 *
 * The Electron-host implementation of the automation execution seam. The shared
 * handlers COMPUTE (`PendingPrompt` / `PendingSessionAction`, with `$ENV` /
 * `$.jsonpath` already expanded); these executors EXECUTE against the LIVE
 * desktop `SessionManager` — full UI parity:
 *
 *  - prompt      → `executePromptAutomation`: the session appears LIVE in the
 *                  running app, exactly like a cron-spawned automation (same
 *                  labels / permission mode / model / telegram binding).
 *  - set-status  → `setSessionStatus`: status change reflects in the UI (the
 *                  updateSessionMetadata diff path fires chain automations).
 *  - set-labels  → `setSessionLabels`: labels reflect in the UI.
 *  - send-message→ `sendMessage`: injects into the live desktop session — the
 *                  case the standalone host cannot serve (PLAN-014 Risk #2).
 *
 * Contrast with the standalone disk-only executors (apps/server/src/webhooks/
 * executors.ts), which write session JSONL headers a running app doesn't watch.
 *
 * Result contract (`ExecResult.ok`) drives durable retry:
 *   - ok:false → transient failure (IPC / fs error) → receiver keeps + retries.
 *   - ok:true  → terminal (success OR logged validation rejection) → tombstoned.
 */

import { isValidLabelId } from '@craft-agent/shared/labels/storage'
import { extractLabelId } from '@craft-agent/shared/labels'
import {
  appendAutomationHistoryEntry,
  createPromptHistoryEntry,
  checkStatusAction,
  sessionActionOutcome,
  resolveLoadedWorkspaceSessionTarget,
  type AutomationCause,
  type ContextActionRejection,
  type PendingPrompt,
  type PendingSessionAction,
  type ResolvedWorkspace,
  type ExecResult,
  type WebhookDispatcherExecutors,
} from '@craft-agent/shared/automations'
import type { Session, SessionStatus } from '@craft-agent/shared/protocol'
import type { StatusChangeOrigin } from '@craft-agent/shared/statuses'
import type { PermissionMode, ThinkingLevel } from '@craft-agent/shared/agent'

/**
 * The narrow slice of `SessionManager` the desktop executors depend on. Kept
 * structural (not the full `ISessionManager`) so the composition is unit-testable
 * with a lightweight fake and doesn't couple to the whole surface.
 */
export interface WebhookSessionManager {
  executePromptAutomation(input: {
    workspaceId: string
    workspaceRootPath: string
    prompt: string
    labels?: string[]
    permissionMode?: PermissionMode
    mentions?: string[]
    llmConnection?: string
    model?: string
    thinkingLevel?: ThinkingLevel
    fastMode?: boolean
    automationName?: string
    telegramTopic?: string
    waitForCompletion?: boolean
  }): Promise<{ sessionId: string }>
  getSession(sessionId: string): Promise<Session | null>
  getSessions(workspaceId?: string): Session[]
  /**
   * Settles once the startup session load has populated `getSessions` (see
   * `SessionManager.whenSessionsLoaded`). Target resolution awaits it so an
   * action arriving right after startup does not drop as target-not-found.
   */
  whenSessionsLoaded?(): Promise<void>
  setSessionStatus(
    sessionId: string,
    status: SessionStatus,
    origin?: StatusChangeOrigin,
    cause?: AutomationCause,
  ): Promise<void>
  setSessionLabels(sessionId: string, labels: string[], cause?: AutomationCause): void
  sendMessage(sessionId: string, message: string): Promise<void>
  /**
   * `sendMessage` that reports a turn which failed without rejecting (a backend
   * that never starts resolves the send with an `error` event). The real
   * SessionManager always provides it; it is optional only so narrow test fakes
   * that never fail need not implement it. When present it is the one used.
   */
  sendMessageWithOutcome?(sessionId: string, message: string): Promise<{ ok: true } | { ok: false; error: string }>
  /**
   * fork(PLAN-030 Phase 3). One method rather than the three setters it wraps
   * (`updateWorkingDirectory` / `setSessionSources` / `setSessionPermissionMode`): the
   * escalation guard and the apply order are part of what "apply a profile" means, and
   * exposing the raw setters here would invite this host to reassemble them differently.
   */
  applyContextProfile(
    sessionId: string,
    profileId: string,
    cause?: AutomationCause,
  ): { rejection: ContextActionRejection | null; applied: string[] }
}

/** Build a session-action history entry (matches the history-store envelope). */
function sessionActionHistoryEntry(
  action: PendingSessionAction,
  outcome: string,
  ok: boolean,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id: action.matcherId ?? action.hookId ?? 'webhook',
    ts: Date.now(),
    ok,
    sessionAction: {
      type: action.type,
      outcome,
      ...(action.eventId ? { eventId: action.eventId } : {}),
      ...(extra ?? {}),
    },
  }
}

async function safeAppendHistory(rootPath: string, entry: Record<string, unknown>): Promise<void> {
  try {
    await appendAutomationHistoryEntry(rootPath, entry)
  } catch {
    // History is best-effort — never fail an action on a logging error.
  }
}

/**
 * Desktop prompt executor. Creates a LIVE session through the desktop
 * `SessionManager` (visible in the running app, labeled, correct permission
 * mode) and dispatches the prompt. `waitForCompletion: false` returns once the
 * session is created + the prompt dispatched — so the durable ingest entry is
 * marked complete promptly (the session then streams live), rather than the
 * receiver holding the entry open for the whole agent turn.
 */
export function createDesktopWebhookExecutors(sm: WebhookSessionManager): WebhookDispatcherExecutors {
  async function executePrompt(ws: ResolvedWorkspace, prompt: PendingPrompt): Promise<ExecResult> {
    try {
      const { sessionId } = await sm.executePromptAutomation({
        workspaceId: ws.workspaceId,
        workspaceRootPath: ws.rootPath,
        prompt: prompt.prompt,
        labels: prompt.labels,
        permissionMode: prompt.permissionMode,
        mentions: prompt.mentions,
        llmConnection: prompt.llmConnection,
        model: prompt.model,
        thinkingLevel: prompt.thinkingLevel,
        fastMode: prompt.fastMode,
        automationName: prompt.automationName,
        telegramTopic: prompt.telegramTopic,
        waitForCompletion: false,
      })
      await safeAppendHistory(ws.rootPath, createPromptHistoryEntry({
        matcherId: prompt.matcherId ?? 'webhook',
        ok: true,
        sessionId,
        prompt: prompt.prompt,
      }))
      return { ok: true, sessionId }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      await safeAppendHistory(ws.rootPath, createPromptHistoryEntry({
        matcherId: prompt.matcherId ?? 'webhook',
        ok: false,
        error: message,
      }))
      return { ok: false, error: message }
    }
  }

  async function executeSessionAction(ws: ResolvedWorkspace, action: PendingSessionAction): Promise<ExecResult> {
    const rootPath = ws.rootPath
    // fork(SUV-0064): was `sm.getSession(target.id)` — a by-id lookup across the
    // process's whole session map, with no workspace comparison, followed by
    // acting on the result with THIS workspace's root path. An explicit `{ id }`
    // naming a session in another workspace resolved, and the action ran. The
    // shared resolver matches inside this workspace's own session list instead,
    // so containment is a property of the lookup rather than a check that a
    // later edit can drop. Page callbacks use the same primitive.
    const sessionId = await resolveLoadedWorkspaceSessionTarget(sm, ws.workspaceId, action.target)
    if (!sessionId) {
      await safeAppendHistory(rootPath, sessionActionHistoryEntry(action, sessionActionOutcome.targetNotFound, false, {
        target: action.target,
      }))
      return { ok: true, note: 'target-not-found' }
    }

    try {
      if (action.type === 'set-status') {
        const status = action.status ?? ''
        // House rule: agents never close tasks unless explicitly allowed at registration.
        // Shared with SessionManager's app-event executor so both hosts produce identical
        // history outcomes for identical rejections (fork(PLAN-030)).
        const rejection = checkStatusAction(rootPath, status, action.allowClosed)
        if (rejection) {
          await safeAppendHistory(rootPath, sessionActionHistoryEntry(action, rejection.outcome, false, { sessionId }))
          return { ok: true, note: rejection.note }
        }
        // The executor's own closed-status check above is the primary, message-producing gate;
        // this origin carries the same declared intent down to the choke point so the two cannot
        // disagree (PLAN-031). `allowClosed` is registration-time only — there is no runtime path
        // that sets it (ADR-0021 §2).
        await sm.setSessionStatus(sessionId, status, {
          kind: 'automation',
          matcherId: action.matcherId ?? 'webhook',
          allowClosed: action.allowClosed === true,
        }, action.cause)
        await safeAppendHistory(rootPath, sessionActionHistoryEntry(action, sessionActionOutcome.setStatus(status), true, { sessionId }))
        return { ok: true, sessionId }
      }

      if (action.type === 'set-labels') {
        const current = (await sm.getSession(sessionId))?.labels ?? []
        const removeSet = new Set(action.remove ?? [])
        const merged = [...current.filter((l) => !removeSet.has(l)), ...(action.add ?? [])]
        const deduped = [...new Set(merged)]
        // Validate: drop labels whose id isn't configured in the workspace
        // (valued `id::value` entries preserved). Mirrors labels/validation.ts.
        const validated = deduped.filter((entry) => isValidLabelId(rootPath, extractLabelId(entry)))
        sm.setSessionLabels(sessionId, validated, action.cause)
        await safeAppendHistory(rootPath, sessionActionHistoryEntry(action, sessionActionOutcome.setLabels, true, { sessionId, labels: validated }))
        return { ok: true, sessionId }
      }

      if (action.type === 'send-message') {
        // Embedded host CAN inject into the live desktop session (unlike standalone).
        const message = action.message ?? ''
        // A resolved send is not a delivered one: under the no-throw setup
        // contract a backend that never starts resolves with an `error` event.
        const outcome = sm.sendMessageWithOutcome
          ? await sm.sendMessageWithOutcome(sessionId, message)
          : (await sm.sendMessage(sessionId, message), { ok: true as const })
        if (!outcome.ok) {
          await safeAppendHistory(rootPath, sessionActionHistoryEntry(action, sessionActionOutcome.error(outcome.error), false, { sessionId }))
          return { ok: false, error: outcome.error }
        }
        await safeAppendHistory(rootPath, sessionActionHistoryEntry(action, sessionActionOutcome.sendMessage, true, { sessionId }))
        return { ok: true, sessionId }
      }

      if (action.type === 'apply-context') {
        // fork(PLAN-030 Phase 3): straight through to the shared implementation on the
        // live SessionManager — the profile lookup, the escalation guard, and the outcome
        // vocabulary all live there, so this host cannot drift from the app-event executor
        // the way two hand-written copies would.
        const result = sm.applyContextProfile(sessionId, action.profile ?? '', action.cause)
        if (result.rejection) {
          await safeAppendHistory(rootPath, sessionActionHistoryEntry(action, result.rejection.outcome, false, { sessionId }))
          return { ok: true, note: result.rejection.note }
        }
        await safeAppendHistory(rootPath, sessionActionHistoryEntry(action, sessionActionOutcome.applyContext(action.profile ?? ''), true, { sessionId, applied: result.applied }))
        return { ok: true, sessionId }
      }

      // fork(PLAN-030 Phase 3): this used to be a bare `return { ok: true }` — an action
      // type this host does not implement was reported as a clean success and left no
      // trace anywhere, which is the exact silent-dead-rule failure Phase 0 exists to
      // eliminate, sitting one `if` away from the code that eliminates it. Adding
      // `apply-context` to `KNOWN_ACTION_TYPES` would have walked into it, since the
      // handler's `unknownActionTypes` reads that list and would have called it dispatched.
      // Recording it is the general fix: the *next* action type cannot repeat this.
      await safeAppendHistory(rootPath, sessionActionHistoryEntry(action, sessionActionOutcome.unhandledAction(action.type), false, { sessionId }))
      return { ok: true, note: 'unhandled-action' }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      await safeAppendHistory(rootPath, sessionActionHistoryEntry(action, sessionActionOutcome.error(message), false, { sessionId }))
      return { ok: false, error: message }
    }
  }

  return { executePrompt, executeSessionAction }
}
