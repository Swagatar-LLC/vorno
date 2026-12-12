/**
 * Server DTO types — data shapes used by RPC handlers and SessionManager.
 *
 * These were previously in apps/electron/src/shared/types.ts.
 * Extracted here so handler code in @craft-agent/server-core can import
 * from @craft-agent/shared/protocol without reaching into the app.
 */

import type {
  Message,
  TypedError,
  ContentBadge,
  ToolDisplayMeta,
  AnnotationV1,
  ContextUsageSnapshot,
  PermissionRequest as BasePermissionRequest,
  HeadroomConfig,
  HeadroomConfigOverrides,
  HeadroomConfigSources,
  MemoryConfig,
  MemoryConfigOverrides,
  MemoryConfigSources,
} from '@craft-agent/core/types'
import type { PermissionMode } from '../agent/mode-types'
import type { ThinkingLevel } from '../agent/thinking-levels'
import type { BoundPr, PrMonitorState } from './pr-watch'
import type { CustomEndpointConfig } from '../config/llm-connections'
import type {
  AuthRequest as SharedAuthRequest,
  CredentialInputMode as SharedCredentialInputMode,
  CredentialAuthRequest as SharedCredentialAuthRequest,
} from '../agent/index'

// Re-export generateMessageId for handler convenience
export { generateMessageId } from '@craft-agent/core/types'

// ---------------------------------------------------------------------------
// Session types
// ---------------------------------------------------------------------------

/**
 * Dynamic status ID referencing workspace status config.
 * Validated at runtime via validateSessionStatus().
 * Falls back to 'todo' if status doesn't exist.
 */
export type SessionStatus = string

export type BuiltInStatusId = 'todo' | 'in-progress' | 'needs-review' | 'done' | 'cancelled'

/**
 * Electron-specific Session type (includes runtime state).
 * Extends core Session with messages array and processing state.
 */
export interface Session {
  id: string
  workspaceId: string
  workspaceName: string
  name?: string
  /** Preview of first user message (from JSONL header, for lazy-loaded sessions) */
  preview?: string
  lastMessageAt: number
  messages: Message[]
  isProcessing: boolean
  isFlagged?: boolean
  /** Permission mode for this session ('safe', 'ask', 'guarded', 'allow-all') */
  permissionMode?: PermissionMode
  sessionStatus?: SessionStatus
  /** Labels (additive tags, many-per-session — bare IDs or "id::value" entries) */
  labels?: string[]
  lastReadMessageId?: string
  /**
   * Explicit unread flag - single source of truth for NEW badge.
   * Set to true when assistant message completes while user is NOT viewing.
   * Set to false when user views the session (and not processing).
   */
  hasUnread?: boolean
  enabledSourceSlugs?: string[]
  workingDirectory?: string
  sessionFolderPath?: string
  sharedUrl?: string
  sharedId?: string
  model?: string
  llmConnection?: string
  thinkingLevel?: ThinkingLevel
  /**
   * When true, Anthropic fast mode is enabled for this session — Claude SDK injects
   * `body.speed = 'fast'` via `Settings.fastMode`. Sticky per session; sessions
   * start with fastMode=false. Capability-gated by `ModelDefinition.supportsFastMode`.
   */
  fastMode?: boolean
  /** Coding mode: lean coding prompt + session-tool profile (fixed once the session has messages) */
  codingMode?: boolean
  /** Coding mode: PRs pinned to this session (chat-header PR carousel; see pr_bind / pr_unbind) */
  boundPrs?: BoundPr[]
  /** Coding mode: per-PR monitor state (auto-fix), keyed by PR id */
  prMonitors?: Record<string, PrMonitorState>
  lastMessageRole?: 'user' | 'assistant' | 'plan' | 'tool' | 'error'
  lastFinalMessageId?: string
  isAsyncOperationOngoing?: boolean
  /** @deprecated Use isAsyncOperationOngoing instead */
  isRegeneratingTitle?: boolean
  currentStatus?: {
    message: string
    statusType?: string
  }
  createdAt?: number
  messageCount?: number
  tokenUsage?: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
    contextTokens: number
    costUsd: number
    cacheReadTokens?: number
    cacheCreationTokens?: number
    /** Model's context window size in tokens (from SDK modelUsage) */
    contextWindow?: number
    contextUsage?: ContextUsageSnapshot
  }
  /** When true, session is hidden from session list (e.g., mini edit sessions) */
  hidden?: boolean
  isArchived?: boolean
  archivedAt?: number
  supportsBranching?: boolean
  /** Workspace-scoped project id this session is bound to (undefined = unbound) */
  projectId?: string
  /** Parent session id — when set, this session is a subtask of the parent (undefined = top-level task) */
  parentSessionId?: string
  /**
   * Id of the session this one was branched from (undefined = not a branch). Computed on read
   * from the persisted `branchFromSessionPath`; the session list nests a branch under its source.
   */
  branchFromSessionId?: string
  /** Kanban board column id ('todo' | 'in-progress' | 'done'); independent of sessionStatus */
  kanbanColumn?: string
  /** Tasks Conductor: slug of the task spec this session belongs to. */
  taskSlug?: string
  /** Tasks Conductor: id of the run that spawned this child session (child nodes only). */
  taskRunId?: string
  /** Tasks Conductor: id of the DAG node this child session executes (child nodes only). */
  taskNodeId?: string
  /** Tasks Conductor: total DAG node count (orchestrator only) — stable board progress denominator. */
  taskNodeCount?: number
  /** Tasks Conductor: generate-time draft orchestrator, hidden from the board until adopted by createTask. */
  taskDraft?: boolean
}

