import { fromMarkdown } from "mdast-util-from-markdown";
import type { TaskItem } from "./plans.ts";

type Section = "goal" | "steps" | "files" | "risks" | "verification";
const sections: Record<Section, RegExp> = {
  goal: /^(?:目标|goal)$/i,
  steps: /^(?:编号步骤|步骤|steps)$/i,
  files: /^(?:相关文件(?:与证据)?|related files)$/i,
  risks: /^(?:风险与不确定性|risks and uncertainties)$/i,
  verification: /^(?:验证方式|verification)$/i,
};
const ordered = /^( {0,3})(?:(\d+)[.、)]\s+|[（(](\d+)[）)]\s*|[-*+]\s+(?=\[[ xX\-/]\]))(?:\[[ xX\-/]\]\s+)?(\S.*)$/;
const field = /^\s*(?:[-*+]\s+)?(成果|写入文件|文件|模块|files?|modules?|依赖|前置|depends?\s*on|实现(?:要求)?|implementation|需求|requirement|验证命令|验收|验证|acceptance|verification)\s*[:：]\s*(.*)$/i;
const none = /^(?:无|none|nil|n\/a|-)$/i;
const placeholder = /^(?:\.{3,}|…+|待定|待补充|略|todo|tbd)[。.!！]?$/i;

type Step = {
  id: string;
  start: number;
  text: string;
  deliverable: string;
  implementation: string;
  acceptance: string;
  files: string[];
  dependencies: string[];
  consumes: Array<{ id: string; deliverable: string }>;
  commands: string[];
};

function invalid(reason: string): never {
  throw new Error(`计划任务结构无效：${reason}。请重新生成完整计划并批准。`);
}

function fileKey(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function readWriteFiles(value: string, id: string): string[] {
  if (none.test(value)) return [];
  const paths = value.split(/[,，、\n]/).map((item) => {
    const text = item.trim();
    const quoted = /^`([^`]+)`$/.exec(text);
    const path = quoted?.[1] ?? text;
    const relative = fileKey(path);
    if ((!quoted && /\s/.test(path)) || /[:*?"<>|`\t]/.test(relative) || relative.split("/").some((part) =>
      !part || part !== part.trim() || part === "." || part === "..")) {
      invalid(`${id} 的写入文件须为逗号分隔的工作区相对文件路径（含空格时用反引号），或填“无”`);
    }
    return relative;
  });
  return [...new Set(paths)];
}

function readDependencies(value: string, id: string, strict: boolean): Step["consumes"] {
  if (!value || none.test(value)) return [];
  return value.split(/\n|[;；]+(?=\s*task_\d+\s*=>)/i).flatMap((line) => {
    const text = line.replace(/^\s*[-*+]\s+/, "").trim();
    if (!text) return [];
    const dependency = /^task_(\d+)\s*=>\s*(\S.*)$/i.exec(text);
    if (dependency) return [{ id: `task_${Number(dependency[1])}`, deliverable: dependency[2]!.trim() }];
    if (strict || !/^(?:task[_ -]?)?\d+(?:\s*[,，、]\s*(?:task[_ -]?)?\d+)*$/i.test(text)) {
      invalid(`${id} 的依赖须为“无”或逐条写明 task_N => 所消费的上游产物`);
    }
    return [...text.matchAll(/\d+/g)].map(([n]) => ({ id: `task_${Number(n)}`, deliverable: "" }));
  });
}

