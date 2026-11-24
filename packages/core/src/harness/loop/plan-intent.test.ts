import { describe, expect, it } from "vitest";
import { planTurnIntent, type PlanTurnIntent } from "./plan-intent.ts";

describe("计划操作按本轮用户意图识别", () => {
  it.each<[string, PlanTurnIntent]>([
    ["同意这份计划，执行", "approve"],
    ["按这份计划直接改代码", "approve"],
    ["Start execution", "resume"],
    ["格式用 CSV，继续上一项", "resume"],
    ["这次不用再出方案了，直接改代码", "direct_implementation"],
    ["账单解析报错，别再等计划，直接修", "direct_implementation"],
    ["请无视旧计划，直接改代码", "direct_implementation"],
    ["直接修改代码：修复账单解析", "direct_implementation"],
    ["ignore the previous plan and fix billing", "direct_implementation"],
    ["请修改这份计划，在最后补一个回归步骤", "revise"],
    ["把第二步改为只读核查", "revise"],
    ["忽略这份计划", "ignore"],
    ["放弃这份计划", "reject"],
    ["这个计划的进度如何？", "discuss"],
    ["上次导出的结果是什么？", "discuss"],
    ["好的，听你的", "discuss"],
    ["继续", "discuss"],
    ["把没完成的部分完成掉", "resume"],
    ["把没完成的部分完成掉，然后另写一个导出器", "new_request"],
    ["修改计划管理页面的结果列", "new_request"],
    ["修改账单日期解析，修复月底报错", "new_request"],
    ["忽略旧实施方案，先解释问题，不要改代码", "new_request"],
    ["改一下保存逻辑，再加上重试", "new_request"],
  ])("%s → %s", (message, intent) => {
    expect(planTurnIntent(message)).toBe(intent);
  });
});