export interface CreateSessionOptions {
  name?: string
  permissionMode?: PermissionMode
  /**
   * Reasoning/thinking level override. When set, takes precedence over workspace
   * and global defaults. Silently ignored by the underlying SDK on non-reasoning
   * models (e.g. gpt-4o) — provider drivers don't attach the reasoning param to
   * the API request for models with `reasoning: false` in the Pi SDK catalog.
   */
  thinkingLevel?: ThinkingLevel
  /**
   * When true, enable Anthropic fast mode at session creation. Capability-gated
   * by `ModelDefinition.supportsFastMode`; silently ignored on unsupported models.
   */
  fastMode?: boolean
  /**
   * Working directory for the session:
   * - 'user_default' or undefined: Use workspace's configured default working directory
   * - 'none': No working directory (session folder only)
   * - Absolute path string: Use this specific path
   */
  workingDirectory?: string | 'user_default' | 'none'
  model?: string
  llmConnection?: string
  systemPromptPreset?: 'default' | 'mini' | string
  hidden?: boolean
  /** Nobody answers prompts in this session (CLI runs): features that would add a prompt skip it. */
  unattended?: boolean
  /** Start in coding mode (lean coding prompt + session-tool profile). Falls back to the workspace default. */
  codingMode?: boolean
  sessionStatus?: SessionStatus
  labels?: string[]
  isFlagged?: boolean
  enabledSourceSlugs?: string[]
  /**
   * Message ID to branch from. This is a hard context cutoff:
   * the new session must not include model context from later parent messages.
   */
  branchFromMessageId?: string
  /** Parent session ID used together with branchFromMessageId. */
  branchFromSessionId?: string
  /** Bind the new session to a workspace project (inherits project's workingDirectory). */
  projectId?: string
  /**
   * The child keeps its own project when its parent moves (the session's `projectOverride`).
   * Only for a child chosen to be in another project than its parent, e.g. a `spawn_session`
   * that names one; a child without it follows its parent's project.
   */
  projectOverride?: boolean
  /** Mark the new session as a subtask of this parent session (undefined = top-level task). */
  parentSessionId?: string
  /** Tasks Conductor: slug of the task spec this session belongs to (orchestrator + child nodes). */
  taskSlug?: string
  /** Tasks Conductor: id of the run that spawned this child session (child nodes only). */
  taskRunId?: string
  /** Tasks Conductor: id of the DAG node this child session executes (child nodes only). */
  taskNodeId?: string
  /** Tasks Conductor: mark the orchestrator as a generate-time draft (hidden until adopted by createTask). */
  taskDraft?: boolean
  /**
   * Apply the reserved "Task" label (valueType 'number') after creation. Top-level sessions
   * allocate the next task number; sessions with a `parentSessionId` inherit the parent's
   * number (labeling a plain-chat parent in the same pass). Task flows opt in; plain chats don't.
   */
  applyTaskLabel?: boolean
}

export interface RemoteSessionTransferPayload {
  sourceSessionId: string
  name?: string
  sessionStatus?: SessionStatus
  labels?: string[]
  permissionMode?: PermissionMode
  summary: string
}

export interface ImportRemoteSessionTransferResult {
  sessionId: string
}

// ---------------------------------------------------------------------------
// Background tasks — wire contract for sessions:getBackgroundTaskOutput / stopBackgroundTask.
// ---------------------------------------------------------------------------

export interface BackgroundTaskStep {
  /** Tool name as the agent called it (`Bash`, `Read`, `mcp__linear__list_issues`) */
  tool: string
  /** What the call worked on: a file name, command, pattern, URL or description */
  label?: string
}

/** A background task's output, digested for the task chip's card (see server-core background-task-output.ts). */
export type BackgroundTaskOutput =
  | { kind: 'text'; text: string; truncated: boolean }
  | {
      kind: 'agent'
      /** The agent's latest message: its progress note while it runs, its answer once done */
      message: string | null
      /** Its most recent tool calls, oldest first */
      steps: BackgroundTaskStep[]
      truncated: boolean
    }

export interface StopBackgroundTaskResult {
  /** True when the stop request reached a live task; the stopped status arrives as a task_completed event */
  success: boolean
  /** Why nothing was stopped (e.g. the task ended with the turn that ran it) */
  error?: string
}

// ---------------------------------------------------------------------------
// Tasks (Conductor) DTOs — wire contract for the tasks:* channels.
// ---------------------------------------------------------------------------

export interface TaskValidationIssueDto {
  /** Dotted path into the spec, e.g. "nodes.design.depends_on". */
  path: string
  message: string
  severity: 'error' | 'warning'
  suggestion?: string
}

export interface TaskValidationResultDto {
  valid: boolean
  errors: TaskValidationIssueDto[]
  warnings: TaskValidationIssueDto[]
  /** Pre-flight estimate: total nodes and how many sessions a run would spawn. */
  estimate?: { nodeCount: number; sessionNodeCount: number }
}

export interface TaskCreateRequest {
  /** task.yaml source text (authoritative). */
  yaml: string
  /**
   * When this YAML was authored by a `tasks:generate` orchestrator, the id of that hidden
   * draft session. tasks:create promotes it in place (clears taskDraft, binds taskSlug)
   * instead of minting a second top-level session — preventing duplicate board tiles (#bug1).
   * Only honored when the draft is still unadopted and its slug matches; otherwise ignored.
   */
  orchestratorSessionId?: string
  /**
   * Edit-mode bind: the id of an existing, board-visible session (e.g. a quick-add tile) that the
   * user is saving this spec onto. tasks:create calls `bindExistingSessionToTask` and HARD-ERRORS
   * if the bind fails — it must never fall through to minting a fresh orchestrator (that would
   * leave a duplicate tile). Distinct from `orchestratorSessionId`, which adopts a hidden draft.
   */
  attachToExistingSession?: string
}

export interface TaskCreateResult {
  /** Empty string when validation failed — inspect `validation`. */
  slug: string
  /** The persistent parent/orchestrator session (author + final verifier). */
  orchestratorSessionId: string
  validation: TaskValidationResultDto
  /**
   * Resolved id of the reserved "Task" label applied to the orchestrator. May differ from the
   * literal 'task' (a user-owned label with that name forces a fresh slug like 'task-2'), so
   * navigation/filtering MUST use this id. Undefined when label application failed (fail-soft).
   */
  taskLabelId?: string
}

export interface TaskGenerateRequest {
  /** Natural-language goal the orchestrator turns into a task.yaml DAG. */
  goal: string
  /** Optional working title for the task / orchestrator session. */
  title?: string
  /** Optional model for the orchestrator session (defaults to the session default). */
  model?: string
  /** Optional working directory for the orchestrator session (defaults to project/workspace cwd). */
  cwd?: string
  /** Project to bind the draft orchestrator to, so it authors against the project's `<project_context>`. */
  projectId?: string
  /**
   * LLM connection slug that serves `model`. Required for non-default (e.g. pi/*) models — without it
   * the authoring turn can't resolve a backend and completes instantly with no output (invalid spec).
   */
  llmConnection?: string
  /** Task-level source slugs the draft orchestrator may author against (omitted → workspace default). */
  enabledSourceSlugs?: string[]
  /** Permission mode for the draft orchestrator, so its authoring turn matches the task's chosen
   *  autonomy from the start instead of running at the workspace default until adoption. */
  permissionMode?: PermissionMode
}

/**
 * Synchronous ack for `tasks:generate`. The orchestrator session is created immediately
 * (cheap) and returned right away; the authored spec arrives later via the `tasks:generated`
 * push event. This keeps the RPC well under the uniform client timeout even when authoring
 * takes longer than the request budget.
 */