function legacyFiles(text: string): string[] {
  // 旧计划没有写入清单时，只归并明确写在步骤首行或文件字段中的文件锚点。
  return [...new Set([...text.matchAll(/(?:^|[\s`'"（(])((?:\.[/\\])?(?:[\p{L}\w.@-]+[/\\])*[\p{L}\w@-][\p{L}\w.@-]*\.[a-z][a-z\d]*)(?=$|[:：\s`'"）),，、。])/giu)]
    .map((match) => fileKey(match[1]!)))];
}

function findFences(lines: string[]) {
  const inFence = new Set<number>();
  let fence: string | undefined;
  lines.forEach((line, index) => {
    const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      inFence.add(index);
      if (mark?.[1]?.startsWith(fence) && !mark[2]?.trim()) fence = undefined;
    } else if (mark) {
      inFence.add(index);
      fence = mark[1];
    }
  });
  return { inFence, unclosed: fence !== undefined };
}

function readCommands(value: string, id: string, strict: boolean): string[] {
  if (!value || none.test(value)) return [];
  const commands = value.split("\n").map((line) => line.trim().replace(/^[-*+]\s+/, "").replace(/^`([^`]+)`$/, "$1")).filter(Boolean);
  if (strict && commands.some((command) => none.test(command) || placeholder.test(command) || /^(?:`{3,}|~{3,})/.test(command))) {
    invalid(`${id} 的验证命令须每行填写一条完整命令，不使用代码围栏或省略号`);
  }
  return commands;
}

