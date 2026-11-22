import { readFeatureState, saveSpec, stageForPhase, writeFeatureState } from "../../specs.ts";

import type { ToolContext, ToolResult } from "./types.ts";
import { cap, fail } from "./shared.ts";
import { inferFeatureFromContent, okMutation } from "./fs-shared.ts";

export async function toolSaveSpec(
  ctx: ToolContext,
  feature: string,
  content: string,
): Promise<ToolResult> {

  // Reuse the session's active feature before inferring a new name from the
  // document heading: a re-save that names the feature differently would
  // otherwise create a second `docs/<feature>-requirement.md` file for the
  // same feature.
  const feat = feature.trim() || ctx.currentFeature?.trim() || inferFeatureFromContent(content);
  if (!feat) return fail("save_spec requires a feature name (pass `feature` explicitly)");
  const sid = ctx.sessionId;
  if (!sid) return fail("save_spec requires a session");
  const state = await readFeatureState(ctx.workspaceRoot, feat, sid);

  if (ctx.signal?.aborted) return fail("操作已停止");
  const target = state?.feature ?? feat;
  const rel = await saveSpec(ctx.workspaceRoot, target, content, sid);
  await writeFeatureState(ctx.workspaceRoot, target, stageForPhase("spec"), sid);
  ctx.currentFeature = target;
  return okMutation(
    cap(
      `Spec saved to ${rel}.\nPause so the user can read the requirements. Do not draft the design this turn.`,
      ctx.maxOutputChars,
    ),
    rel,
  );
}
