/*
 * CHISEL_PLAN authoring supply is independently adapted from the Apache-2.0
 * licensed HarnessMM reference implementation:
 * https://github.com/YuhuaJiang2002/HarnessMM
 * Local reference: .owncoder/tmp/HarnessMM-main (commit unknown).
 * Contract sources: pi-harnessmm/src/bank.ts:L164-L281 (parseBank),
 * dsh-plugin/harnessmm-desktop/lib/controller.mjs:L321-L422 (parseBank),
 * :L489-L499 (DAG projection) and lib/index.js:L92-L94 (capacity defaults).
 * Applicable upstream NOTICE attributes PhiAgent-0 contributors.
 */
import { createHash } from "node:crypto";
import {
  DEFAULT_GUARDED_REPLAY_MAX_STEPS,
  evaluateGuardedReplayGuard,
  type GuardedReplayGuard,
  type GuardedReplayReceipt,
  type GuardedReplayRecord,
} from "./decision-replay.ts";
import type { ToolResult } from "./tools/types.ts";

/** Upstream `index.js:L92` candidates default. */
export const PLAN_MAX_CANDIDATES = 16;
/** Upstream `index.js:L94` public_bytes default. */
export const PLAN_MAX_PUBLIC_BYTES = 65_536;
/** Upstream `controller.mjs:L21` LABELS. */
export const PLAN_LABELS = "ABCDEFGHIJKLMNOP";
const PLAN_OPEN = "<CHISEL_PLAN>";
const PLAN_CLOSE = "</CHISEL_PLAN>";

const CANDIDATE_KEYS = [
  "arguments", "candidate_id", "dependency_ids", "expected_local_cost",
  "guard", "predecessor_id", "required_receipt_fields", "tool",
];
const CANDIDATE_SIGNATURE = [...CANDIDATE_KEYS].sort().join();
/** v6 authoring dialect (policy.ts:L50) also accepts return_code as exit_code's alias. */
const GUARD_FIELDS = ["return_code", "exit_code", "stdout_contains", "stdout_equals", "stderr_empty", "json_equals"];
/** Guard field → receipt field it reads (controller.mjs:L137-L144, return_code per v6 dialect). */
const GUARD_TO_RECEIPT: Record<string, string> = {
  return_code: "exit_code", exit_code: "exit_code",
  stdout_contains: "stdout", stdout_equals: "stdout",
  stderr_empty: "stderr", json_equals: "stdout",
};
const RECEIPT_FIELDS = ["ok", "exit_code", "stdout", "stderr"];

/** Contract violation of a declared bank (upstream BankContractError). */
export class PlanContractError extends Error {}

export interface PlanCandidate {
  candidate_id: string;
  predecessor_id: string;
  tool: string;
  arguments: Record<string, unknown>;
  guard: Record<string, unknown>;
  required_receipt_fields: string[];
  expected_local_cost: { selector_upper_tokens: number };
  dependency_ids: string[];
}

export interface ChiselPlan {
  candidates: PlanCandidate[];
  root: { id: string; name: string; arguments: Record<string, unknown> };
  sha256: string;
  bytes: number;
}

export interface PlanToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

/**
 * 证书证据面（上游 index.js:L397-L418 makeCertificate 的 core 等价字段）。
 * bankSha 取 plan.sha256（与上游 hashJson([rootId, body]) 同输入，
 * controller.mjs:L35-36/:419）；宿主专属字段（bypassedCallbackId、
 * native_receipt 宿主形态）不搬运——core 无 pi/cordis 宿主概念，属等价适配差异。
 */
export interface GuardedReplayEvidence {
  /**
   * 对 tool+arguments+result 的 canonical sha256。等价适配而非 1:1：上游
   * index.js:L407 hashJson(receipt) 的输入是宿主 publicReceipt（name/isError/
   * text/canonical，index.js:L373-L378），core 无该宿主形态，改以完整
   * tool+arguments+result 为哈希输入；同为 sha256(JSON)，但字节不可跨实现比对。
   */
  receiptHash: string | null;
  bankSha: string | null;
  /** provider 用量（react.ts guardedReplaySlowModelUsage；≈ slowRequest_tokens_at_authoring）。 */
  usage: { promptTokens: number; completionTokens: number; totalTokens: number; source: string } | null;
  /**
   * 本仓 LLM 通道不暴露 logprobs，按上游 dsh 做法恒置 null
   * （index.js:L833-L847 probability:null；pi 侧同样无 probability）。
   */
  probability: null;
  candidateId: string | null;
  predecessorId: string | null;
  recordId: string | null;
}

