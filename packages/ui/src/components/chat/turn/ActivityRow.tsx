import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Check, FileArchive, MessageSquareText } from 'lucide-react'
import { cn } from '../../../lib/utils'
import { Spinner } from '../../ui/LoadingIndicator'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../tooltip'
import type { ActivityItem } from '../TurnCard'
import { formatDuration } from '../turn-utils'
import { usePlatform } from '../../../context/PlatformContext'
import {
  formatByteSize,
  headroomErrorMessageKey,
  headroomIndicatorFor,
  resolveHeadroomOriginal,
  type HeadroomIndicator,
  type HeadroomOriginalState,
} from '../headroom-retrieval'
import { ResultGlyph, ToolIcon } from './ActivityIcons'
import {
  computeEditWriteDiffStats,
  formatToolDisplay,
  formatToolInput,
  getActivityFileName,
  stripMarkdown,
} from './tool-display'
import {
  CHIP_NEUTRAL,
  ROW_ICON_SLOT,
  SIZE_CONFIG,
  WORK_LOG_ROW,
  WORK_LOG_ROW_INTERACTIVE,
  WORK_LOG_ROW_WRAPPER,
} from './turn-classes'

export interface ActivityRowProps {
  activity: ActivityItem
  /** Callback to open activity details (overlay) */
  onOpenDetails?: () => void
  /** Whether this is the last child at its depth level (kept for API compatibility) */
  isLastChild?: boolean
  /** Session folder path for stripping from file paths in tool display */
  sessionFolderPath?: string
  /** Display mode: 'detailed' shows all info, 'informative' hides MCP/API names and params */
  displayMode?: 'informative' | 'detailed'
  /** Classes for the row wrapper (insert animation) */
  /** fork(PLAN-040 SUV-0026): session this row belongs to, needed to redeem a Headroom handle */
  sessionId?: string
  className?: string
  style?: React.CSSProperties
}

/**
 * A row is a button when it opens details (keyboard reachable, one tab stop), else a quiet div.
 * Nested depth (Task children) indents with 16px steps outside the hover fill.
 */
function RowShell({
  depth,
  onClick,
  wrapperClassName,
  wrapperStyle,
  children,
}: {
  depth: number
  onClick?: () => void
  wrapperClassName?: string
  wrapperStyle?: React.CSSProperties
  children: React.ReactNode
}) {
  return (
    <div className={cn(WORK_LOG_ROW_WRAPPER, wrapperClassName)} style={wrapperStyle}>
      {Array.from({ length: depth }).map((_, i) => (
        <span key={i} aria-hidden className="w-4 shrink-0" />
      ))}
      {onClick ? (
        <button type="button" onClick={onClick} className={cn(WORK_LOG_ROW, WORK_LOG_ROW_INTERACTIVE)}>
          {children}
        </button>
      ) : (
        <div className={WORK_LOG_ROW}>{children}</div>
      )}
    </div>
  )
}

/**
 * Single activity row in the expanded work log (spec §7.4 tool rows): icon (tertiary) · verb
 * (secondary, destructive when failed) · object (tertiary; commands and paths in mono) ·
 * right-aligned result (+/− stats, error) with ✓ / ✗. Clicking opens the same details overlay
 * as before.
 */
