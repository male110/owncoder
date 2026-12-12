import { afterEach, describe, expect, it, vi } from "vitest";
import { setConsoleLogEnabled, setFileLogEnabled, writeEventLog } from "./index.ts";

describe("writeEventLog", () => {
  afterEach(() => {
    setConsoleLogEnabled(false);
    setFileLogEnabled(false);
    vi.restoreAllMocks();
  });

  it("允许将 react_loop 信息事件记录为 INFO，而错误事件仍保留错误输出", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    setConsoleLogEnabled(true);
    setFileLogEnabled(false);

    writeEventLog({ category: "react_loop", level: "INFO", message: "已压缩 read_file 结果" });
    writeEventLog({ category: "react_loop", message: "循环失败" });

    expect(log).toHaveBeenCalledWith("ℹ️ [react_loop] 已压缩 read_file 结果");
    expect(error).toHaveBeenCalledWith("❌ [react_loop] 循环失败");
  });
});
