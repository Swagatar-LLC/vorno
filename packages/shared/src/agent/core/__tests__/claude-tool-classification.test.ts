import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_TOOL_NAMES } from '@anthropic-ai/claude-agent-sdk';
import { shouldAllowToolInMode } from '../../mode-manager.ts';
import { permissionsConfigCache, type PermissionsContext } from '../../permissions-config.ts';
import { shouldPromptInAskMode, type PermissionManagerLike } from '../pre-tool-use.ts';

/**
 * A1 D9: every built-in Claude Code tool the installed SDK knows has a reviewed classification in
 * Explore (shouldAllowToolInMode) and Ask (shouldPromptInAskMode). A Claude Agent SDK bump that
 * adds a tool fails here, in CI, instead of the tool running unreviewed.
 *
 * Source of tool names: `BUILTIN_TOOL_NAMES`, exported at runtime by @anthropic-ai/claude-agent-sdk
 * (0.3.321). 0.3.280 (the fork base) did not export it; comparing the CLI binary strings and the
 * `ToolInputSchemas` union of both versions shows one new tool between them: OfferChromeSetup.
 *
 * Red check: `D9_INJECT_TOOL=SomeNewTool bun test <this file>` adds a name to the installed list
 * and the completeness test fails on it.
 *
 * Ask mode is prompt-by-list with default allow. Tools marked `deferred` are blocked in Explore but
 * do not prompt in Ask; general fail-closed for those is a follow-up SUV (S3 decision), so this
 * table pins today's behaviour for them and a change shows up as a diff here.
 */
type Row = { explore: 'allow' | 'block'; ask: 'prompt' | 'none'; deferred?: true };

const A: Row = { explore: 'allow', ask: 'none' };           // read-only or session-local
const W: Row = { explore: 'block', ask: 'prompt' };          // writes, executes, sends, spawns
const D: Row = { explore: 'block', ask: 'none', deferred: true };

const CLAUDE_CODE_TOOL_CLASSIFICATION: Record<string, Row> = {
  Agent: A, // without isolation; isolated Agent/Task is checked below
  Artifact: D,
  AskUserQuestion: D,
  Bash: W,
  ClaudeDesign: D,
  CronCreate: D,
  CronDelete: D,
  CronList: A,
  Edit: W,
  EndConversation: D,
  EnterPlanMode: D,
  EnterWorktree: D,
  ExitPlanMode: D,
  ExitWorktree: D,
  Glob: A,
  Grep: A,
  LSP: A,
  ListAgents: A,
  ListMcpResourcesTool: A,
  Monitor: W, // with a command; a WebSocket watch only reads (monitor-permissions.test.ts)
  NotebookEdit: W,
  OfferChromeSetup: W, // new in 0.3.321: connects the user's own Chrome to the agent
  PowerShell: D,
  Projects: D,
  ProposeGoal: D,
  PushNotification: D,
  Read: A,
  ReadMcpResourceDirTool: D,
  ReadMcpResourceTool: A,
  ReadNotifications: D,
  RemoteTrigger: D,
  ReportFindings: A,
  ScheduleWakeup: D,
  SendFeedback: D,
  SendMessage: W, // reaches other Claude sessions on the machine
  SendUserFile: D,
  SendUserMessage: D,
  ShareOnboardingGuide: D,
  ShowOnboardingRolePicker: D,
  Skill: D,
  SubagentHandback: D,
  TaskCreate: A,
  TaskGet: A,
  TaskList: A,
  TaskStop: A,
  TaskUpdate: A,
  TodoWrite: A,
  ToolSearch: A,
  WaitForMcpServers: D,
  WebFetch: A,
  WebSearch: A,
  Workflow: W, // its agents can run in git worktrees
  Write: W,
  propose_skills: D,
};

const injected = process.env.D9_INJECT_TOOL;
const installedToolNames: string[] = [...BUILTIN_TOOL_NAMES, ...(injected ? [injected] : [])];

let configDir: string;
let workspaceRootPath: string;
const originalConfigDir = process.env.CRAFT_CONFIG_DIR;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'd9-config-'));
  workspaceRootPath = mkdtempSync(join(tmpdir(), 'd9-workspace-'));
  mkdirSync(join(configDir, 'permissions'), { recursive: true });
  writeFileSync(join(configDir, 'permissions', 'default.json'), JSON.stringify({
    version: '2026-11-02',
    allowedBashPatterns: [],
    allowedMcpPatterns: [],
    allowedApiEndpoints: [],
    allowedWritePaths: [],
  }));
  process.env.CRAFT_CONFIG_DIR = configDir;
  permissionsConfigCache.clear();
});