export interface TaskGenerateAck {
  /** The persistent orchestrator session, reachable immediately so its work is never lost. */
  orchestratorSessionId: string
}

export interface TaskGenerateResult {
  /** The persistent orchestrator session that authored the spec (also handles revisions). */
  orchestratorSessionId: string
  /** Slug of the authored spec; empty when generation produced an invalid spec. */
  slug: string
  /** Parsed TaskSpec when valid (consumers cast to TaskSpec from @craft-agent/shared/tasks). */
  spec?: unknown
  /** The raw task.yaml the orchestrator produced — shown and editable in the editor. */
  yaml: string
  validation: TaskValidationResultDto
  /** Set when generation failed before producing a spec (e.g. orchestrator turn errored/timed out). */
  error?: string
}

export interface TaskRunRequest {
  slug: string
  runId?: string
  orchestratorSessionId?: string
  params?: Record<string, unknown>
}

export interface TaskNodeRunStateDto {
  id: string
  /** pending | running | done | failed | cancelled | skipped */
  state: string
  sessionId?: string
  attempt: number
}

export interface TaskRunSnapshotDto {
  slug: string
  runId: string
  taskId: string
  /** running | paused | verifying | stopped | completed | failed */
  status: string
  orchestratorSessionId?: string
  nodes: TaskNodeRunStateDto[]
  /** Sum of each child's (input + output) tokens observed at completion. */
  tokensUsed: number
}

export interface TaskGetResult {
  slug: string
  validation: TaskValidationResultDto
  /** The parsed TaskSpec (from @craft-agent/shared/tasks) when valid; consumers cast. */
  spec?: unknown
  /** Active run snapshot when a runId was supplied and known; otherwise null. */
  run?: TaskRunSnapshotDto | null
}

/** One subtask's outcome in a completed/persisted run, for the editor's Results tab. */
export interface TaskResultNodeDto {
  id: string
  title: string
  /** pending | running | done | failed | cancelled | skipped */
  state: string
  /** The child session that ran this node, recovered from the run log (drill-in link). */
  sessionId?: string
  /** The node's recorded final output text (from nodes/<id>.json), when present. */
  output?: string
}

/** One verifier verdict as shown in the Results view. */
export interface TaskVerdictDto {
  result: 'pass' | 'fail' | 'unparsed'
  reason?: string
  nodes?: string[]
  /**
   * `decision` when the verdict was read out of a reply without a VERDICT line by the decision
   * model (opt-in layer); absent for a parsed VERDICT line. The UI marks inferred verdicts.
   */
  via?: 'parsed' | 'decision'
  /** Decision-model verdicts only: confidence of the winning option (0..1). */
  confidence?: number
}

/**
 * Storage-backed read of a task run's outcome — verdict + per-node final output, recovered from
 * the persisted run artifacts (run-log.jsonl, nodes/<id>.json, per-run spec.json snapshot). Unlike
 * `TaskRunSnapshotDto` this survives restart and does not require an active in-memory run.
 */
export interface TaskResultsDto {
  slug: string
  /** The run inspected; null when the task has never been run. */
  runId: string | null
  /** All run ids for this task (newest last), for a run picker. */
  runIds: string[]
  /** The most recent verdict (kept for back-compat with single-verdict consumers). */
  verdict?: TaskVerdictDto
  /** Every verdict in order (a FAIL→repair loop produces several), for the Results history view. */
  verdicts?: TaskVerdictDto[]
  /** Repair-loop accounting: attempts consumed (= count of FAIL verdicts) and the resolved cap. */
  repair?: { used: number; max: number }
  /** Terminal run status recovered from the run-log (completed | failed | stopped | …). */
  runStatus?: string
  /** The run's acceptance criteria (from the per-run spec snapshot), shown above the verdict. */
  acceptanceCriteria?: string
  nodes: TaskResultNodeDto[]
}

export interface PermissionModeState {
  permissionMode: PermissionMode
  previousPermissionMode?: PermissionMode
  transitionDisplay?: string
  modeVersion: number
  changedAt: string
  changedBy: 'user' | 'system' | 'restore' | 'automation' | 'unknown'
}

// ---------------------------------------------------------------------------
// Session events (main → renderer)
// ---------------------------------------------------------------------------

