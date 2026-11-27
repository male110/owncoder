import { afterEach, expect, it } from "vitest";
import {
  CHILD_PROJECT_INFORMATION_LIMITS,
  PROJECT_INFORMATION_LIMITS,
  validateProjectInformation,
} from "./project-information.ts";

const ENV_KEYS = [
  "OWNCODER_PROJECT_INFORMATION_LINES",
  "OWNCODER_PROJECT_INFORMATION_FILE_BYTES",
  "OWNCODER_PROJECT_INFORMATION_RENDERED_BYTES",
  "OWNCODER_CHILD_PROJECT_INFORMATION_LINES",
  "OWNCODER_CHILD_PROJECT_INFORMATION_FILE_BYTES",
  "OWNCODER_CHILD_PROJECT_INFORMATION_RENDERED_BYTES",
] as const;

const ORIGINAL = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = ORIGINAL[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** 总档最小合法文档：速览一条 + 概述章节下若干单行条目。 */
function workspaceDoc(entries: number, entryChars = 40): string {
  const lines = ["# 项目架构文档 v2", "更新日期: 2024-01-01", "- 项目名称：demo", "## 1. 项目概述"];
  for (let i = 0; i < entries; i += 1) lines.push(`- 条目${i}：${"说".repeat(entryChars)}`);
  return `${lines.join("\n")}\n`;
}

it("默认不限量：行数与字节上限均为 Infinity", () => {
  expect(PROJECT_INFORMATION_LIMITS).toEqual({ lines: Infinity, fileBytes: Infinity, renderedBytes: Infinity });
  expect(CHILD_PROJECT_INFORMATION_LIMITS).toEqual({ lines: Infinity, fileBytes: Infinity, renderedBytes: Infinity });
});

it("远超旧预算的文档完整可用：不拒绝、不省略、不截断", () => {
  const snapshot = validateProjectInformation(workspaceDoc(4000, 60), "workspace");
  expect(snapshot.status).toBe("available");
  if (snapshot.status !== "available") return;
  expect(snapshot.omitted).toBe(false);
  expect(snapshot.text).not.toContain("部分条目因预算限制已省略");
  expect(snapshot.text).toContain("条目3999：");
  expect(Buffer.byteLength(snapshot.text)).toBeGreaterThan(64 * 1024);
});

it("renderedBytes 覆盖不再生效：注入文本始终包含全部条目", () => {
  process.env.OWNCODER_PROJECT_INFORMATION_RENDERED_BYTES = "1024";
  const snapshot = validateProjectInformation(workspaceDoc(200), "workspace");
  expect(snapshot.status).toBe("available");
  if (snapshot.status !== "available") return;
  expect(snapshot.omitted).toBe(false);
  expect(snapshot.text).toContain("条目199：");
  for (const line of snapshot.text.split("\n")) {
    if (line.startsWith("- 条目")) expect(line).toMatch(/^- 条目\d+：说+$/u);
  }
});

it("用户主动设 fileBytes / lines 上限时仍按上限拒绝，错误文案使用覆盖后的数字", () => {
  process.env.OWNCODER_PROJECT_INFORMATION_FILE_BYTES = "512";
  const byBytes = validateProjectInformation(workspaceDoc(20), "workspace");
  expect(byBytes.status).toBe("invalid-format");
  expect(byBytes.status === "invalid-format" && byBytes.reason).toContain("512 字节");

  process.env.OWNCODER_PROJECT_INFORMATION_FILE_BYTES = String(1024 * 1024);
  process.env.OWNCODER_PROJECT_INFORMATION_LINES = "6";
  const byLines = validateProjectInformation(workspaceDoc(20), "workspace");
  expect(byLines.status).toBe("invalid-format");
  expect(byLines.status === "invalid-format" && byLines.reason).toContain("6 行");
});

it("非法覆盖值（0、负数、小数、非数字、空）回退默认不限量", () => {
  for (const raw of ["0", "-1", "1.5", "abc", "", "  "]) {
    process.env.OWNCODER_CHILD_PROJECT_INFORMATION_LINES = raw;
    process.env.OWNCODER_CHILD_PROJECT_INFORMATION_FILE_BYTES = raw;
    const snapshot = validateProjectInformation(workspaceDoc(1200), "child");
    expect(snapshot.status, raw).toBe("available");
    if (snapshot.status !== "available") continue;
    expect(snapshot.omitted, raw).toBe(false);
  }
});

it("上限覆盖只影响对应 scope，总档仍不限量", () => {
  process.env.OWNCODER_CHILD_PROJECT_INFORMATION_LINES = "3";
  const child = validateProjectInformation(workspaceDoc(10), "child");
  const workspace = validateProjectInformation(workspaceDoc(10), "workspace");
  expect(child.status).toBe("invalid-format");
  expect(child.status === "invalid-format" && child.reason).toContain("3 行");
  expect(workspace.status).toBe("available");
});

it("格式校验仍保留：非法版本行与非法章节名不受不限量影响", () => {
  const badVersion = `# 项目架构文档 v1\n更新日期: 2024-01-01\n- 项目名称：demo\n## 1. 项目概述\n- 条目\n`;
  expect(validateProjectInformation(badVersion, "workspace").status).toBe("invalid-format");
  const badHeading = `# 项目架构文档 v2\n更新日期: 2024-01-01\n- 项目名称：demo\n## 9. 不存在的章节\n- 条目\n`;
  expect(validateProjectInformation(badHeading, "workspace").status).toBe("invalid-format");
});