function readSteps(body: string, strict: boolean): Step[] {
  const lines = body.split(/\r?\n/);
  const { inFence } = findFences(lines);
  const candidates = lines.flatMap((line, index) => {
    const match = !inFence.has(index) ? ordered.exec(line) : null;
    return match ? [{ index, indent: match[1]!.length, number: match[2] ?? match[3], title: match[4]! }] : [];
  });

  const indent = candidates.reduce((min, step) => Math.min(min, step.indent), Infinity);
  const entries = candidates.filter((step) => step.indent === indent);
  const useExplicitNumbering = strict || (entries.every(({ number }) => number !== undefined)
    && new Set(entries.map(({ number }) => Number(number))).size === entries.length);
  return entries.map(({ index, number, title }, i) => {
    const id = `task_${useExplicitNumbering ? Number(number) : i + 1}`;
    if (strict && (number === undefined || !Number.isSafeInteger(Number(number)) || Number(number) < 1)) {
      invalid(`步骤须使用正整数编号：${title}`);
    }
    const end = entries[i + 1]?.index ?? lines.length;
    // 键为字段名称，值为该字段的原始多行内容；原始步骤正文另外原样保留。
    const fields = new Map<string, string[]>();
    let current: string[] | undefined;
    let fieldIndent = 0;
    for (let j = index + 1; j < end; j++) {
      if (inFence.has(j)) {
        current?.push(lines[j]!);
        continue;
      }
      const match = field.exec(lines[j]!);
      if (match) {
        const name = match[1]!.toLowerCase().replace(/\s+/g, " ");
        if (strict && fields.has(name)) invalid(`${id} 重复声明“${name}”`);
        current = fields.get(name) ?? [];
        fieldIndent = /^\s*/.exec(lines[j]!)![0].length;
        current.push(match[2]!);
        fields.set(name, current);
      } else if (lines[j]!.trim()) {
        if (/^\s*#/.test(lines[j]!)) current = undefined;
        else if (/^\s*/.exec(lines[j]!)![0].length > fieldIndent) current?.push(lines[j]!.trim());
        else current = undefined;
      }
    }
    const get = (...names: string[]) => names.map((name) => fields.get(name)?.join("\n").trim()).find(Boolean) ?? "";
    const deliverable = get("成果");
    const acceptance = get("验收", "验证", "acceptance", "verification");
    const writes = get("写入文件");
    const dependencies = get("依赖", "前置", "depend on", "depends on");
    const implementation = get("实现", "实现要求", "implementation");
    if (strict && ([deliverable, implementation, acceptance].some((value) => !value || none.test(value) || placeholder.test(value))
      || deliverable.includes("\n") || !writes || !dependencies || placeholder.test(writes))) {
      invalid(`${id} 缺少可验收的成果、实现说明、写入文件、显式依赖或验收要求`);
    }
    const commands = readCommands(get("验证命令"), id, strict);
    if (strict && fields.has("验证命令") && !commands.length) invalid(`${id} 的验证命令不能为空或填“无”`);
    const consumes = readDependencies(dependencies, id, strict);
    return {
      id,
      start: index,
      text: lines.slice(index, end).join("\n").trimEnd(),
      deliverable: deliverable || title,
      implementation,
      acceptance,
      files: strict || fields.has("写入文件") ? readWriteFiles(writes, id) : legacyFiles(`${title}\n${get("文件", "模块", "file", "files", "module", "modules")}`),
      consumes,
      dependencies: [...new Set(consumes.map(({ id }) => id))],
      commands,
    };
  });
}

function validateGraph(steps: readonly Step[]): string[] {
  // 任务 ID → 该任务直接依赖的上游任务 ID。
  const graph = new Map(steps.map(({ id, dependencies }) => [id, dependencies]));
  if (graph.size !== steps.length) invalid("任务 ID 重复");
  for (const { id, dependencies } of steps) {
    for (const dep of dependencies) if (!graph.has(dep)) invalid(`${id} 引用不存在的依赖 ${dep}`);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) invalid(`存在循环依赖：${id}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of graph.get(id)!) visit(dep);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of graph.keys()) visit(id);
  return [...visited];
}

function validateDependencies(steps: readonly Step[], topologicalOrder: readonly string[]): void {
  // 任务 ID → 该任务的实现与成果说明。
  const byId = new Map(steps.map((step) => [step.id, step]));
  for (const step of steps) {
    for (const dep of step.consumes) {
      if (byId.get(dep.id)?.deliverable !== dep.deliverable) invalid(`${step.id} 的依赖未准确引用 ${dep.id} 声明的成果`);
    }
  }
  // DAG 完全串行，当且仅当拓扑序的每对相邻节点都有直接边。
  const orderedSteps = topologicalOrder.map((id) => byId.get(id)!);
  const serial = orderedSteps.slice(1).every((step, index) => step.dependencies.includes(orderedSteps[index]!.id));
  if (serial) {
    orderedSteps.slice(1).forEach((step, index) => {
      const upstream = orderedSteps[index]!;
      if (!step.implementation.includes(upstream.deliverable)) {
        invalid(`任务被串成全链，但 ${step.id} 的实现未说明如何使用 ${upstream.id} 的成果“${upstream.deliverable}”`);
      }
    });
  }
}

function regroup(steps: Step[], strict: boolean): { steps: Step[]; groups: Step[][] } {
  const parents = steps.map((_, i) => i);
  const find = (i: number): number => parents[i] === i ? i : (parents[i] = find(parents[i]!));
  // 规范化文件路径 → 第一次声明该文件的步骤索引。
  const owners = new Map<string, number>();
  steps.forEach(({ files, id }, i) => {
    for (const file of files) {
      const owner = owners.get(file);
      if (owner === undefined) owners.set(file, i);
      else if (strict) invalid(`${file} 同时由 ${steps[owner]!.id} 和 ${id} 写入，请合并为同一成果`);
      else {
        const a = find(owner), b = find(i);
        parents[Math.max(a, b)] = Math.min(a, b);
      }
    }
  });
  const groups = steps.map((): Step[] => []);
  const indices = steps.map((_, i) => find(i));
  // 原步骤 ID → 归并后负责交付的步骤 ID。
  const groupIds = new Map(steps.map(({ id }, i) => [id, steps[indices[i]!]!.id]));
  steps.forEach((step, i) => groups[indices[i]!]!.push(step));
  const nonEmpty = groups.filter((members) => members.length);
  const grouped = nonEmpty.map((members) => {
    const first = members[0]!;
    return {
      ...first,
      dependencies: [...new Set(members.flatMap((step) => step.dependencies.map((dep) => groupIds.get(dep)!)))].filter((dep) => dep !== first.id),
    };
  });
  // 旧计划可能显式要求 A → B → A 的交接；不能因归并而引入原图没有的环。
  if (!strict && grouped.length !== steps.length) {
    try {
      validateGraph(grouped);
    } catch {
      return { steps, groups: steps.map((step) => [step]) };
    }
  }
  return { steps: grouped, groups: nonEmpty };
}

/** 新生成计划须符合成果契约；历史版本仍可按显式文件锚点归并，不重写已批准正文。 */
export function parseApprovedPlanTasks(content: string, requireStructured = false): TaskItem[] {
  const text = content.trim();
  const lines = content.split(/\r?\n/);
  const headings = fromMarkdown(content).children.filter((node) => node.type === "heading");
  const findSection = (name: Section) => headings.find((heading) => sections[name].test(heading.children
    .map((node) => node.type === "text" ? node.value : "").join("").trim()
    .replace(/^(?:\d+[.、)]\s*|[（(]\d+[）)]\s*)/, "").replace(/\s*[:：]$/, "")));
  const contractHeadings = new Set((Object.keys(sections) as Section[]).map(findSection).filter((heading) => heading !== undefined));
  const range = (heading: (typeof headings)[number]) => {
    const start = heading.position!.end.line;
    const end = headings.find((next) => next.position!.start.line > start
      && (next.depth <= heading.depth || contractHeadings.has(next)))?.position!.start.line;
    return { start, end: end === undefined ? lines.length : end - 1 };
  };
  const heading = findSection("steps");
  const stepRange = heading ? range(heading) : undefined;
  const stepBody = stepRange ? lines.slice(stepRange.start, stepRange.end).join("\n") : content;
  const stepLines = stepBody.split(/\r?\n/);
  const { inFence: fencedStepLines } = findFences(stepLines);
  const stepLabels = stepLines.flatMap((line, i) => fencedStepLines.has(i) ? [] : [field.exec(line)?.[1]]);
  const strict = requireStructured || stepLabels.includes("成果") || stepLabels.includes("写入文件");
  if (strict) {
    const { inFence, unclosed } = findFences(lines);
    if (unclosed) invalid("存在未闭合代码块，计划可能不完整");
    for (const name of Object.keys(sections) as Section[]) {
      const section = findSection(name);
      if (!section) invalid(`缺少 ${name} 章节`);
      const { start, end } = range(section);
      const hasContent = lines.slice(start, end).some((line, i) => {
        const value = line.trim().replace(/^(?:[-*+]\s+|\d+[.、)]\s+)/, "");
        return value && !/^#/.test(value) && !placeholder.test(value) && !inFence.has(start + i);
      });
      if (!hasContent) invalid(`${name} 章节为空或缺少说明`);
    }
  }
  const legacyNonTaskSections = stepRange ? [] : (["files", "risks", "verification"] as const).flatMap((name) => {
    const section = findSection(name);
    return section ? [range(section)] : [];
  });
  const raw = readSteps(legacyNonTaskSections.length
    ? lines.map((line, i) => legacyNonTaskSections.some(({ start, end }) => i >= start && i < end) ? "" : line).join("\n")
    : stepBody, strict);
  if (strict && !raw.length) invalid("缺少编号成果");
  if (!raw.length) {
    return text ? [{ id: "task_1", executionGuidance: text, status: "pending", dependsOn: [], retryCount: 0, maxRetries: 2 }] : [];
  }
  const topologicalOrder = validateGraph(raw);
  if (strict) validateDependencies(raw, topologicalOrder);
  const { steps, groups } = regroup(raw, strict);
  const shared = stepRange ? [...lines.slice(0, stepRange.start - 1),
    ...lines.slice(stepRange.start, stepRange.start + raw[0]!.start), ...lines.slice(stepRange.end)].join("\n").trim() : text;
  return steps.map(({ id, dependencies }, i) => {
    const members = groups[i]!;
    const commands = [...new Set(members.flatMap((step) => step.commands))];
    return {
      id,
      executionGuidance: [
        `本任务成果：${members.map(({ deliverable }) => deliverable).join("；")}`,
        members.map((step) => step.text).join("\n\n"),
        shared && `全计划共同要求（仅实施当前任务；保留相关目标、约束、风险和验证，跨任务验收在产物齐备时执行）：\n${shared}`,
      ].filter(Boolean).join("\n\n"),
      planDeliverable: members.map(({ deliverable }) => deliverable).join("；"),
      ...(strict ? { planWriteFiles: members[0]!.files } : {}),
      ...(members.some((step) => step.acceptance) ? { acceptance: members.map((step) => step.acceptance).filter(Boolean).join("\n") } : {}),
      ...(commands.length ? { verificationCommands: commands } : {}),
      status: "pending",
      dependsOn: dependencies,
      retryCount: 0,
      maxRetries: 2,
    };
  });
}