/**
 * Canonical JSON：递归按键排序，使哈希与参数键序无关（上游 hashJson 为
 * 插入序 JSON.stringify，controller.mjs:L36；owncoder 收紧为稳定序列化）。
 */
export function canonicalJson(value: unknown): string {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      return Object.fromEntries(
        Object.entries(node as Record<string, unknown>)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, child]) => [key, walk(child)]),
      );
    }
    return node;
  };
  return JSON.stringify(walk(value));
}

/** receiptHash（上游 index.js:L407）：输入为 tool+arguments+result。 */
export function guardedReplayReceiptHash(
  receipt: Pick<GuardedReplayReceipt, "tool" | "arguments" | "result">,
): string {
  return createHash("sha256")
    .update(canonicalJson({ tool: receipt.tool, arguments: receipt.arguments, result: receipt.result }))
    .digest("hex");
}

/** 汇总一次回放/慢调用收据的证据摘要（makeCertificate 字段映射）。 */
export function buildGuardedReplayEvidence(input: {
  recordId: string | null;
  plan?: ChiselPlan | null;
  receipt?: GuardedReplayReceipt | null;
  usage?: GuardedReplayEvidence["usage"];
}): GuardedReplayEvidence {
  const suffix = input.recordId ? input.recordId.slice(input.recordId.lastIndexOf("_") + 1) : "";
  const label = /^[A-P]$/.test(suffix) ? suffix : null;
  const node = input.plan && input.recordId
    ? input.plan.candidates.find((candidate) => chiselCallId(input.plan!, candidate.candidate_id) === input.recordId) ?? null
    : null;
  return {
    receiptHash: input.receipt ? guardedReplayReceiptHash(input.receipt) : null,
    bankSha: input.plan?.sha256 ?? null,
    usage: input.usage ?? null,
    probability: null,
    candidateId: node?.candidate_id ?? label,
    predecessorId: node?.predecessor_id ?? null,
    recordId: input.recordId,
  };
}

/**
 * 可见文本是否含「围栏剥离后仍成立」的裸声明（journal 通道选择用）：
 * 与 parseChiselPlan 的入口判定一致，避免 content 仅含围栏引用时
 * journal 落错通道导致重启水合丢 plan。
 */
export function hasPlanDeclaration(text: string): boolean {
  return extractPlanBodies(withoutFencedBlocks(text)).length > 0;
}

/**
 * Fenced code blocks quote the protocol as documentation, not as a declaration
 * (upstream controller.mjs:L302-L314 withoutFencedBlocks).
 */
function withoutFencedBlocks(text: string): string {
  let rendered = "";
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      rendered += "\n";
      continue;
    }
    rendered += fenced ? "\n" : `${line}\n`;
  }
  return rendered;
}

/**
 * 提取可见文本中可解析的 <CHISEL_PLAN> 声明 body（去重）。
 * Reasoning 模型常在思考中引用协议，引用碎片可能吞掉闭合标签；逐个开标签
 * 扫描、只保留能解析成闭合契约的 body，闲聊即被忽略而非致命
 * （controller.mjs:L327-L344）。
 */
function extractPlanBodies(visible: string): string[] {
  const bodies: string[] = [];
  for (const open of visible.matchAll(/<CHISEL_PLAN>/g)) {
    const close = visible.indexOf(PLAN_CLOSE, open.index! + PLAN_OPEN.length);
    if (close < 0) continue;
    const body = visible.slice(open.index! + PLAN_OPEN.length, close).trim();
    let shape: unknown;
    try {
      shape = JSON.parse(body);
    } catch {
      continue;
    }
    if (!object(shape) || !Array.isArray(shape.candidates)) continue;
    if (!bodies.includes(body)) bodies.push(body);
  }
  return bodies;
}

/**
 * Strict current-turn parser (controller.mjs:L321-L422). Returns null when the
 * turn declares no bank; throws PlanContractError when a declared bank violates
 * the frozen contract. The caller must treat a throw as fail-closed
 * (`invalid_bank`) without touching the already-delivered model response.
 *
 * 双通道（controller.mjs:L323-L326：text 与 reasoning parts 合并后扫描）：
 * `reasoning` 为独立的 reasoning_content 通道。owncoder 两通道分开保留、
 * content 优先——content 声明即为准，仅当 content 未声明时才采用 reasoning
 * 中的声明；单通道内仍保持「一库一声明」契约（多于一个不同 body 即违例，
 * controller.mjs:L345-L348）。
 */