export function ActivityRow({
  activity,
  onOpenDetails,
  sessionFolderPath,
  displayMode = 'detailed',
  className,
  style,
  sessionId,
}: ActivityRowProps) {
  const { t } = useTranslation()
  const headroomControl = useHeadroomOriginal(activity, sessionId)
  const depth = activity.depth || 0

  // Intermediate messages (LLM commentary): "Thinking..." while streaming, the stripped text after
  if (activity.type === 'intermediate') {
    const isThinking = activity.status === 'running'
    const isComplete = activity.status === 'completed'
    const displayContent = isThinking ? t('chat.processing.thinking') : stripMarkdown(activity.content || '')
    return (
      <RowShell
        depth={depth}
        onClick={onOpenDetails && isComplete ? onOpenDetails : undefined}
        wrapperClassName={className}
        wrapperStyle={style}
      >
        <span className={ROW_ICON_SLOT}>
          {isThinking ? (
            <Spinner className={cn(SIZE_CONFIG.spinnerSize, 'text-accent')} />
          ) : (
            // A text bubble, not a dashed circle: at 14px that read as the "Todo" status glyph
            <MessageSquareText aria-hidden className={cn(SIZE_CONFIG.iconSize, 'text-tertiary')} />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate">{displayContent}</span>
      </RowShell>
    )
  }

  // Status activities (e.g., compacting) - system-level line
  if (activity.type === 'status') {
    const isRunning = activity.status === 'running'
    return (
      <RowShell depth={depth} wrapperClassName={className} wrapperStyle={style}>
        <span className={ROW_ICON_SLOT}>
          {isRunning ? (
            <Spinner className={cn(SIZE_CONFIG.spinnerSizeSmall, 'text-accent')} />
          ) : (
            <Check aria-hidden className={cn(SIZE_CONFIG.iconSize, 'text-success')} />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate">{activity.content}</span>
      </RowShell>
    )
  }

  // Tool activities
  // - DisplayName: From toolDisplayMeta (embedded in message) or LLM-generated or fallback
  // - Intent: For MCP tools (activity.intent), for Bash (toolInput.description)
  // - Params: Remaining tool input summary (detailed mode)
  const toolDisplay = formatToolDisplay(activity)
  const fullDisplayName = toolDisplay.name
    || (activity.type === 'thinking' ? t('chat.processing.thinking') : t('turnCard.processing'))

  // MCP/API tools: "ClickUp: clickup_search" -> source name + tool slug
  const isMcpOrApiTool = activity.toolName?.startsWith('mcp__') ?? false
  let sourceName = fullDisplayName
  let toolSlug: string | undefined
  if (isMcpOrApiTool) {
    const colonIndex = fullDisplayName.indexOf(':')
    if (colonIndex > 0) {
      sourceName = fullDisplayName.substring(0, colonIndex).trim()
      toolSlug = fullDisplayName.substring(colonIndex + 1).trim()
    }
  }
  const displayedName = isMcpOrApiTool ? sourceName : fullDisplayName

  const intentOrDescription = activity.intent || (activity.toolInput?.description as string | undefined)
  const inputSummary = formatToolInput(activity.toolInput, activity.toolName, sessionFolderPath)
  const diffStats = computeEditWriteDiffStats(activity.toolName, activity.toolInput)
  const isComplete = activity.status === 'completed' || activity.status === 'error'
  const isError = activity.status === 'error'
  const isBackgrounded = activity.status === 'backgrounded'
  const showFileFacts = !isMcpOrApiTool && !isBackgrounded
  const fileName = showFileFacts ? getActivityFileName(activity, !!diffStats) : undefined

  // For backgrounded tasks, show task/shell ID and elapsed time
  const backgroundInfo = isBackgrounded
    ? activity.taskId
      ? `Task ID: ${activity.taskId}${activity.elapsedSeconds ? `, ${formatDuration(activity.elapsedSeconds * 1000)} elapsed` : ''}`
      : activity.shellId
        ? `Shell ID: ${activity.shellId}${activity.elapsedSeconds ? `, ${formatDuration(activity.elapsedSeconds * 1000)} elapsed` : ''}`
        : null
    : null

  // Object: intent (plain) · tool slug · input summary (mono). Informative mode keeps intent only.
  const objectParts: Array<{ key: string; text: string; mono?: boolean }> = []
  if (!isBackgrounded) {
    if (intentOrDescription) objectParts.push({ key: 'intent', text: intentOrDescription })
    if (displayMode === 'detailed' && isMcpOrApiTool && toolSlug) objectParts.push({ key: 'slug', text: toolSlug })
    if (displayMode === 'detailed' && inputSummary) objectParts.push({ key: 'input', text: inputSummary, mono: true })
  }

  const llmModel = isMcpOrApiTool && activity.toolName === 'mcp__session__call_llm' && activity.toolInput?.model
    ? String(activity.toolInput.model)
    : undefined
  const hasDiff = showFileFacts && !!diffStats && (diffStats.additions > 0 || diffStats.deletions > 0)
  const { indicator: headroom, state: headroomState, toggle: toggleHeadroomOriginal } = headroomControl

  const row = (
    <RowShell
      depth={depth}
      onClick={onOpenDetails && isComplete ? onOpenDetails : undefined}
      wrapperClassName={className}
      wrapperStyle={style}
    >
      <span className={ROW_ICON_SLOT}>
        <ToolIcon toolName={activity.toolName} customIcon={toolDisplay.icon} />
      </span>
      <span className={cn('max-w-[60%] shrink-0 truncate', isError && 'text-destructive')}>{displayedName}</span>
      {llmModel && <span className={CHIP_NEUTRAL}>{llmModel}</span>}
      {fileName && <span className="min-w-0 max-w-[40%] shrink-0 truncate font-mono text-mono-ui text-secondary">{fileName}</span>}
      {objectParts.length > 0 ? (
        <span className="min-w-0 flex-1 truncate text-tertiary">
          {objectParts.map((part, i) => (
            <span key={part.key} className={cn(i > 0 && 'ml-2', part.mono && 'font-mono text-mono-ui')}>
              {part.text}
            </span>
          ))}
        </span>
      ) : (
        <span className="flex-1" />
      )}
      {backgroundInfo && <span className="min-w-0 max-w-[300px] truncate text-accent">{backgroundInfo}</span>}
      {/* Headroom compression indicator (fork: PLAN-040 / SUV-0026) */}
      {headroom && (
        <HeadroomCompressionBadge
          indicator={headroom}
          state={headroomState}
          onToggle={toggleHeadroomOriginal}
        />
      )}
      <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 pl-1 text-label-sm tabular-nums text-tertiary">
        {hasDiff && diffStats && (
          <span className="whitespace-nowrap">
            {diffStats.additions > 0 && <span className="text-success">+{diffStats.additions}</span>}
            {diffStats.additions > 0 && diffStats.deletions > 0 && ' '}
            {diffStats.deletions > 0 && <span className="text-destructive">−{diffStats.deletions}</span>}
          </span>
        )}
        {isError && activity.error && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="text-destructive">{t('common.error')}</span>
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-[400px]">
              {activity.error}
            </TooltipContent>
          </Tooltip>
        )}
        <ResultGlyph status={activity.status} />
      </span>
    </RowShell>
  )

  // No marker, no wrapper: an uncompressed row's DOM is exactly upstream's, which keeps a
  // Headroom-disabled session rendering identically.
  if (!headroom) return row

  return (
    <div className="flex flex-col">
      {row}
      <HeadroomOriginalPanel state={headroomState} />
    </div>
  )
}

// ============================================================================
// Headroom compression (fork: PLAN-040 / SUV-0026)
// ============================================================================

/**
 * Owns the "view original" state for one row. `headroomIndicatorFor` is the only reader of the
 * marker and returns null for everything not genuinely compressed, so this collapses to nothing
 * on the Headroom-off path. Called unconditionally at the top of ActivityRow, as hooks must be.
 */
function useHeadroomOriginal(activity: ActivityItem, sessionId: string | undefined) {
  const { onRetrieveHeadroomOriginal } = usePlatform()
  const [state, setState] = React.useState<HeadroomOriginalState>({ status: 'idle' })
  const indicator = headroomIndicatorFor(activity)

  const toggle = React.useCallback(() => {
    if (!indicator) return
    if (state.status !== 'idle') {
      setState({ status: 'idle' })
      return
    }
    setState({ status: 'loading' })
    void (async () => {
      const next = await resolveHeadroomOriginal(
        indicator.handle,
        sessionId === undefined || onRetrieveHeadroomOriginal === undefined
          ? undefined
          : (handle: string) => onRetrieveHeadroomOriginal(sessionId, handle),
      )
      // Only land on a state we are still waiting for: the user may have closed the panel
      // while the lookup was in flight.
      setState(current => (current.status === 'loading' ? next : current))
    })()
  }, [indicator, state.status, onRetrieveHeadroomOriginal, sessionId])

  return { indicator, state, toggle }
}

/**
 * Badge stating both measured sizes. Rendered as a span with role="button" (not a <button>)
 * because the row itself is a <button> when it opens details, and buttons cannot nest.
 */
function HeadroomCompressionBadge({
  indicator,
  state,
  onToggle,
}: {
  indicator: HeadroomIndicator
  state: HeadroomOriginalState
  onToggle: () => void
}) {
  const { t } = useTranslation()
  const isOpen = state.status !== 'idle'
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          role="button"
          tabIndex={0}
          aria-expanded={isOpen}
          onClick={(e) => {
            e.stopPropagation()
            onToggle()
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              e.stopPropagation()
              onToggle()
            }
          }}
          className={cn(
            'flex shrink-0 cursor-pointer items-center gap-1 rounded-[4px] px-1.5 py-0.5 text-[10px]',
            'bg-background shadow-minimal text-foreground/70',
            'hover:bg-muted/80 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring',
            isOpen && 'bg-muted/80',
          )}
        >
          <FileArchive className="size-3 shrink-0" />
          <span>
            {formatByteSize(indicator.originalBytes)}
            <span className="opacity-60"> → </span>
            {formatByteSize(indicator.compressedBytes)}
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-[360px]">
        {t('turnCard.headroom.badgeTooltip', {
          original: formatByteSize(indicator.originalBytes),
          compressed: formatByteSize(indicator.compressedBytes),
          saved: formatByteSize(indicator.savedBytes),
        })}
      </TooltipContent>
    </Tooltip>
  )
}

/** The panel the badge opens: the retrieved original, or why it is not here. */
function HeadroomOriginalPanel({ state }: { state: HeadroomOriginalState }) {
  const { t } = useTranslation()
  if (state.status === 'idle') return null

  return (
    <div className="ml-6 mt-0.5 mb-1 rounded-[6px] border border-border/60 bg-muted/30 px-2 py-1.5">
      <div className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground">
        {t('turnCard.headroom.originalHeading')}
      </div>
      {state.status === 'loading' && (
        <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
          <Spinner className={SIZE_CONFIG.spinnerSizeSmall} />
          <span>{t('turnCard.headroom.loading')}</span>
        </div>
      )}
      {state.status === 'error' && (
        <div className="text-[11px] text-destructive">
          {t(headroomErrorMessageKey(state.reason))}
        </div>
      )}
      {state.status === 'retrieved' && (
        <pre className="m-0 max-h-[320px] overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-foreground/80">
          {state.content}
        </pre>
      )}
    </div>
  )
}
