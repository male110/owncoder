export function stripToolCallBlocks(content: string): string {
  return content.replace(/<tool_call>\s*[\s\S]*?<\/tool_call>/g, "");
}

/** 裸 CHISEL_PLAN 声明是 guarded replay 协议载荷，仅展示层剥离，不影响模型可见转录。 */
export function stripChiselPlanBlocks(content: string): string {
  return content.replace(/\n*<CHISEL_PLAN>[\s\S]*?<\/CHISEL_PLAN>/gi, "");
}