// turnId: Correlation ID from the API's message.id, groups all events in an assistant turn
export type SessionEvent =
  | { type: 'text_discard'; sessionId: string; turnId: string }
  // Remove these turns' assistant text and these tool calls (a reply the backend took back)
  | { type: 'messages_retracted'; sessionId: string; turnIds: string[]; toolUseIds: string[] }
  | { type: 'retry'; sessionId: string; phase: 'backoff'; message: string }
  | { type: 'retry'; sessionId: string; phase: 'active' | 'end' }
  | { type: 'text_delta'; sessionId: string; delta: string; turnId?: string }
  | { type: 'text_complete'; sessionId: string; text: string; isIntermediate?: boolean; turnId?: string; parentToolUseId?: string; timestamp?: number; messageId?: string }
  | { type: 'tool_start'; sessionId: string; toolName: string; toolUseId: string; toolInput: Record<string, unknown>; toolIntent?: string; toolDisplayName?: string; toolDisplayMeta?: ToolDisplayMeta; turnId?: string; parentToolUseId?: string; timestamp?: number }
  // headroom* (fork: PLAN-040 / SUV-0026) carry the compression marker to the
  // renderer so the session view can show what was compressed and offer the
  // original. Optional and absent on every uncompressed path — a client that
  // does not know these fields is unaffected.
  // toolInput: replaces the input sent with tool_start (a browser_tool password fill is redacted once its result is known)
  | { type: 'tool_result'; sessionId: string; toolUseId: string; toolName: string; result: string; turnId?: string; parentToolUseId?: string; isError?: boolean; timestamp?: number; toolInput?: Record<string, unknown>; headroomHandle?: string; headroomOriginalBytes?: number; headroomCompressedBytes?: number }
  | { type: 'error'; sessionId: string; error: string; timestamp?: number }
  | { type: 'typed_error'; sessionId: string; error: TypedError; timestamp?: number }
  | { type: 'complete'; sessionId: string; tokenUsage?: Session['tokenUsage']; hasUnread?: boolean; backgroundTasksAlive?: boolean }
  | { type: 'interrupted'; sessionId: string; message?: Message; queuedMessages?: string[] }
  | { type: 'status'; sessionId: string; message: string; statusType?: 'compacting' }
  | { type: 'info'; sessionId: string; message: string; statusType?: 'compaction_complete'; level?: 'info' | 'warning' | 'error' | 'success'; timestamp?: number }
  | { type: 'title_generated'; sessionId: string; title: string }
  | { type: 'title_regenerating'; sessionId: string; isRegenerating: boolean }
  | { type: 'async_operation'; sessionId: string; isOngoing: boolean }
  | { type: 'working_directory_changed'; sessionId: string; workingDirectory: string }
  | { type: 'permission_request'; sessionId: string; request: PermissionRequest }
  // A permission prompt was answered (from any window, the WebUI or a chat binding): drop it everywhere.
  | { type: 'permission_resolved'; sessionId: string; requestId: string; allowed: boolean }
  | { type: 'credential_request'; sessionId: string; request: CredentialRequest }
  | { type: 'permission_mode_changed'; sessionId: string; permissionMode: PermissionMode; previousPermissionMode?: PermissionMode; transitionDisplay?: string; modeVersion?: number; changedAt?: string; changedBy?: PermissionModeState['changedBy'] }
  | { type: 'plan_submitted'; sessionId: string; message: Message }
  | { type: 'sources_changed'; sessionId: string; enabledSourceSlugs: string[] }
  | { type: 'coding_mode_changed'; sessionId: string; codingMode: boolean }
  | { type: 'labels_changed'; sessionId: string; labels: string[] }
  | { type: 'project_id_changed'; sessionId: string; projectId: string | null }
  | { type: 'connection_changed'; sessionId: string; connectionSlug: string; supportsBranching?: boolean }
  | { type: 'task_backgrounded'; sessionId: string; toolUseId: string; taskId: string; intent?: string; turnId?: string; kind?: 'workflow' | 'task'; workflowId?: string }
  | { type: 'shell_backgrounded'; sessionId: string; toolUseId: string; shellId: string; intent?: string; command?: string; turnId?: string }
  | { type: 'task_progress'; sessionId: string; toolUseId: string; elapsedSeconds: number; turnId?: string }
  | { type: 'task_activity'; sessionId: string; taskId: string; toolUseId?: string; summary?: string; lastToolName?: string; toolUses?: number; turnId?: string }
  | { type: 'task_completed'; sessionId: string; taskId: string; status: 'completed' | 'failed' | 'stopped'; outputFile?: string; summary?: string; turnId?: string; toolUseId?: string; launchedHere?: boolean }
  | { type: 'workflow_agent_completed'; sessionId: string; workflowId: string; agentId: string; turnId?: string }
  | { type: 'shell_killed'; sessionId: string; shellId: string }
  // freshTurn (fork, v0.16.2 merge, A1 D4): true only on the user_message that starts a new turn
  // (not a steer, not a queued message). Additive and optional: older peers ignore it. REST-routed
  // chats end the previous turn's stream when another message arrives with this flag set.
  | { type: 'user_message'; sessionId: string; message: Message; status: 'accepted' | 'queued' | 'processing'; optimisticMessageId?: string; freshTurn?: boolean }
  | { type: 'session_flagged'; sessionId: string }
  | { type: 'session_unflagged'; sessionId: string }
  | { type: 'session_archived'; sessionId: string }
  | { type: 'session_unarchived'; sessionId: string }
  | { type: 'name_changed'; sessionId: string; name?: string }
  | { type: 'session_model_changed'; sessionId: string; model: string | null }
  | { type: 'session_status_changed'; sessionId: string; sessionStatus: SessionStatus }
  | { type: 'session_metadata_changed'; sessionId: string; changes: Partial<Pick<Session, 'taskNodeCount' | 'kanbanColumn' | 'taskDraft' | 'taskSlug' | 'projectId'>> }
  | { type: 'session_deleted'; sessionId: string }
  | { type: 'session_created'; sessionId: string }
  | { type: 'session_shared'; sessionId: string; sharedUrl: string }
  | { type: 'session_unshared'; sessionId: string }
  | { type: 'auth_request'; sessionId: string; message: Message; request: SharedAuthRequest }
  | { type: 'auth_completed'; sessionId: string; requestId: string; success: boolean; cancelled?: boolean; error?: string }
  | { type: 'source_activated'; sessionId: string; sourceSlug: string; originalMessage: string }
  | { type: 'usage_update'; sessionId: string; tokenUsage: Pick<NonNullable<Session['tokenUsage']>, 'inputTokens' | 'contextWindow' | 'contextUsage'> }
  | { type: 'message_annotations_updated'; sessionId: string; messageId: string; annotations: AnnotationV1[] }
  | { type: 'working_directory_error'; sessionId: string; error: string }

export interface SendMessageOptions {
  skillSlugs?: string[]
  badges?: ContentBadge[]
  optimisticMessageId?: string
  /**
   * When true, the message drives a turn (reaches the model) but is marked
   * `hidden` on the persisted `Message` so it never renders as a transcript
   * bubble. Used for system-generated nudges (e.g. WS2 background-task-completion
   * surfacing) that should wake the agent without looking user-authored.
   */
  hidden?: boolean
  // NOTE: this type is a WIRE DTO — it crosses RPC, is stored on
  // `managed.lastSentOptions`, and is replayed by the auth-retry path. Only
  // add serializable, replay-safe fields. The Page-callback delivery seam
  // deliberately lives OUTSIDE this shape, in SessionManager's internal
  // options, because it carries closures that must never be persisted,
  // serialized, or re-run by a retry.
  /**
   * Thinking level for this turn only (and its automatic retries); the session's own level is
   * unchanged and no adaptive-thinking check runs. Used by app-driven turns with a known shape,
   * e.g. the tasks:generate authoring turn.
   */
  thinkingLevel?: ThinkingLevel
}

// ---------------------------------------------------------------------------
// Session commands (consolidated operations)
// ---------------------------------------------------------------------------

