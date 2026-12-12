/**
 * expand_zip — stage a ZIP through the server's confined helper (PLAN-060).
 * The server owns authorization, staging location and confinement behind
 * ctx.expandZip; this package only formats the result.
 */
import type { SessionToolContext } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { errorResponse, successResponse } from '../response.ts';

export const EXPAND_ZIP_UNAVAILABLE = 'ZIP expansion is not available in this context.';

export interface ExpandZipArgs {
  path: string;
}

export async function handleExpandZip(ctx: SessionToolContext, args: ExpandZipArgs): Promise<ToolResult> {
  if (!ctx.expandZip) return errorResponse(EXPAND_ZIP_UNAVAILABLE);
  try {
    const result = await ctx.expandZip(args.path);
    if (!result.ok) return errorResponse(result.refusal.message);
    return successResponse(JSON.stringify({ stagingPath: result.stagingPath, members: result.members }, null, 2));
  } catch (error) {
    return errorResponse(`ZIP expansion failed: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}
