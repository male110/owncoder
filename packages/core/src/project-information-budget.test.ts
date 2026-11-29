import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { maxDraftIterations } from "./project-information-draft.ts";
import { childProjectInformationPath, PROJECT_INFORMATION_FILE, readChildProjectInformation,
  readWorkspaceProjectInformation } from "./project-information.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

it.each(["workspace", "child"] as const)("%s 的长文档完整可用，不省略或截断条目", async (scope) => {
  const entries = Array.from({ length: 1_200 }, (_, i) => `- 条目${i}：${"说明".repeat(80)}`);
  const source = ["# demo 架构与代码生成约定", "", "仅保留会影响代码生成正确性的架构约束、技术版本与定位信息。", "",
    "## 概览与依赖方向", "", ...entries, ""].join("\n");
  const root = await mkdtemp(join(tmpdir(), "owncoder-pi-budget-"));
  try {
    const directory = "apps";
    const child = scope === "child";
    if (child) await mkdir(join(root, directory));
    const path = join(root, child ? childProjectInformationPath(directory)! : PROJECT_INFORMATION_FILE);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, source);
    const snapshot = child ? await readChildProjectInformation(root, directory) : await readWorkspaceProjectInformation(root);
    expect(snapshot).toMatchObject({ status: "available", omitted: false });
    if (snapshot.status === "available") {
      expect(snapshot.text.split("\n").filter((line) => line.startsWith("- "))).toEqual(entries);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("起草迭代默认三次，可由环境变量指定正整数，非法值回退默认", () => {
  const key = "OWNCODER_PROJECT_INFORMATION_MAX_ITERATIONS";
  for (const value of [undefined, "0", "-1", "1.5", "abc", ""]) {
    vi.stubEnv(key, value);
    expect(maxDraftIterations(), value).toBe(3);
  }
  vi.stubEnv(key, "5");
  expect(maxDraftIterations()).toBe(5);
});
