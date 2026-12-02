import { describe, expect, it } from "vitest";
import {
  assertPublicBytesWithinBudget,
  chiselCallId,
  chiselPlanPromptSection,
  evaluatePlanGuard,
  hasPlanDeclaration,
  parseChiselPlan,
  PlanContractError,
  PLAN_MAX_CANDIDATES,
  PLAN_MAX_PUBLIC_BYTES,
  planRecordsAtPosition,
  type PlanCandidate,
} from "./decision-replay-plan.ts";
import type { ToolResult } from "./tools/types.ts";

const KNOWN = new Set(["read_file", "glob", "grep", "bash"]);
const ROOT = { id: "call_root", name: "read_file", arguments: { file_path: "src/root.ts" } };

function node(overrides: Partial<PlanCandidate> = {}): PlanCandidate {
  return {
    candidate_id: "A",
    predecessor_id: "root",
    tool: "read_file",
    arguments: { file_path: "src/next.ts" },
    guard: { stdout_contains: "marker" },
    required_receipt_fields: ["stdout"],
    expected_local_cost: { selector_upper_tokens: 512 },
    dependency_ids: [],
    ...overrides,
  };
}

function planText(candidates: unknown[]): string {
  return `思考中……\n<CHISEL_PLAN>${JSON.stringify({ candidates })}</CHISEL_PLAN>\n随后发起 root 调用。`;
}

function commandReceipt(stdout: string, stderr = "", exitCode = 0): ToolResult {
  const output = [`exit ${exitCode}`, stdout && `stdout:\n${stdout}`, stderr && `stderr:\n${stderr}`].filter(Boolean).join("\n");
  return { ok: true, output, metadata: { kind: "command_exit", exitCode, foreground: true } };
}

