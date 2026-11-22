import { saveDesign, stageForPhase, writeFeatureState } from "../../specs.ts";

import type { ToolContext, ToolResult } from "./types.ts";
import { cap, fail } from "./shared.ts";
import { inferFeatureFromContent, okMutation } from "./fs-shared.ts";

export async function toolSaveDesign(
  ctx: ToolContext,
  feature: string,
  content: string,
): Promise<ToolResult> {

  const feat = feature.trim() || ctx.currentFeature?.trim() || inferFeatureFromContent(content);
  if (!feat) return fail("save_design requires a feature name (pass `feature` explicitly)");
  const sid = ctx.sessionId;
  if (!sid) return fail("save_design requires a session");

  if (ctx.signal?.aborted) return fail("操作已停止");
  const rel = await saveDesign(ctx.workspaceRoot, feat, content, sid);
  await writeFeatureState(ctx.workspaceRoot, feat, stageForPhase("design"), sid);
  ctx.currentFeature = feat;
  return okMutation(
    cap(
      `Design saved to ${rel}.\nPause so the user can read the design.`,
      ctx.maxOutputChars,
    ),
    rel,
  );
}