export type SessionCommand =
  | { type: 'flag' }
  | { type: 'unflag' }
  | { type: 'archive' }
  | { type: 'unarchive' }
  | { type: 'rename'; name: string }
  | { type: 'setSessionStatus'; state: SessionStatus }
  | { type: 'markRead' }
  | { type: 'markUnread' }
  | { type: 'setActiveViewing'; workspaceId: string }
  | { type: 'setPermissionMode'; mode: PermissionMode }
  | { type: 'setThinkingLevel'; level: ThinkingLevel }
  | { type: 'setFastMode'; enabled: boolean }
  | { type: 'setCodingMode'; enabled: boolean }
  /** Coding mode is fixed once a session has messages: continue in a new session with it switched. Returns `{ sessionId }`. */
  | { type: 'continueInNewSession'; codingMode: boolean }
  | { type: 'updateWorkingDirectory'; dir: string }
  | { type: 'setSources'; sourceSlugs: string[] }
  | { type: 'setLabels'; labels: string[] }
  /**
   * Move the session and `additionalSessionIds` (same workspace, at most
   * MAX_PROJECT_MOVE_SESSIONS in all) to a project, `null` = no project; the chats nested under
   * them follow unless one keeps its own project. Returns a `ProjectMoveResult`; an older server
   * returns nothing and moves only the session itself.
   */
  | { type: 'setProjectId'; projectId: string | null; additionalSessionIds?: string[] }
  /** Put chats back as a `ProjectMoveResult` found them (Undo): exactly these, nothing follows. Returns a `ProjectMoveResult`. */
  | { type: 'restoreProjectIds'; sessions: SessionProjectState[] }
  | { type: 'setKanbanColumn'; column: string | null }
  | { type: 'showInFinder' }
  | { type: 'copyPath' }
  | { type: 'shareToViewer' }
  | { type: 'updateShare' }
  | { type: 'revokeShare' }
  | { type: 'refreshTitle' }
  | { type: 'setConnection'; connectionSlug: string; switchAccount?: boolean }
  | { type: 'setPendingPlanExecution'; planPath: string; draftInputSnapshot?: string }
  | { type: 'markCompactionComplete' }
  | { type: 'markPendingPlanExecutionDispatched' }
  | { type: 'clearPendingPlanExecution' }
  | { type: 'addAnnotation'; messageId: string; annotation: AnnotationV1 }
  | { type: 'removeAnnotation'; messageId: string; annotationId: string }
  | { type: 'updateAnnotation'; messageId: string; annotationId: string; patch: Partial<AnnotationV1> }

/** Most chats one `setProjectId` or `restoreProjectIds` command names; clients split a bigger selection. */
export const MAX_PROJECT_MOVE_SESSIONS = 500

/** A chat's project binding: `projectOverride` = it keeps that project when its parent moves. */
export interface SessionProjectState {
  id: string
  projectId: string | null
  projectOverride: boolean
}

/** A chat a project move changed, with its binding before the move (what Undo restores). */
export interface ProjectMoveEntry {
  id: string
  previousProjectId: string | null
  previousOverride: boolean
}

/** What `setProjectId` and `restoreProjectIds` changed: only chats whose binding differs afterwards. */
export interface ProjectMoveResult {
  moved: ProjectMoveEntry[]
}

export interface NewChatActionParams {
  input?: string
  name?: string
}

// ---------------------------------------------------------------------------
// Permission / credential types
// ---------------------------------------------------------------------------

export type { BasePermissionRequest }

/**
 * Permission request with session context (for multi-session Electron app)
 */
export interface PermissionRequest extends BasePermissionRequest {
  sessionId: string
}

export interface PermissionResponseOptions {
  rememberForMinutes?: number
}

// Re-export for handler convenience
export type { SharedCredentialInputMode as CredentialInputMode }
export type CredentialRequest = SharedCredentialAuthRequest
export type { SharedAuthRequest as AuthRequest }

export interface CredentialResponse {
  type: 'credential'
  value?: string
  username?: string
  password?: string
  headers?: Record<string, string>
  cancelled: boolean
}

// ---------------------------------------------------------------------------
// Directory browsing types (remote mode)
// ---------------------------------------------------------------------------

/** Server-side directory listing result (for remote directory browsing). */
export interface DirectoryListingResult {
  /** Normalized absolute path of the listed directory (after resolve(), not symlink-resolved). */
  currentPath: string
  /** Parent directory path, or null if at root. */
  parentPath: string | null
  /** Pre-split breadcrumb segments for display (computed server-side). */
  breadcrumbs: Array<{ name: string; path: string }>
  /** Server platform info. */
  platform: 'win32' | 'darwin' | 'linux'
  /** Whether the server truncated the directory list for safety/performance. */
  truncated: boolean
  /** Total number of matching child directories before truncation. */
  totalEntries: number
  /** Child directory entries. */
  entries: Array<{ name: string; path: string; isSymlink: boolean }>
}

// ---------------------------------------------------------------------------
// File types
// ---------------------------------------------------------------------------

export interface FileAttachment {
  type: 'image' | 'text' | 'pdf' | 'office' | 'audio' | 'archive' | 'unknown'
  path: string
  name: string
  mimeType: string
  base64?: string
  text?: string
  size: number
  thumbnailBase64?: string
}

export interface SessionFile {
  name: string
  path: string
  type: 'file' | 'directory'
  size?: number
  children?: SessionFile[]
}

export interface FileSearchResult {
  name: string
  path: string
  type: 'file' | 'directory'
  relativePath: string
}

// ---------------------------------------------------------------------------
// LLM connection types
// ---------------------------------------------------------------------------

/**
 * Resolved Anthropic OAuth identity (issue #838), captured from the
 * token-exchange response. Shape mirrors `ClaudeOAuthIdentity` in
 * `auth/claude-oauth.ts`; kept in the protocol layer so DTOs stay decoupled
 * from the auth module. All fields optional and fail-soft.
 */
export interface ClaudeOAuthIdentityDto {
  account?: { uuid?: string; emailAddress?: string }
  organization?: { uuid?: string; name?: string }
}

export interface LlmConnectionSetup {
  slug: string
  credential?: string
  baseUrl?: string | null
  defaultModel?: string | null
  models?: string[] | null
  piAuthProvider?: string
  modelSelectionMode?: 'automaticallySyncedFromProvider' | 'userDefined3Tier'
  /** When true, reject setup if the connection doesn't already exist (reauth guard). */
  updateOnly?: boolean
  /** Custom endpoint protocol for arbitrary OpenAI/Anthropic-compatible APIs */
  customEndpoint?: CustomEndpointConfig
  /** IAM credentials for Pi+Bedrock (piAuthProvider='amazon-bedrock') connections */
  iamCredentials?: {
    accessKeyId: string
    secretAccessKey: string
    sessionToken?: string
  }
  /** AWS region for Pi+Bedrock connections */
  awsRegion?: string
  /** Bedrock authentication method — determines auth type for Pi+Bedrock connections */
  bedrockAuthMethod?: 'iam_credentials' | 'environment'
  /**
   * Resolved Anthropic OAuth identity (issue #838), threaded through setup so it
   * persists for both new and re-auth connections. Optional and fail-soft.
   */
  oauthIdentity?: ClaudeOAuthIdentityDto
}