export function parseChiselPlan(
  text: string,
  toolCalls: readonly PlanToolCall[],
  knownTools: ReadonlySet<string>,
  maxCandidates: number = PLAN_MAX_CANDIDATES,
  reasoning: string = "",
  rootCallId?: string,
  /**
   * 多调用批次的 root 锚定提示：协议要求声明写在 root 调用之前，批次首个
   * 幸存调用即声明所绑定的 root。仅在 rootCallId 未给出且批次多于一个调用
   * 时生效；锚定不到仍 fail-closed，绝不猜测。
   */
  firstCallId?: string,
): ChiselPlan | null {
  const bodies = extractPlanBodies(withoutFencedBlocks(text));
  if (!bodies.length && reasoning) {
    bodies.push(...extractPlanBodies(withoutFencedBlocks(reasoning)));
  }
  if (!bodies.length) return null;
  if (bodies.length !== 1) throw new PlanContractError("A slow turn must declare only one action bank");
  const body = bodies[0]!;
  // owncoder 等价适配（上游 pi 消息形态天然「一条 assistant 消息一个 tool-call
  // part」，controller.mjs:L477-L484 按 expected.id 精确锚定 root 回执）：本仓
  // OpenAI 形态一条 assistant 消息可携带多个 tool_calls，且解析后还会过滤
  // 未知/伪造/spec 调用。声明必须绑定到过滤后仍会执行的那一个 root 调用：
  // 调用方传入 rootCallId（过滤后幸存调用的 id）时按 id 锚定；未传入时保持
  // 「恰好一个原生 root 调用」的严格契约。锚定不到（root 被过滤/跳过）即
  // fail-closed 拒绝整个声明，绝不猜测。
  const root = rootCallId !== undefined
    ? toolCalls.find((call) => call.id === rootCallId)
    : toolCalls.length === 1
      ? toolCalls[0]
      : firstCallId !== undefined
        ? toolCalls.find((call) => call.id === firstCallId)
        : undefined;
  if (!root || typeof root.id !== "string" || !root.id) {
    throw new PlanContractError("An action bank requires exactly one native root call");
  }
  if (!knownTools.has(root.name)) {
    throw new PlanContractError("The native root names a tool outside the visible catalog");
  }
  const bank = JSON.parse(body) as Record<string, unknown>;
  const candidates = bank.candidates as unknown[];
  if (Object.keys(bank).sort().join() !== "candidates" || !candidates.length || candidates.length > maxCandidates) {
    throw new PlanContractError("Slow CoT action bank exceeds its closed candidate contract");
  }
  if (!object(root.arguments)) throw new PlanContractError("The native root needs object arguments");
  const declared = new Set(["root"]);
  for (const raw of candidates) {
    if (!object(raw) || Object.keys(raw).sort().join() !== CANDIDATE_SIGNATURE) {
      throw new PlanContractError("Nonlocal or incomplete executable sub-DAG node");
    }
    const node = raw as unknown as PlanCandidate;
    const label = node.candidate_id;
    if (typeof label !== "string" || label.length !== 1 || !PLAN_LABELS.slice(0, maxCandidates).includes(label)) {
      throw new PlanContractError("Candidate id must be a single letter in the declared range");
    }
    if (declared.has(label) || typeof node.predecessor_id !== "string" || !declared.has(node.predecessor_id)) {
      throw new PlanContractError("Invalid, cyclic or duplicate CoT-authored candidate");
    }
    if (!knownTools.has(node.tool)) {
      throw new PlanContractError("Candidate names a tool outside the visible catalog");
    }
    if (!object(node.arguments)) throw new PlanContractError("Candidate arguments must be a literal object");
    if (!object(node.guard) || !Object.keys(node.guard).length
      || Object.keys(node.guard).some((key) => !GUARD_FIELDS.includes(key))) {
      throw new PlanContractError("Candidate guard must be a non-empty conjunction of receipt-local fields");
    }
    if (!Array.isArray(node.required_receipt_fields)
      || node.required_receipt_fields.some((field) => !RECEIPT_FIELDS.includes(field))) {
      throw new PlanContractError("Candidate required_receipt_fields must name receipt fields");
    }
    // Guard fields must be covered by required_receipt_fields, or the guard
    // could never hold at runtime (community engine.js:L165-L178 pre-check).
    const uncovered = Object.keys(node.guard)
      .filter((key) => !node.required_receipt_fields.includes(GUARD_TO_RECEIPT[key]!));
    if (uncovered.length) {
      throw new PlanContractError(`Guard fields missing from required_receipt_fields: ${uncovered.join(", ")}`);
    }
    if (!object(node.expected_local_cost) || !count(node.expected_local_cost.selector_upper_tokens)) {
      throw new PlanContractError("Candidate needs a non-negative selector_upper_tokens estimate");
    }
    if (!Array.isArray(node.dependency_ids) || node.dependency_ids.some((id) => !declared.has(id))) {
      throw new PlanContractError("Candidate dependency_ids must name already declared nodes");
    }
    if (node.predecessor_id === "root" && node.tool === root.name
      && JSON.stringify(node.arguments) === JSON.stringify(root.arguments)) {
      throw new PlanContractError("A future candidate cannot repeat the already executed native root");
    }
    declared.add(label);
  }
  const bytes = bytesOf(candidates);
  if (bytes > PLAN_MAX_PUBLIC_BYTES) {
    throw new PlanContractError("Slow CoT action bank exceeds its public byte budget");
  }
  return {
    candidates: candidates as PlanCandidate[],
    root: { id: root.id, name: root.name, arguments: root.arguments },
    sha256: createHash("sha256").update(JSON.stringify([root.id, body])).digest("hex"),
    bytes,
  };
}