afterEach(() => {
  if (originalConfigDir === undefined) delete process.env.CRAFT_CONFIG_DIR;
  else process.env.CRAFT_CONFIG_DIR = originalConfigDir;
  permissionsConfigCache.clear();
  rmSync(configDir, { recursive: true, force: true });
  rmSync(workspaceRootPath, { recursive: true, force: true });
});

const context = (): PermissionsContext => ({ workspaceRootPath, activeSourceSlugs: [] });
const permissionManager: PermissionManagerLike = {
  isCommandWhitelisted: () => false,
  getBaseCommand: (command: string) => command.split(' ')[0] ?? command,
  isDomainWhitelisted: () => false,
} as never;

/** One input that exercises the mutating path of every input-dependent tool. */
const sampleInput = (): Record<string, unknown> => ({
  file_path: join(workspaceRootPath, 'x.txt'),
  notebook_path: join(workspaceRootPath, 'n.ipynb'),
  command: 'rm -rf ./build',
  description: 'probe',
  timeout_ms: 1000,
  to: 'other-session',
  message: 'hi',
  reason: 'log in to the dashboard',
});

function observed(name: string): Row {
  const input = sampleInput();
  const explore = shouldAllowToolInMode(name, input, 'safe', { permissionsContext: context() });
  const ask = shouldPromptInAskMode(name, input, permissionManager, context());
  return { explore: explore.allowed ? 'allow' : 'block', ask: ask ? 'prompt' : 'none' };
}

describe('Claude Code built-in tool classification (A1 D9)', () => {
  it('the installed SDK exports a non-empty tool list', () => {
    expect(installedToolNames.length).toBeGreaterThan(40);
  });

  it('every tool the installed SDK knows is classified', () => {
    const unclassified = installedToolNames.filter(n => !(n in CLAUDE_CODE_TOOL_CLASSIFICATION));
    expect(unclassified).toEqual([]);
  });

  it('every classified tool still exists in the installed SDK (no stale rows)', () => {
    const installed = new Set<string>(BUILTIN_TOOL_NAMES);
    expect(Object.keys(CLAUDE_CODE_TOOL_CLASSIFICATION).filter(n => !installed.has(n))).toEqual([]);
  });

  it('Explore and Ask behave as classified for every tool', () => {
    const mismatches = installedToolNames
      .filter(n => n in CLAUDE_CODE_TOOL_CLASSIFICATION)
      .map(n => {
        const { explore, ask } = CLAUDE_CODE_TOOL_CLASSIFICATION[n]!;
        return { name: n, expected: { explore, ask }, actual: observed(n) };
      })
      .filter(r => r.expected.explore !== r.actual.explore || r.expected.ask !== r.actual.ask);
    expect(mismatches).toEqual([]);
  });

  it('no tool that Explore blocks is silently allowed in Ask unless explicitly deferred', () => {
    for (const [name, row] of Object.entries(CLAUDE_CODE_TOOL_CLASSIFICATION)) {
      if (row.explore === 'block' && row.ask === 'none') expect({ name, deferred: row.deferred }).toEqual({ name, deferred: true });
    }
  });

  it('Ask prompts for Agent/Task with isolation and not without it', () => {
    for (const tool of ['Agent', 'Task']) {
      const plain = shouldPromptInAskMode(tool, { prompt: 'look around', description: 'd' }, permissionManager, context());
      expect(plain).toBeNull();
      const isolated = shouldPromptInAskMode(tool, { prompt: 'p', description: 'd', isolation: 'worktree' }, permissionManager, context());
      expect(isolated).not.toBeNull();
      expect(isolated!.description).toContain('isolation');
      expect(shouldAllowToolInMode(tool, { prompt: 'p', isolation: 'worktree' }, 'safe', { permissionsContext: context() }).allowed).toBe(false);
    }
  });

  it('an approved SendMessage/Workflow/OfferChromeSetup is remembered by tool name; isolated Agent is not', () => {
    const approved = new Set(['SendMessage', 'Workflow', 'OfferChromeSetup']);
    const pm: PermissionManagerLike = { ...permissionManager, isCommandWhitelisted: (k: string) => approved.has(k) } as never;
    for (const tool of approved) {
      const first = shouldPromptInAskMode(tool, sampleInput(), permissionManager, context());
      expect(first?.remember).toEqual({ kind: 'command', key: tool });
      expect(shouldPromptInAskMode(tool, sampleInput(), pm, context())).toBeNull();
    }
    const isolated = shouldPromptInAskMode('Agent', { prompt: 'p', isolation: 'worktree' }, permissionManager, context());
    expect(isolated?.remember).toBeUndefined();
  });
});
