export function stripToolCallBlocks(content: string): string {
  return content.replace(/<tool_call>\s*[\s\S]*?<\/tool_call>/g, "");
}

/** 裸 CHISEL_PLAN 声明是 guarded replay 协议载荷，仅展示层剥离，不影响模型可见转录。 */
const CLOSED_PLAN_BLOCK = /\n*<CHISEL_PLAN>[\s\S]*?<\/CHISEL_PLAN>/gi;
/** 流式中闭标签尚未到达：开标签之后直到末尾均为声明载荷。仅用于流式，避免误删正文里对标签的字面提及。 */
const UNCLOSED_PLAN_BLOCK_TAIL = /\n*<CHISEL_PLAN>[\s\S]*$/gi;

export function stripChiselPlanBlocks(content: string, options: { streaming?: boolean } = {}): string {
  const closed = content.replace(CLOSED_PLAN_BLOCK, "");
  return options.streaming ? closed.replace(UNCLOSED_PLAN_BLOCK_TAIL, "") : closed;
}

/** assistant 正文统一的展示管道：最终气泡、流式正文、执行过程共用。 */
export function assistantDisplayContent(content: string, options: { streaming?: boolean } = {}): string {
  return stripChiselPlanBlocks(stripToolCallBlocks(content), options);
}
