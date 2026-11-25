import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chatCompletion } from "@owncoder/llm";
import type { ModelRef } from "@owncoder/settings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AskUserRequest } from "./harness/tools/types.ts";
import { PROJECT_INFORMATION_FILE, readProjectInformationVersion, updateProjectInformationFile, validateProjectInformation } from "./project-information.ts";
import { maintainProjectInformation, ProjectInformationChanges } from "./project-information-maintenance.ts";

vi.mock("@owncoder/llm", () => ({ chatCompletion: vi.fn() }));

let root: string;
let changes: ProjectInformationChanges;
const model = {} as ModelRef;
const seed = "# 项目架构文档 v2\n更新日期: 2024-02-29\n## 1. 项目概述\n- 目标：离线记账\n- ! 不向网络发送账目\n";
const indexed = `${seed}\n## 子项目索引\n- web | 界面 | packages/web | 界面职责 | 改界面时 | packages/web/${PROJECT_INFORMATION_FILE}\n- cli | 命令行 | packages/cli | 命令行职责 | 改命令行时 | packages/cli/${PROJECT_INFORMATION_FILE}\n`;
const childSeed = "# 项目架构文档 v2\n更新日期: 2024-02-29\n## 项目概述\n- 目标：离线记账\n- ! 不向网络发送账目\n";
const child = `packages/web/${PROJECT_INFORMATION_FILE}`;
const response = (...updates: unknown[]) => ({
  choices: [{ message: { role: "assistant", content: JSON.stringify({ updates }) } }],
} as Awaited<ReturnType<typeof chatCompletion>>);
const output = (...updates: unknown[]) => vi.mocked(chatCompletion).mockResolvedValue(response(...updates));
const approve = async (request: AskUserRequest) => request.options[0]!.value;
const load = (path = PROJECT_INFORMATION_FILE) => readFile(join(root, path), "utf8");
async function put(path: string, text: string) {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, text);
}
async function edit(path: string, text: string) {
  await changes.before(path);
  await put(path, text);
  changes.after(path, text);
}
async function maintain(
  askUser: (request: AskUserRequest) => Promise<string> = approve,
  signal?: AbortSignal,
  retained?: ReadonlySet<string>,
) {
  await maintainProjectInformation({ workspaceRoot: root, sessionId: "maintenance", turnId: "first", askUser, signal },
    model, "新增记账入口\n全局约定：保留离线兼容性", changes, retained);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "owncoder-project-maintenance-"));
  changes = new ProjectInformationChanges(root);
  vi.resetAllMocks();
  output();
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("真实改动后的资料维护", () => {
  it("第一次真实改动补全种子，仅纳入成功执行且确有定义的验证方式", async () => {
    await put(PROJECT_INFORMATION_FILE, seed);
    await edit("src/ledger.ts", "export const ledger = [];\n");
    await edit("package.json", JSON.stringify({ scripts: { test: "node --test" } }));
    await changes.recordVerification("pnpm run test");
    await changes.recordVerification("pnpm run fake");
    output({ directory: "", locations: ["src"], commands: ["pnpm run test"] });
    const ask = vi.fn(approve);
    await maintain(ask);
    expect(ask).not.toHaveBeenCalled();
    const saved = await load();
    expect(saved).toContain("目标：离线记账");
    expect(saved).toContain("仓库定位：src");
    expect(saved).toContain("验证命令（在本层目录运行）：pnpm run test");
    expect(saved).not.toContain("pnpm run fake");
    expect(saved).toContain(`更新日期: ${new Date().toISOString().slice(0, 10)}`);
  });

  it("兼容 CRLF 总档，允许用当前未修改但已经成功执行的验证脚本补齐种子", async () => {
    await put(PROJECT_INFORMATION_FILE, seed.replace(/\n/gu, "\r\n"));
    await put("package.json", '{"scripts":{"test":"node --test"}}');
    await edit("src/ledger.ts", "export {};\n");
    await changes.recordVerification("npm run test");
    output({ directory: "", commands: ["npm run test"] });
    await maintain();
    await expect(load()).resolves.toContain("验证命令（在本层目录运行）：npm run test");
  });

  it("两个会话同时保存对同一旧版本的修改时，仅一次发布成功", async () => {
    await put(PROJECT_INFORMATION_FILE, seed);
    const version = await readProjectInformationVersion(root);
    if ("status" in version) throw new Error(version.reason);
    const first = seed.replace("离线记账", "本地记账");
    const second = seed.replace("离线记账", "离线流水");
    const results = await Promise.allSettled([
      updateProjectInformationFile(root, version, first),
      updateProjectInformationFile(root, version, second),
    ]);
    expect(results.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
    await expect(load()).resolves.toBe(first);
  });

  it("局部净改动只更新相符的子文件，验证命令归属子项目", async () => {
    await put(PROJECT_INFORMATION_FILE, indexed);
    await put(child, childSeed);
    await put(`packages/cli/${PROJECT_INFORMATION_FILE}`, childSeed);
    await edit("packages/web/src/form.ts", "export {};\n");
    await edit("packages/web/package.json", '{"scripts":{"test":"node --test"}}');
    await changes.recordVerification("pnpm --dir packages/web run test");
    output({ directory: "packages/web", locations: ["src"], commands: ["pnpm run test"] });
    await maintain();
    await expect(load()).resolves.toBe(indexed);
    await expect(load(child)).resolves.toContain("验证命令（在本层目录运行）：pnpm run test");
    await expect(load(`packages/cli/${PROJECT_INFORMATION_FILE}`)).resolves.toBe(childSeed);
  });

  it("全局约定以用户原文维护，保留索引及所有未受影响的子档", async () => {
    await put(PROJECT_INFORMATION_FILE, indexed);
    await put(child, seed);
    await edit("README.md", "离线兼容性\n");
    output({ directory: "", decisions: ["全局约定：保留离线兼容性"] });
    await maintain();
    const saved = await load();
    expect(saved).toContain("全局约定：保留离线兼容性");
    expect(saved).toContain(indexed.split("## 子项目索引")[1]);
    await expect(load(child)).resolves.toBe(seed);
  });

  it("改回原样、未经归因的变化、现存脏改动均不会触发起草", async () => {
    await put(PROJECT_INFORMATION_FILE, seed);
    await put("dirty.ts", "用户原先的改动\n");
    await edit("dirty.ts", "用户原先的改动\n");
    await edit("temporary.ts", "export {};\n");
    await rm(join(root, "temporary.ts"));
    await put("unrelated.ts", "不属于本轮\n");
    const ask = vi.fn(approve);
    await maintain(ask);
    expect(chatCompletion).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    await expect(load()).resolves.toBe(seed);
  });

  it("有代码改动但没有长期变化时不弹确认或更新日期", async () => {
    await put(PROJECT_INFORMATION_FILE, seed);
    await edit("ledger.ts", "export {};\n");
    const ask = vi.fn(approve);
    await maintain(ask);
    expect(chatCompletion).toHaveBeenCalledOnce();
    expect(ask).not.toHaveBeenCalled();
    await expect(load()).resolves.toBe(seed);
  });

  it("冲突必须有现有约束和实证，只列待确认，不撤销约束", async () => {
    await put(PROJECT_INFORMATION_FILE, seed);
    await edit("ledger.ts", "upload(ledger);\n");
    output({ directory: "", decisions: ["全局约定：保留离线兼容性"], conflicts: [{
      decision: "! 不向网络发送账目", path: "ledger.ts", evidence: "upload(ledger);",
    }] });
    await maintain();
    const saved = await load();
    expect(saved).toContain("- ! 不向网络发送账目");
    expect(saved).toMatch(/## 5\. 配置 & 环境约定\n- 冲突待确认：不向网络发送账目/u);
    expect(saved).not.toContain("全局约定：保留离线兼容性");
    // 冲突条目只供人工确认：注入快照的渲染文本不得包含它，原约束仍保留。
    const snapshot = validateProjectInformation(saved, "workspace");
    expect(snapshot).toMatchObject({ status: "available", text: expect.stringContaining("- ! 不向网络发送账目") });
    expect(snapshot.status === "available" && snapshot.text).not.toContain("冲突待确认");
  });

  it("传入保留路径集合时，只根据集合内的净改动维护资料", async () => {
    await put(PROJECT_INFORMATION_FILE, seed);
    await edit("ledger.ts", "export {};\n");
    output({ directory: "", locations: ["ledger.ts"] });
    const ask = vi.fn(approve);
    await maintain(ask, undefined, new Set());
    expect(chatCompletion).not.toHaveBeenCalled();
    await expect(load()).resolves.toBe(seed);

    await maintain(ask, undefined, new Set(["ledger.ts"]));
    expect(ask).not.toHaveBeenCalled();
    await expect(load()).resolves.toContain("仓库定位：ledger.ts");
  });

  it("未执行过的命令，即使存在脚本定义，也不能写入草稿", async () => {
    await put(PROJECT_INFORMATION_FILE, seed);
    await edit("package.json", '{"scripts":{"test":"node --test"}}');
    output({ directory: "", commands: ["pnpm run test"] });
    const ask = vi.fn(approve);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await maintain(ask);
      expect(log).toHaveBeenCalledWith("[project-information] 维护失败", expect.objectContaining({ message: "草稿含未经核实的验证命令" }));
    } finally {
      log.mockRestore();
    }
    expect(ask).not.toHaveBeenCalled();
    await expect(load()).resolves.toBe(seed);
  });

  it("脚本成功执行之后又被改写时，旧凭据不能证明新脚本", async () => {
    await put(PROJECT_INFORMATION_FILE, seed);
    await edit("package.json", '{"scripts":{"test":"node --test before.test.js"}}');
    await changes.recordVerification("pnpm run test");
    await edit("package.json", '{"scripts":{"test":"node --test after.test.js"}}');
    output({ directory: "", commands: ["pnpm run test"] });
    const ask = vi.fn(approve);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await maintain(ask);
      expect(log).toHaveBeenCalledWith("[project-information] 维护失败", expect.objectContaining({ message: "草稿含未经核实的验证命令" }));
    } finally {
      log.mockRestore();
    }
    expect(ask).not.toHaveBeenCalled();
    await expect(load()).resolves.toBe(seed);
  });

  it.each(["资料", "代码", "中止"])("起草期间发生变动或中止时不会发布旧草稿：%s", async (kind) => {
    await put(PROJECT_INFORMATION_FILE, seed);
    await edit("ledger.ts", "export {};\n");
    const revised = seed.replace("离线记账", "本地优先记账");
    const controller = new AbortController();
    vi.mocked(chatCompletion).mockImplementationOnce(async () => {
      if (kind === "资料") await put(PROJECT_INFORMATION_FILE, revised);
      if (kind === "代码") await rm(join(root, "ledger.ts"));
      if (kind === "中止") controller.abort();
      return response({ directory: "", locations: ["ledger.ts"] });
    });
    await maintain(approve, controller.signal);
    expect(chatCompletion).toHaveBeenCalledOnce();
    await expect(load()).resolves.toBe(kind === "资料" ? revised : seed);
  });

  it("核实已有子项目整体迁移后，更正索引但不重写迁移后的子档", async () => {
    await put(PROJECT_INFORMATION_FILE, indexed);
    await put(child, childSeed);
    await put("packages/web/form.ts", "export const form = 1;\n");
    const before = await changes.beforeTerminal();
    await rename(join(root, "packages/web"), join(root, "packages/web-next"));
    await changes.afterTerminal(before);
    output({ directory: "", moveIndexes: [`web | 界面 | packages/web | 界面职责 | 改界面时 | packages/web/${PROJECT_INFORMATION_FILE}`] });
    await maintain();
    const moved = await load();
    expect(moved).toContain(`web | 界面 | packages/web-next | 界面职责 | 改界面时 | packages/web-next/${PROJECT_INFORMATION_FILE}`);
    expect(moved).not.toContain("packages/web/");
    await expect(load(`packages/web-next/${PROJECT_INFORMATION_FILE}`)).resolves.toBe(childSeed);
  });

  it("五段旧格式索引仍可迁移：改写目录且不追加路径列", async () => {
    await put(PROJECT_INFORMATION_FILE, `${seed}\n## 子项目索引\n- web | 界面 | packages/web | 界面职责 | 改界面时\n`);
    await put(child, childSeed);
    await put("packages/web/form.ts", "export const form = 1;\n");
    const before = await changes.beforeTerminal();
    await rename(join(root, "packages/web"), join(root, "packages/web-next"));
    await changes.afterTerminal(before);
    output({ directory: "", moveIndexes: ["web | 界面 | packages/web | 界面职责 | 改界面时"] });
    await maintain();
    const moved = await load();
    expect(moved).toContain("- web | 界面 | packages/web-next | 界面职责 | 改界面时\n");
    expect(moved.split("\n").some((line) => line.startsWith("- web |") && line.trim().endsWith(".owncoder/project-information.md"))).toBe(false);
  });

  it("Git 之外的终端写入以实际净差为准；核实索引目录撤除后才更新总档", async () => {
    await put(PROJECT_INFORMATION_FILE, indexed);
    await put("packages/web/form.ts", "export {};\n");
    await put("packages/cli/cli.ts", "export {};\n");
    const before = await changes.beforeTerminal();
    await rm(join(root, "packages/web"), { recursive: true });
    await changes.afterTerminal(before);
    output({ directory: "", removeIndexes: [`web | 界面 | packages/web | 界面职责 | 改界面时 | packages/web/${PROJECT_INFORMATION_FILE}`] });
    await maintain();
    const saved = await load();
    expect(saved).not.toContain("packages/web");
    expect(saved).toContain("packages/cli");
  });
});
