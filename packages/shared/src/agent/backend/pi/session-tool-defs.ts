/**
 * Pi Session Tool Proxy Definitions
 *
 * Thin wrapper around the canonical tool definitions in @craft-agent/session-tools-core.
 * Adds the `mcp__session__` prefix that the Pi SDK expects.
 */

import {
  getToolDefsAsJsonSchema,
  SESSION_TOOL_NAMES,
  type JsonSchemaToolDef,
} from '@craft-agent/session-tools-core';
import { FEATURE_FLAGS } from '../../../feature-flags.ts';
import { isPagesEnabled } from '../../../pages/capability.ts';
import { isZipStagingEnabled } from '../../../workspaces/zip-staging-capability.ts';
import { DOC_REFS } from '../../../docs/index.ts';
import { isDecisionFeatureActive } from '../../../decisions/resolve.ts';
import { getBrowserToolEnabled } from '../../../config/storage.ts';
import type { SessionToolProfileOptions } from '../../session-scoped-tools.ts';

export type SessionToolProxyDef = JsonSchemaToolDef;

export { SESSION_TOOL_NAMES };

export function getSessionToolProxyDefs(
  profileOptions?: SessionToolProfileOptions,
  workspaceRootPath?: string,
): SessionToolProxyDef[] {
  return getToolDefsAsJsonSchema({
    // Profile inputs first so the fork-controlled fields below cannot be overridden by callers.
    ...profileOptions,
    prefix: 'mcp__session__',
    includeDeveloperFeedback: FEATURE_FLAGS.developerFeedback,
    // fork: Pages is gated by the workspace capability only.
    includePages: isPagesEnabled(workspaceRootPath),
    // fork(SUV-0061): the description resolves the Pages guide on its own rather
    // than deferring to the system prompt's documentation table, so it stays
    // correct if the tool defs are ever read without that prompt.
    docsDir: DOC_REFS.docsDir,
    // Same gates as the Claude path (session-scoped-tools.ts): advertise `decide`
    // only while the decision layer is on, `browser_tool` only while the built-in
    // browser is enabled.
    includeDecide: isDecisionFeatureActive('decideTool'),
    includeExpandZip: isZipStagingEnabled(workspaceRootPath),
    includeBrowser: getBrowserToolEnabled(),
  });
}
