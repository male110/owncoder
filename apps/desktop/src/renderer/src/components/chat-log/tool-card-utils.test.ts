import { describe, it, expect } from "vitest";
import { summarizeArgs, toolResultText } from "./tool-card-utils";

describe("summarizeArgs: search", () => {
  it("grep shows the pattern, effective path, and supplied filters", () => {
    expect(summarizeArgs("grep", {
      pattern: "TaskStudentPaperMarketEntity",
      output_mode: "files_with_matches",
      file_path: ".",
      glob: "**/*.java",
      ignore_case: true,
      head_limit: 20,
    })).toBe("TaskStudentPaperMarketEntity in . · glob=**/*.java · output_mode=files_with_matches · head_limit=20 · ignore_case=true");
  });

  it("grep uses the workspace root when file_path is omitted or blank", () => {
    expect(summarizeArgs("grep", { pattern: "needle" })).toBe("needle in .");
    expect(summarizeArgs("grep", { pattern: "needle", file_path: "  " })).toBe("needle in .");
  });

  it("grep truncates long summaries", () => {
    const out = summarizeArgs("grep", {
      pattern: "x".repeat(140),
      file_path: "src",
      glob: "**/*.very-long-extension",
    });
    expect(out).toHaveLength(120);
    expect(out.endsWith("…")).toBe(true);
  });
  it("search tools show pattern/query only when no scope", () => {
    expect(summarizeArgs("search_symbols", { query: "parseBody", limit: 10 })).toBe("parseBody");
    expect(summarizeArgs("search_code", { query: "parseBody" })).toBe("parseBody");
  });

  it("search tools pick up glob scope", () => {
    expect(summarizeArgs("search_symbols", { query: "x", glob: "**/*.ts" })).toBe("x in **/*.ts");
    expect(summarizeArgs("search_code", { query: "todo", path: "packages/core" })).toBe("todo in packages/core");
  });

  it("path \".\" is not shown as scope (avoids \"in .\" noise)", () => {
    expect(summarizeArgs("search_code", { query: "todo", path: "." })).toBe("todo");
  });

  it("truncates over-long glob scope", () => {
    const glob = "**/" + "a".repeat(80) + ".ts";
    const out = summarizeArgs("search_code", { query: "x", glob });
    expect(out).toHaveLength("x in ".length + 60 + 1);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("toolResultText: 失败卡片兜底原因", () => {
  const fallback = "工具执行失败（无详细信息）";

  it("status=error 且 output 为空/undefined/纯空白时返回兜底文案", () => {
    expect(toolResultText("error", undefined, fallback)).toBe(fallback);
    expect(toolResultText("error", "", fallback)).toBe(fallback);
    expect(toolResultText("error", "  \n\t", fallback)).toBe(fallback);
  });

  it("缺少详情时附带工具名及完整调用参数", () => {
    const tool = {
      name: "glob",
      args: { file_path: "maku-framework", pattern: "**/BaseEntity.java" },
    };
    for (const output of [undefined, "", "  \n\t"]) {
      expect(toolResultText("error", output, fallback, tool)).toBe(
        `${fallback}\nglob {"file_path":"maku-framework","pattern":"**/BaseEntity.java"}`,
      );
    }
  });

  it("status=error 且有真实错误文本时原样返回，不追加兜底或参数", () => {
    const err = "Error: ENOENT: maku-framework 不存在\n底层详细信息";
    expect(toolResultText("error", err, fallback, { name: "glob", args: {} })).toBe(err);
  });

  it("成功/跳过/运行中状态保持原行为：空 output 不产生结果区文本", () => {
    expect(toolResultText("done", undefined, fallback)).toBeUndefined();
    expect(toolResultText("done", "", fallback)).toBe("");
    expect(toolResultText("skipped", undefined, fallback)).toBeUndefined();
    expect(toolResultText("running", "部分输出", fallback)).toBe("部分输出");
  });
});