export interface TestLlmConnectionParams {
  provider: 'anthropic' | 'pi'
  apiKey: string
  /**
   * Slug of the connection being edited. Lets the server resolve the masked
   * GET_API_KEY placeholder back to the stored credential for the test.
   */
  connectionSlug?: string
  baseUrl?: string
  model?: string
  piAuthProvider?: string
  /** Optional custom endpoint protocol hint so setup tests mirror runtime routing */
  customEndpoint?: CustomEndpointConfig
}

export interface TestLlmConnectionResult {
  success: boolean
  error?: string
}

// ---------------------------------------------------------------------------
// Source / skill types
// ---------------------------------------------------------------------------

export interface SkillFile {
  name: string
  type: 'file' | 'directory'
  size?: number
  children?: SkillFile[]
}

export interface OAuthResult {
  success: boolean
  error?: string
}

export interface McpValidationResult {
  success: boolean
  error?: string
  tools?: string[]
}

export interface McpToolWithPermission {
  name: string
  description?: string
  allowed: boolean
}

export interface McpToolsResult {
  success: boolean
  error?: string
  tools?: McpToolWithPermission[]
}

// ---------------------------------------------------------------------------
// Search types
// ---------------------------------------------------------------------------

export interface SessionSearchMatch {
  sessionId: string
  lineNumber: number
  snippet: string
}

export interface SessionSearchResult {
  sessionId: string
  matchCount: number
  matches: SessionSearchMatch[]
}

// ---------------------------------------------------------------------------
// Session result types
// ---------------------------------------------------------------------------

export interface UnreadSummary {
  totalUnreadSessions: number
  byWorkspace: Record<string, number>
  hasUnreadByWorkspace: Record<string, boolean>
}

export interface ShareResult {
  success: boolean
  url?: string
  error?: string
}

export interface RefreshTitleResult {
  success: boolean
  title?: string
  error?: string
}

// ---------------------------------------------------------------------------
// Plan types
// ---------------------------------------------------------------------------

export interface PlanStep {
  id: string
  description: string
  tools?: string[]
  status?: 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped'
}

export interface Plan {
  id: string
  title: string
  summary?: string
  steps: PlanStep[]
  questions?: string[]
  state?: 'creating' | 'refining' | 'ready' | 'executing' | 'completed' | 'cancelled'
  createdAt?: number
  updatedAt?: number
}

// ---------------------------------------------------------------------------
// System types
// ---------------------------------------------------------------------------

export interface GitBashStatus {
  found: boolean
  path: string | null
  platform: 'win32' | 'darwin' | 'linux'
}

export interface UpdateInfo {
  available: boolean
  currentVersion: string
  latestVersion: string | null
  downloadState: 'idle' | 'downloading' | 'ready' | 'installing' | 'error'
  downloadProgress: number
  error?: string
}

// ---------------------------------------------------------------------------
// Workspace types
// ---------------------------------------------------------------------------

/**
 * Token-usage threshold pair for the context-window indicator (PLAN-003).
 * Both values are fractions in (0, 1) with `warn` strictly less than `danger`.
 */
export interface TokenUsageThresholdsDto {
  warn: number
  danger: number
}

/**
 * fork(PLAN-055, SUV-0072): automatic handoff on the context warning threshold.
 * Additive, optional, and identical to `AutoHandoffConfig` so what a client
 * reads back is exactly what it may write.
 */
export interface AutoHandoffSettingsDto {
  enabled?: boolean
  prompt?: string
  status?: string
  archive?: boolean
}

export interface WorkspaceSettings {
  name?: string
  model?: string
  permissionMode?: PermissionMode
  cyclablePermissionModes?: PermissionMode[]
  thinkingLevel?: ThinkingLevel
  /** Workspace-level default for Anthropic fast mode. Per-session value overrides. */
  fastMode?: boolean
  /** Start new sessions in coding mode */
  codingMode?: boolean
  workingDirectory?: string
  localMcpEnabled?: boolean
  defaultLlmConnection?: string
  enabledSourceSlugs?: string[]
  /** Per-provider token-usage thresholds, keyed by `LlmConnection.providerType`. */
  tokenUsageThresholds?: Record<string, TokenUsageThresholdsDto>
  /** Per-model token-usage threshold overrides, keyed by model ID. Beats the per-provider default. */
  tokenUsageModelOverrides?: Record<string, TokenUsageThresholdsDto>
  /** Automatic handoff on the context warning threshold (fork: PLAN-055). Off by default. */
  autoHandoff?: AutoHandoffSettingsDto
  /**
   * Minutes an idle session keeps its warm agent runtime before SessionManager
   * disposes it (PLAN-038). 0 disables eviction. Default: 60.
   */
  idleAgentTtlMinutes?: number
  /**
   * Minutes a hidden, unbound, session-created browser window survives before
   * the idle reaper destroys it (PLAN-047, SUV-0044). User-opened windows are
   * never reaped. 0 disables reaping. Default: 60.
   */
  idleBrowserTtlMinutes?: number
  /** Feature flag for the Workbench surface (ADR-0014, PLAN-024). Default off. */
  workbenchEnabled?: boolean
  /** Pages capability (ADR-0033, PLAN-052). Default off per workspace. */
  pagesEnabled?: boolean
  /** Feature flag for the Artifact Home surface (ADR-0016, PLAN-025). Default off. */
  artifactsEnabled?: boolean
  /**
   * Named artifact root bindings (ADR-0016 §2). 'workspace' is reserved and
   * implicit. The value widens additively (ADR-0019 §1): a bare `string` is the
   * filesystem shorthand (an absolute path), or a `RootBindingConfig` object
   * discriminated by `kind`. Existing string-map configs parse unchanged.
   */
  artifactRoots?: Record<string, string | RootBindingConfig>
  /**
   * This workspace's Headroom override layer (PLAN-040, SUV-0017) — the only
   * writable half, and the one key both read and written under this name.
   * `undefined` means the workspace overrides nothing and inherits entirely.
   *
   * The instance base config is deliberately NOT settable here: its editing
   * surface is decided with the server-hosted end-state.
   */
  headroom?: HeadroomConfigOverrides
  /**
   * Derived, read-only companion to `headroom` (PLAN-040, SUV-0017): the
   * effective config, what it would be with no workspace override, and
   * per-field provenance — all from the SUV-0016 resolver. A client renders
   * these; it never recomputes them, and it cannot write them.
   *
   * Split from `headroom` rather than folded into it so the generic
   * `updateWorkspaceSetting(key, value)` contract stays honest: for every key,
   * what you read back is what you may write.
   */
  headroomView?: HeadroomConfigViewDto
  /**
   * This workspace's memory override layer (PLAN-040, SUV-0029 + SUV-0040;
   * ADR-0031). A **sibling** of `headroom`, never a section inside it: memory is
   * a capability with providers, and Headroom is one of those providers. Folding
   * it under `headroom` would make "memory off because Headroom off" a wire fact
   * instead of a configuration.
   *
   * `undefined` means the workspace overrides nothing and inherits entirely. As
   * with `headroom`, the instance base layer is deliberately not settable here.
   */
  memory?: MemoryConfigOverrides
  /**
   * Derived, read-only companion to `memory` — same split, same reason as
   * `headroomView`: for every key a client can write, what it reads back under
   * that name is exactly what it may write, and everything derived lives under
   * a different name.
   *
   * Note this carries *configuration*, not provider state. What the selected
   * provider can actually do today is a separate, live question answered by
   * `RPC_CHANNELS.memory.CAPABILITIES_GET`, because it depends on the host's
   * filesystem rather than on any stored config.
   */
  memoryView?: MemoryConfigViewDto
  /** Chat starter prompts shown on an empty session (upstream v0.16.x). */
  chatStarters?: Array<{ label: string; prompt: string }>
}