/**
 * objective + candidates 联合公共字节门（controller.mjs:L513-L519）。
 * 上游 projectTurn 以「bank 声明前最后一条用户消息的 text 片段」为 objective
 * （绝不携带整个会话转录，controller.mjs:L509-L518），按
 * `bytes({ objective, candidates })` 对 maximum_public_bytes 比较，超限即投影
 * 作废（'too-many-bytes'）；上游两处字节门都不截断。objective 锚定于声明轮、
 * 候选已冻结，且全量候选是任意 DAG 位置切片的超集，故该否决对本动作库是永久
 * 的——owncoder 等价于解析处以 PlanContractError 拒绝整个 plan（同 :L184-L187
 * 路径，fail-closed、不截断）。objective 为空对应上游 'no-objective' 同样否决。
 */
export function assertPublicBytesWithinBudget(
  objective: readonly string[],
  candidates: readonly unknown[],
): void {
  if (!objective.length) {
    throw new PlanContractError("The declaring turn has no user objective");
  }
  if (bytesOf({ objective, candidates }) > PLAN_MAX_PUBLIC_BYTES) {
    throw new PlanContractError("Slow CoT action bank exceeds its public byte budget with the turn objective");
  }
}

/** Synthetic native call id, identical upstream (bank.ts:L284-L286). */
export function chiselCallId(plan: ChiselPlan, label: string): string {
  return `chisel_${plan.sha256.slice(0, 24)}_${label}`;
}

/**
 * 违例调度判定（上游 index.js:L338-L356 tools/execute 拦截、controller.mjs:L599
 * violateDispatch）：chisel_ 前缀的冻结调度只能由控制器派发（react.ts 以
 * `guarded_replay_` 前缀包裹后执行），模型自发的 chisel_ 前缀调用 id/名称一律
 * 视为伪造调度，须 fail-closed 拒绝并记 dispatch-rejected，绝不放行。
 */
export function isForgedChiselDispatch(call: { id?: string; name?: string }): boolean {
  return (typeof call.id === "string" && call.id.startsWith("chisel_"))
    || (typeof call.name === "string" && call.name.startsWith("chisel_"));
}
/**
 * Conjunction guard over the immediate predecessor receipt. Each field reuses
 * the fail-closed single-field evaluator from decision-replay.ts; any unknown
 * or false field refuses admission (controller.mjs:L123-L204 localGuard).
 */
export function evaluatePlanGuard(guard: Record<string, unknown>, result: ToolResult): boolean {
  for (const [key, expected] of Object.entries(guard)) {
    let single: GuardedReplayGuard;
    if (key === "return_code" || key === "exit_code") single = { kind: key, value: expected as number };
    else if (key === "stdout_contains" || key === "stdout_equals") single = { kind: key, value: expected as string };
    else if (key === "stderr_empty") single = { kind: "stderr_empty", value: expected as boolean };
    else if (key === "json_equals" && object(expected)) {
      single = { kind: "json_equals", path: expected.path as readonly string[], value: expected.value };
    } else return false;
    if (!evaluateGuardedReplayGuard(single, result).eligible) return false;
  }
  return true;
}

