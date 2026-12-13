import { describe, expect, it, vi } from "vitest";
import { ExtractStore } from "../loop/extract-store.ts";
import { toolSaveExtract } from "./extract.ts";
import type { ToolContext } from "./types.ts";

function makeCtx(extractStore?: ToolContext["extractStore"]): ToolContext {
  return {
    workspaceRoot: "/tmp/ws",
    mode: "agent",
    workflow: {} as never,
    index: {} as never,
    readSet: new Set(),
    maxOutputChars: 100_000,
    bashMaxChars: 10_000,
    ...(extractStore ? { extractStore } : {}),
  };
}

describe("toolSaveExtract", () => {
  it("接受多范围，按升序合并重叠行后保存", async () => {
    const store = new ExtractStore();
    const save = vi.spyOn(store, "save").mockReturnValue({ toolCallId: "call-read" });
    const result = await toolSaveExtract(
      makeCtx(store),
      "src/a.ts",
      "55-59,45-52,51-56,95-99",
      "snippet",
    );
    expect(result.ok).toBe(true);
    expect(save).toHaveBeenCalledExactlyOnceWith("src/a.ts", "45-59,95-99", "snippet");
  });

  it("保留单行和单范围格式", async () => {
    const store = new ExtractStore();
    const save = vi.spyOn(store, "save").mockReturnValue({ toolCallId: "call-read" });
    await toolSaveExtract(makeCtx(store), "src/a.ts", "7", "one line");
    await toolSaveExtract(makeCtx(store), "src/a.ts", "10-42", "range");
    expect(save).toHaveBeenNthCalledWith(1, "src/a.ts", "7", "one line");
    expect(save).toHaveBeenNthCalledWith(2, "src/a.ts", "10-42", "range");
  });

  it("拒绝格式错误或倒置范围", async () => {
    const store = new ExtractStore();
    const save = vi.spyOn(store, "save");
    for (const lineRange of ["", "1,,3", "3-2", "0", "1-x"]) {
      const result = await toolSaveExtract(makeCtx(store), "src/a.ts", lineRange, "snippet");
      expect(result.ok).toBe(false);
    }
    expect(save).not.toHaveBeenCalled();
  });
});