/** Read-side Headroom view for one workspace (PLAN-040, SUV-0017). */
export interface HeadroomConfigViewDto {
  /** Resolved: workspace override → instance base → disabled defaults. */
  effective: HeadroomConfig
  /** Resolved with the workspace layer removed — what clearing reverts to. */
  instanceEffective: HeadroomConfig
  /** The workspace layer exactly as stored; absent when there is none. */
  overrides?: HeadroomConfigOverrides
  /** Which layer supplied each effective field. */
  sources: HeadroomConfigSources
}

/**
 * Read-side memory config view for one workspace (PLAN-040, SUV-0029 +
 * SUV-0040). Structurally identical to {@link HeadroomConfigViewDto} on
 * purpose — two config surfaces in one product that report provenance
 * differently is a bug waiting for a support ticket.
 */
export interface MemoryConfigViewDto {
  /** Resolved: workspace override → instance base → disabled defaults. */
  effective: MemoryConfig
  /** Resolved with the workspace layer removed — what clearing reverts to. */
  instanceEffective: MemoryConfig
  /** The workspace layer exactly as stored; absent when there is none. */
  overrides?: MemoryConfigOverrides
  /** Which layer supplied each effective field. */
  sources: MemoryConfigSources
}

// ---------------------------------------------------------------------------
// Auth result types
// ---------------------------------------------------------------------------

export interface ClaudeOAuthResult {
  success: boolean
  token?: string
  error?: string
  /**
   * Resolved Anthropic identity (issue #838), forwarded to the renderer so it
   * can thread it into the SETUP payload (which is what persists it). Present
   * only when the token-exchange response carried identity.
   */
  identity?: ClaudeOAuthIdentityDto
}

// ---------------------------------------------------------------------------
// Automation types
// ---------------------------------------------------------------------------

export type TestAutomationAction =
  | { type: 'prompt'; prompt: string; llmConnection?: string; model?: string; thinkingLevel?: ThinkingLevel; fastMode?: boolean }
  | { type: 'webhook'; url: string; method?: string; headers?: Record<string, string>; bodyFormat?: 'json' | 'form' | 'raw'; body?: unknown; captureResponse?: boolean; auth?: { type: 'basic'; username: string; password: string } | { type: 'bearer'; token: string } }
  | { type: 'script'; script: string; args?: string[]; runtime?: 'bun' | 'node' | 'python3'; timeoutMs?: number; page?: string }

export interface TestAutomationPayload {
  workspaceId: string
  automationId?: string
  automationName?: string
  actions: TestAutomationAction[]
  permissionMode?: PermissionMode
  labels?: string[]
  /** Forwarded from the matcher; routes test-run sessions into a Telegram topic when paired. */
  telegramTopic?: string
}

export type TestAutomationActionResult =
  | { type: 'prompt'; success: boolean; stderr?: string; sessionId?: string; duration: number }
  | { type: 'webhook'; success: boolean; url: string; statusCode: number; error?: string; duration: number }
  | { type: 'script'; success: boolean; script: string; exitCode: number | null; stdout?: string; error?: string; duration: number }

export interface TestAutomationResult {
  actions: TestAutomationActionResult[]
}

export type { AutomationLoadIssue } from '../automations/types'

/**
 * `automations:get` returns the raw automations.json with this key added: the
 * automations that will not run, and why — computed with the same lenient load
 * the runtime uses, so the screen and the runtime agree. Older clients ignore it.
 */
export const AUTOMATIONS_LOAD_ISSUES_KEY = '_loadIssues'

// ---------------------------------------------------------------------------
// Window types
// ---------------------------------------------------------------------------

export type WindowCloseRequestSource = 'keyboard-shortcut' | 'window-button' | 'unknown'

export interface WindowCloseRequest {
  source: WindowCloseRequestSource
}

// ---------------------------------------------------------------------------
// Browser / navigation types (data shapes used by BroadcastEventMap)
// ---------------------------------------------------------------------------

export interface BrowserInstanceInfo {
  id: string
  url: string
  title: string
  favicon: string | null
  isLoading: boolean
  canGoBack: boolean
  canGoForward: boolean
  boundSessionId: string | null
  ownerType: 'session' | 'manual'
  ownerSessionId: string | null
  isVisible: boolean
  agentControlActive: boolean
  themeColor: string | null
  /**
   * Workspace that owns this browser instance, or `null` for unbound manual
   * windows. Renderers filter the tab strip / status badge by `activeWorkspaceId`
   * so a session in workspace A doesn't see windows opened by workspace B.
   * Missing/null entries always pass the filter — this keeps older renderers
   * and main processes that pre-date the field working unchanged.
   */
  workspaceId?: string | null
  /**
   * Set when this instance is a pop-up a page opened with `window.open`: the
   * id of the instance that opened it. Pop-ups share the opener's storage and
   * session ownership. Missing/null means a top-level browser window.
   */
  parentInstanceId?: string | null
  /**
   * On a top-level window: the id of the live pop-up the session last focused,
   * which is where session-resolved commands go. Read-only. Missing/null means
   * commands target the window itself.
   */
  activePopupId?: string | null
}

/**
 * Verdict of a security-challenge check on a browser page (Cloudflare interstitial,
 * captcha challenge, …). Classified in apps/electron/src/main/security-challenge.ts.
 */