/**
 * Project the plan onto replay records at a DAG position (controller.mjs:
 * L489-L499, L507): only candidates whose predecessor_id equals the current
 * position are eligible; the receipt is the immediate predecessor's native
 * result, never a predicted value. Matching does NOT require argument
 * repetition — the frozen literal arguments are dispatched as authored.
 */
export function planRecordsAtPosition(
  plan: ChiselPlan,
  position: string,
  predecessor: GuardedReplayReceipt,
  completedLabels: ReadonlySet<string>,
): GuardedReplayRecord[] {
  const records: GuardedReplayRecord[] = [];
  for (const node of plan.candidates) {
    if (node.predecessor_id !== position) continue;
    if (!evaluatePlanGuard(node.guard, predecessor.result)) continue;
    const dependencyIds = node.dependency_ids
      .filter((id) => id !== "root" && id !== position && !completedLabels.has(id))
      .map((id) => chiselCallId(plan, id));
    records.push({
      id: chiselCallId(plan, node.candidate_id),
      predecessorTool: predecessor.tool,
      predecessorArgumentsDigest: "",
      guard: { kind: "ok" },
      nextTool: node.tool,
      nextArguments: structuredClone(node.arguments),
      dependencyIds,
      maxConsecutiveSteps: DEFAULT_GUARDED_REPLAY_MAX_STEPS,
      expectedReplayCostTokens: node.expected_local_cost.selector_upper_tokens,
    });
  }
  return records;
}

/**
 * Authoring dialect for the system prompt, adapted from the frozen v6 text
 * (pi-harnessmm/src/policy.ts:L50) to OwnCoder's replay allowlist. Injected only
 * when guarded replay and plan supply are enabled (index.js:L307-L317).
 */
export function chiselPlanPromptSection(replayableTools: readonly string[]): string {
  const names = replayableTools.length ? replayableTools.join(", ") : "read_file, glob, grep";
  return (
    "Guarded decision reuse (HarnessMM CHISEL_PLAN) is active. Reason normally to solve the task. "
    + "Before exactly one native tool call, you may author a bounded executable sub-DAG in visible assistant text: "
    + '<CHISEL_PLAN>{"candidates":[{"candidate_id":"A","predecessor_id":"root","tool":"read_file",'
    + '"arguments":{"file_path":"an/already/known/path.ts"},"guard":{"stdout_contains":"already known literal marker"},'
    + '"required_receipt_fields":["stdout"],"expected_local_cost":{"selector_upper_tokens":512},"dependency_ids":[]}]}</CHISEL_PLAN>. '
    + "The declaration must be bare assistant text in the same turn as that root call, written before it: "
    + "a <CHISEL_PLAN> body inside a code fence is documentation, not a declaration, and is ignored. "
    + "The bank object carries exactly one key, candidates. Every candidate object carries exactly these eight fields — "
    + "candidate_id, predecessor_id, tool, arguments, guard, required_receipt_fields, expected_local_cost, dependency_ids — no more, no fewer. "
    + "IDs are unique letters A-P; predecessor_id and dependency_ids must be \"root\" or an earlier ID. "
    + "Author 2-8 useful future native calls in one bank, up to 16 candidates. "
    + `Replayable candidate tools are: ${names} (bash only for verify commands such as pytest / npm test / cargo test / go test / make check / ctest). `
    + "Every argument must already be fully determined from the public task and recorded public state. "
    + "Never leave placeholders or ask a future model to fill parameters. The root runs once outside the bank; never repeat the root call in the bank. "
    + "Guards are conjunctions of return_code/exit_code (integer), stdout_contains (literal string), stdout_equals (literal string), "
    + 'stderr_empty (boolean), or json_equals ({"path":["field"],"value":literal}) applied to JSON stdout. '
    + "List every field used in required_receipt_fields (exit_code for return_code/exit_code, stdout for stdout_contains/stdout_equals/json_equals, stderr for stderr_empty). "
    + "A guard is checked against the immediate predecessor native receipt. return_code/exit_code and stderr only exist on command executions; "
    + "for other tools the whole output is stdout. No semantic guards: task solved, code correct, installation proper, progress enough, or result reasonable. "
    + "If a required fact is unavailable locally, omit that candidate. "
    + "The controller commits accepted literal actions directly and continues through the DAG without another model request, up to 8 consecutive commits. "
    + "It returns to you on exhaustion, unsupported state, native error, or abstention — then write a fresh graph from the current state when you act again. "
    + 'Use {"candidates":[]} when no useful fully resolved successors exist. '
    + "Retain all native limits, task requirements, meaningful verification, and required artifacts."
  );
}