describe("parseChiselPlan：合法声明", () => {
  it("解析两节点链并生成稳定 sha256 与 chisel_ 调用 id", () => {
    const text = planText([node(), node({ candidate_id: "B", predecessor_id: "A", arguments: { file_path: "src/third.ts" } })]);
    const plan = parseChiselPlan(text, [ROOT], KNOWN)!;
    expect(plan).not.toBeNull();
    expect(plan.candidates).toHaveLength(2);
    expect(plan.root).toEqual(ROOT);
    expect(plan.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(chiselCallId(plan, "A")).toBe(`chisel_${plan.sha256.slice(0, 24)}_A`);
    const again = parseChiselPlan(text, [ROOT], KNOWN)!;
    expect(again.sha256).toBe(plan.sha256);
  });

  it("无声明、围栏内引用、非法 JSON 片段均返回 null（宽松忽略而非报错）", () => {
    expect(parseChiselPlan("普通回答", [ROOT], KNOWN)).toBeNull();
    expect(parseChiselPlan("```\n" + planText([node()]) + "\n```", [ROOT], KNOWN)).toBeNull();
    expect(parseChiselPlan("<CHISEL_PLAN>{broken</CHISEL_PLAN>", [ROOT], KNOWN)).toBeNull();
    expect(parseChiselPlan('<CHISEL_PLAN>{"other":[]}</CHISEL_PLAN>', [ROOT], KNOWN)).toBeNull();
  });

  it("同一字节在思考与正文重复出现视为一份声明", () => {
    const body = JSON.stringify({ candidates: [node()] });
    const text = `<CHISEL_PLAN>${body}</CHISEL_PLAN>\n<CHISEL_PLAN>${body}</CHISEL_PLAN>`;
    expect(parseChiselPlan(text, [ROOT], KNOWN)!.candidates).toHaveLength(1);
  });

  it("多调用批次按 firstCallId 锚定声明前紧邻的首个调用为 root", () => {
    const second = { ...ROOT, id: "call_second", arguments: { file_path: "src/other.ts" } };
    const plan = parseChiselPlan(planText([node()]), [ROOT, second], KNOWN, undefined, "", undefined, ROOT.id)!;
    expect(plan.root).toEqual(ROOT);
    expect(plan.candidates).toHaveLength(1);
  });

  it("firstCallId 锚定不到任何调用时仍 fail-closed，绝不猜测", () => {
    const second = { ...ROOT, id: "call_second" };
    expect(() => parseChiselPlan(planText([node()]), [ROOT, second], KNOWN, undefined, "", undefined, "call_missing"))
      .toThrow(PlanContractError);
  });

  it("接受 return_code 别名与全部五类守卫字段", () => {
    const text = planText([node({
      tool: "bash",
      arguments: { command: "npm test" },
      guard: { return_code: 0, stderr_empty: true },
      required_receipt_fields: ["exit_code", "stderr"],
    })]);
    expect(parseChiselPlan(text, [ROOT], KNOWN)!.candidates[0]!.guard).toEqual({ return_code: 0, stderr_empty: true });
  });
});

describe("parseChiselPlan：契约违规 fail-closed", () => {
  const invalid: Array<[string, string, typeof ROOT[]]> = [
    ["两份不同声明", planText([node()]) + planText([node({ candidate_id: "B" })]), [ROOT]],
    ["缺少 root 调用", planText([node()]), []],
    ["多个 root 调用且无锚定提示", planText([node()]), [ROOT, { ...ROOT, id: "second" }]],
    ["root 工具不在目录", planText([node()]), [{ ...ROOT, name: "unknown_tool" }]],
    ["顶层多余键", `<CHISEL_PLAN>${JSON.stringify({ candidates: [node()], extra: 1 })}</CHISEL_PLAN>`, [ROOT]],
    ["空候选数组", planText([]), [ROOT]],
    ["候选超过 16", planText(Array.from({ length: 17 }, (_, i) => node({ candidate_id: "ABCDEFGHIJKLMNOPQ"[i]! }))), [ROOT]],
    ["非法标签", planText([node({ candidate_id: "a" })]), [ROOT]],
    ["重复标签", planText([node(), node()]), [ROOT]],
    ["前驱未声明（前向引用）", planText([node({ predecessor_id: "B" }), node({ candidate_id: "B" })]), [ROOT]],
    ["候选工具不在目录", planText([node({ tool: "write_file" })]), [ROOT]],
    ["参数非对象", planText([{ ...node(), arguments: "npm test" }]), [ROOT]],
    ["空守卫", planText([{ ...node(), guard: {} }]), [ROOT]],
    ["未知守卫字段", planText([{ ...node(), guard: { task_solved: true }, required_receipt_fields: ["ok"] }]), [ROOT]],
    ["required_receipt_fields 未覆盖守卫", planText([node({ required_receipt_fields: [] })]), [ROOT]],
    ["required_receipt_fields 非法字段", planText([node({ required_receipt_fields: ["return_code"] })]), [ROOT]],
    ["成本为负", planText([node({ expected_local_cost: { selector_upper_tokens: -1 } })]), [ROOT]],
    ["成本非整数", planText([node({ expected_local_cost: { selector_upper_tokens: 1.5 } })]), [ROOT]],
    ["依赖前向引用", planText([node({ dependency_ids: ["B"] }), node({ candidate_id: "B", predecessor_id: "A" })]), [ROOT]],
    ["重复 root 调用", planText([node({ arguments: { ...ROOT.arguments } })]), [ROOT]],
    ["节点多余键", planText([{ ...node(), note: "extra" }]), [ROOT]],
  ];
  it.each(invalid)("%s → PlanContractError", (_name, text, roots) => {
    expect(() => parseChiselPlan(text, roots, KNOWN)).toThrow(PlanContractError);
  });

  it("候选公共字节超过 65536 上限", () => {
    const big = node({ arguments: { file_path: "x".repeat(PLAN_MAX_PUBLIC_BYTES) } });
    expect(() => parseChiselPlan(planText([big]), [ROOT], KNOWN)).toThrow(PlanContractError);
  });

  it("恰好 16 个候选合法", () => {
    const candidates = Array.from({ length: PLAN_MAX_CANDIDATES }, (_, i) =>
      node({ candidate_id: "ABCDEFGHIJKLMNOP"[i]!, predecessor_id: i === 0 ? "root" : "ABCDEFGHIJKLMNOP"[i - 1]! }));
    expect(parseChiselPlan(planText(candidates), [ROOT], KNOWN)!.candidates).toHaveLength(16);
  });
});

describe("evaluatePlanGuard：合取守卫 fail-closed", () => {
  it("全部字段成立才通过", () => {
    const receipt = commandReceipt("CLEAN marker\n", "", 0);
    expect(evaluatePlanGuard({ return_code: 0, stdout_contains: "marker", stderr_empty: true }, receipt)).toBe(true);
    expect(evaluatePlanGuard({ return_code: 0, stdout_contains: "absent" }, receipt)).toBe(false);
    expect(evaluatePlanGuard({ exit_code: 1 }, receipt)).toBe(false);
  });

  it("非命令回执缺 exit_code/stderr → fail-closed", () => {
    const receipt: ToolResult = { ok: true, output: "file content marker" };
    expect(evaluatePlanGuard({ stdout_contains: "marker" }, receipt)).toBe(true);
    expect(evaluatePlanGuard({ return_code: 0 }, receipt)).toBe(false);
    expect(evaluatePlanGuard({ stderr_empty: true }, receipt)).toBe(false);
  });

  it("json_equals 走 JSON-path 且拒绝原型污染键", () => {
    const receipt = commandReceipt('{"status":"ok","count":2}');
    expect(evaluatePlanGuard({ json_equals: { path: ["status"], value: "ok" } }, receipt)).toBe(true);
    expect(evaluatePlanGuard({ json_equals: { path: ["count"], value: 3 } }, receipt)).toBe(false);
    expect(evaluatePlanGuard({ json_equals: { path: ["__proto__"], value: {} } }, receipt)).toBe(false);
    expect(evaluatePlanGuard({ json_equals: { path: ["missing"], value: 1 } }, receipt)).toBe(false);
  });

  it("失败回执一律不通过", () => {
    expect(evaluatePlanGuard({ stdout_contains: "x" }, { ok: false, output: "x" })).toBe(false);
  });
});

describe("planRecordsAtPosition：DAG 位置推进", () => {
  const text = planText([
    node(),
    node({ candidate_id: "B", predecessor_id: "A", arguments: { file_path: "src/third.ts" }, dependency_ids: ["A"] }),
    node({ candidate_id: "C", predecessor_id: "root", arguments: { file_path: "src/other.ts" }, guard: { stdout_contains: "absent" } }),
  ]);
  const plan = parseChiselPlan(text, [ROOT], KNOWN)!;
  const predecessor = { tool: "read_file", arguments: ROOT.arguments, result: { ok: true, output: "has marker inside" } as ToolResult };

  it("root 位置只产出守卫通过的直接后继，不要求参数重复", () => {
    const records = planRecordsAtPosition(plan, "root", predecessor, new Set());
    expect(records).toHaveLength(1);
    expect(records[0]!.id).toBe(chiselCallId(plan, "A"));
    expect(records[0]!.nextArguments).toEqual({ file_path: "src/next.ts" });
    expect(records[0]!.expectedReplayCostTokens).toBe(512);
  });

  it("推进到 A 后产出 B；对当前前驱的依赖视为已完成（上游 done={root,position}）", () => {
    const records = planRecordsAtPosition(plan, "A", { ...predecessor, arguments: { file_path: "src/next.ts" } }, new Set());
    expect(records).toHaveLength(1);
    expect(records[0]!.id).toBe(chiselCallId(plan, "B"));
    expect(records[0]!.dependencyIds).toEqual([]);
  });

  it("未完成的旁支依赖映射为 chisel_ 记录 id", () => {
    const diamond = parseChiselPlan(planText([
      node(),
      node({ candidate_id: "B", predecessor_id: "root", arguments: { file_path: "src/sibling.ts" } }),
      node({ candidate_id: "C", predecessor_id: "A", arguments: { file_path: "src/join.ts" }, dependency_ids: ["B"] }),
    ]), [ROOT], KNOWN)!;
    const records = planRecordsAtPosition(diamond, "A", predecessor, new Set());
    expect(records[0]!.dependencyIds).toEqual([chiselCallId(diamond, "B")]);
    const done = planRecordsAtPosition(diamond, "A", predecessor, new Set(["B"]));
    expect(done[0]!.dependencyIds).toEqual([]);
  });

  it("无后继位置返回空数组", () => {
    expect(planRecordsAtPosition(plan, "B", predecessor, new Set())).toEqual([]);
  });
});

describe("chiselPlanPromptSection", () => {
  it("包含协议标签、字段契约与可重放工具清单", () => {
    const section = chiselPlanPromptSection(["read_file", "glob", "grep", "bash"]);
    expect(section).toContain("<CHISEL_PLAN>");
    expect(section).toContain("candidate_id");
    expect(section).toContain("required_receipt_fields");
    expect(section).toContain("read_file, glob, grep, bash");
    expect(section).toContain("8 consecutive");
  });

  it("明示围栏内声明被忽略、bank 单键与候选八字段缺一不可（上游 index.js:L207 措辞）", () => {
    const section = chiselPlanPromptSection(["read_file"]);
    expect(section).toContain("code fence is documentation, not a declaration, and is ignored");
    expect(section).toContain("exactly one key, candidates");
    expect(section).toContain("exactly these eight fields");
    expect(section).toContain("bare assistant text in the same turn as that root call");
    expect(section).toContain("write a fresh graph from the current state");
  });
});

describe("hasPlanDeclaration：journal 通道选择口径与解析入口一致", () => {
  it("裸声明为 true；围栏内引用、闲聊均为 false", () => {
    expect(hasPlanDeclaration(planText([node()]))).toBe(true);
    expect(hasPlanDeclaration("```\n" + planText([node()]) + "\n```")).toBe(false);
    expect(hasPlanDeclaration("普通回答不含声明")).toBe(false);
    // content 仅围栏引用而真实声明在 reasoning：content 通道应判 false，
    // 使 journal 落 reasoning 文本（与 parseChiselPlan 的采用通道一致）
    expect(hasPlanDeclaration("见下方示例：\n```json\n<CHISEL_PLAN>{\"candidates\":[]}</CHISEL_PLAN>\n```")).toBe(false);
  });
});

describe("CHISEL_PLAN 双通道解析与 objective 联合字节门（controller.mjs:L323-326 / L513-519）", () => {
  it("content 无声明时采用 reasoning 通道的声明；reasoning 内围栏引用不算声明", () => {
    const reasoning = planText([node()]);
    expect(parseChiselPlan("普通回答", [ROOT], KNOWN, undefined, reasoning)!.candidates).toHaveLength(1);
    expect(parseChiselPlan("普通回答", [ROOT], KNOWN, undefined, "```\n" + planText([node()]) + "\n```")).toBeNull();
  });

  it("content 与 reasoning 各有声明时 content 优先", () => {
    const content = planText([node({ arguments: { file_path: "src/from-content.ts" } })]);
    const reasoning = planText([node({ arguments: { file_path: "src/from-reasoning.ts" } })]);
    const plan = parseChiselPlan(content, [ROOT], KNOWN, undefined, reasoning)!;
    expect(plan.candidates[0]!.arguments).toEqual({ file_path: "src/from-content.ts" });
  });

  it("同一声明在 content 与 reasoning 重复仍视为一份声明（controller.mjs:L345-348）", () => {
    const body = JSON.stringify({ candidates: [node()] });
    const decl = `<CHISEL_PLAN>${body}</CHISEL_PLAN>`;
    expect(parseChiselPlan(decl, [ROOT], KNOWN, undefined, `思考：${decl}`)!.candidates).toHaveLength(1);
  });

  it("reasoning 通道内多份不同声明同样 fail-closed", () => {
    const reasoning = planText([node()]) + planText([node({ candidate_id: "B" })]);
    expect(() => parseChiselPlan("", [ROOT], KNOWN, undefined, reasoning)).toThrow(PlanContractError);
  });

  it("objective+candidates 联合计字节：超限整 plan 作废（PlanContractError）且不截断", () => {
    const candidates = [node()];
    expect(() => assertPublicBytesWithinBudget(["fix the bug"], candidates)).not.toThrow();
    const objective = ["x".repeat(PLAN_MAX_PUBLIC_BYTES)];
    expect(() => assertPublicBytesWithinBudget(objective, candidates)).toThrow(PlanContractError);
    // 不截断：抛错后输入原样保留
    expect(objective[0]!).toHaveLength(PLAN_MAX_PUBLIC_BYTES);
    expect(candidates).toHaveLength(1);
  });

  it("联合门与 parseChiselPlan 结果组合：parse 成功但 objective+candidates 超限时抛错", () => {
    const plan = parseChiselPlan(planText([node()]), [ROOT], KNOWN)!;
    expect(() => assertPublicBytesWithinBudget(["o".repeat(PLAN_MAX_PUBLIC_BYTES)], plan.candidates)).toThrow(PlanContractError);
  });

  it("无用户目标（objective 为空）对应上游 'no-objective' 一律否决", () => {
    expect(() => assertPublicBytesWithinBudget([], [node()])).toThrow(PlanContractError);
    expect(() => assertPublicBytesWithinBudget([], [])).toThrow(PlanContractError);
  });
});