export interface BrowserSecurityChallenge {
  /** A blocking challenge from a known provider: the user has to solve it. */
  detected: boolean
  /** Provider behind the evidence ('cloudflare', 'google', 'hcaptcha', …), or 'none'. */
  provider: string
  /** Evidence seen, including context that never decides a verdict. */
  signals: string[]
  /** Evidence too weak for a hand-off, e.g. a visible Turnstile widget: worth a note only. */
  suspected?: boolean
}

export interface DeepLinkNavigation {
  view?: string
  tabType?: string
  tabParams?: Record<string, string>
  action?: string
  actionParams?: Record<string, string>
}

// ---------------------------------------------------------------------------
// Workbench — dynamic workspace surfaces (ADR-0014, PLAN-024)
// ---------------------------------------------------------------------------

import type {
  ArtifactRef as WorkbenchArtifactRef,
  ArtifactVersion as WorkbenchArtifactVersion,
  ReviewThreadV1,
  WorkbenchInstanceV1,
} from '@craft-agent/core/types'

/** vorno:workbench:review:instances:create */
export interface WorkbenchInstanceCreateRequest {
  title: string
  corpusRoots?: string[]
  artifactUris?: string[]
  boundSessionId?: string
}

/** vorno:workbench:review:instances:update — additive patch; arrays replace wholesale. */
export interface WorkbenchInstanceUpdateRequest {
  workbenchId: string
  patch: Partial<
    Pick<WorkbenchInstanceV1, 'title' | 'corpusRoots' | 'artifactUris' | 'boundSessionId'>
  >
}

/** vorno:workbench:review:artifacts:index */
export interface WorkbenchArtifactIndexRequest {
  workbenchId: string
}
export interface WorkbenchArtifactIndexResult {
  artifacts: WorkbenchArtifactRef[]
  /** Roots that could not be scanned (missing/denied) — surfaced, not swallowed. */
  skippedRoots: string[]
}

/** vorno:workbench:review:artifacts:read — uri must be inside a corpus root,
 * a pinned artifactUri, or the workspace sessions dir (containment enforced
 * server-side; reads outside are rejected). */
export interface WorkbenchArtifactReadRequest {
  workbenchId: string
  uri: string
}
export interface WorkbenchArtifactReadResult {
  ref: WorkbenchArtifactRef
  content: string
  version: WorkbenchArtifactVersion
}

/** vorno:workbench:review:threads:list */
export interface WorkbenchThreadsListRequest {
  workbenchId: string
  /** Filter to one artifact when present. */
  artifactUri?: string
}

/** vorno:workbench:review:threads:mutate */
export interface WorkbenchThreadsMutateRequest {
  workbenchId: string
  command: WorkbenchThreadCommand
}

export type WorkbenchThreadCommand =
  | { type: 'add'; thread: ReviewThreadV1 }
  | { type: 'update'; threadId: string; patch: Partial<ReviewThreadV1> }
  | { type: 'remove'; threadId: string }

export type WorkbenchThreadMutationResult =
  | { ok: true; thread?: ReviewThreadV1 }
  | { ok: false; reason: 'workbench-not-found' | 'thread-not-found' | 'duplicate-id' | 'invalid-payload' | 'write-failed' }

// ---------------------------------------------------------------------------
// Artifact plane — generalized workspace artifact surface (ADR-0016, PLAN-025 C1).
// Wire payloads carry only `vorno-artifact://` URIs; never absolute paths
// (ADR-0016 §2). Distinct from the frozen `vorno:workbench:review:*` family above.
// ---------------------------------------------------------------------------

import type {
  ArtifactEntry,
  ArtifactRelation,
  ArtifactSkippedRoot,
  ArtifactTypeDescriptor,
  ArtifactVersion as ArtifactPlaneVersion,
  StorageCapabilities,
  RootHealth,
  RootBindingConfig,
} from '@craft-agent/core/types'

/** vorno:artifacts:index — zero-config, context-aware index (server applies filters). */
export interface ArtifactsIndexRequest {
  filters?: {
    type?: string
    projectId?: string
    label?: string
    sessionStatus?: string
    originKind?: string
    includeArchived?: boolean
  }
}
export interface ArtifactsIndexResult {
  artifacts: ArtifactEntry[]
  /** Roots the scan could not (fully) serve — rootId + reason, never absolute paths (ADR-0016 §2). */
  skippedRoots: ArtifactSkippedRoot[]
}

/** vorno:artifacts:read — uri gated by containment ∧ (indexed ∨ pinned) (ADR-0016 §4). */
export interface ArtifactsReadRequest {
  uri: string
}
export type ArtifactsReadResult =
  | { ok: true; uri: string; content: string; version: ArtifactPlaneVersion; type: string; title: string }
  // containment-denied and missing are deliberately indistinguishable (ADR-0016 §4)
  | { ok: false; reason: 'not-found' }

/** vorno:artifacts:relations:list — optionally filtered to relations touching `uri`. */
export interface ArtifactsRelationsListRequest {
  uri?: string
}
export interface ArtifactsRelationsListResult {
  relations: ArtifactRelation[]
}

/** vorno:artifacts:relations:mutate — add/remove a relation edge. */
export type ArtifactsRelationCommand =
  | { type: 'add'; from: string; to: string; kind: string; note?: string }
  | { type: 'remove'; relationId: string }
export interface ArtifactsRelationsMutateRequest {
  command: ArtifactsRelationCommand
}
export type ArtifactsRelationsMutateResult =
  | { ok: true; relation?: ArtifactRelation }
  | { ok: false; reason: 'invalid-payload' | 'duplicate' | 'not-found' | 'write-failed' }

/** vorno:artifacts:lifecycle:set — pin/archive a single artifact by URI. */
export interface ArtifactsLifecycleSetRequest {
  uri: string
  patch: { pinned?: boolean; archived?: boolean }
}
export type ArtifactsLifecycleSetResult =
  | { ok: true }
  | { ok: false; reason: 'invalid-payload' | 'write-failed' }

/** vorno:artifacts:roots:list — binding ids + kinds + capability descriptors
 * only; NEVER absolute paths (ADR-0016 §2). `capabilities` is additive
 * (ADR-0018, ADR-0012): a remote client learns what a root's provider can do
 * from the serializable descriptor, since it cannot type-assert a server-side
 * provider. `status` is additive per ADR-0019 §4 (door 3): a bounded per-root
 * health probe (`ok | missing | unreadable | truncated`), no path on the wire;
 * its semantics freeze on ship. */
export interface ArtifactsRootsListResult {
  roots: {
    id: string
    kind: string
    capabilities?: StorageCapabilities
    status?: RootHealth
  }[]
}

/** vorno:artifacts:types:list — the open type registry descriptors. */
export interface ArtifactsTypesListResult {
  types: ArtifactTypeDescriptor[]
}
