import { afterEach, expect, it, vi } from "vitest";
import { useAttachments } from "./useAttachments";

const slots: unknown[] = [];
const refs: Array<{ current: unknown }> = [];
let cursor = 0;
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState(initial: unknown) {
    const index = cursor++;
    if (index >= slots.length) slots.push(typeof initial === "function" ? initial() : initial);
    return [slots[index], (update: unknown) => {
      slots[index] = typeof update === "function" ? update(slots[index]) : update;
    }];
  },
  useRef(initial: unknown) {
    const index = cursor++;
    if (!refs[index]) refs[index] = { current: initial };
    return refs[index];
  },
  useCallback: (fn: unknown) => fn,
  useMemo: (fn: () => unknown) => fn(),
  useEffect: () => {},
}));

function render(key = "A") {
  cursor = 0;
  return useAttachments([], [], key);
}

function select(key = "A") {
  const target = { files: [new File(["test"], "a.png", { type: "image/png" })], value: "" };
  render(key).onFileSelected({ target, currentTarget: target } as unknown as React.ChangeEvent<HTMLInputElement>);
}

afterEach(() => {
  slots.length = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("失败后原位重试，连续点击只处理一次，再失败仍可重试", async () => {
  const uploadFile = vi.fn().mockRejectedValueOnce(new Error("失败")).mockRejectedValueOnce(new Error("再次失败"))
    .mockResolvedValue({ ok: true, result: { url: "https://example.org/a.png", name: "a.png", size: 4, provider: "uguu" } });
  vi.stubGlobal("window", { owncoder: { uploadFile, cancelUpload: vi.fn() } });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
  select();
  await vi.waitFor(() => expect(render().attachments[0]?.status).toBe("error"));
  const { retryUpload, attachments: [failed] } = render();
  const first = retryUpload(failed);
  expect(render().attachments.map(item => item.status)).toEqual(["uploading"]);
  await Promise.all([first, retryUpload(failed)]);
  expect(uploadFile).toHaveBeenCalledTimes(2);
  expect(render().attachments).toMatchObject([{ id: failed.id, status: "error" }]);
  await retryUpload(render().attachments[0]);
  expect(render().attachments).toMatchObject([{ id: failed.id, status: "success" }]);
  await retryUpload(render().attachments[0]);
  expect(uploadFile).toHaveBeenCalledTimes(3);
});

it("移除后上传完成不恢复附件", async () => {
  const uploadFile = vi.fn().mockResolvedValue({ ok: true, result: { url: "https://example.org/a.png", name: "a.png", size: 4, provider: "uguu" } });
  vi.stubGlobal("window", { owncoder: { uploadFile, cancelUpload: vi.fn() } });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
  select();
  render().removeAttachment(render().attachments[0]);
  await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledOnce());
  expect(render().attachments).toEqual([]);
});


it("上传中切换会话，发送与清理只使用当前草稿", async () => {
  let finish!: (result: { ok: true; result: { url: string; name: string; size: number; provider: string } }) => void;
  const pending = new Promise<{ ok: true; result: { url: string; name: string; size: number; provider: string } }>((resolve) => { finish = resolve; });
  const uploadFile = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ ok: true, result: { url: "https://example.org/b.png", name: "b.png", size: 4, provider: "uguu" } });
  vi.stubGlobal("window", { owncoder: { uploadFile, cancelUpload: vi.fn() } });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
  select();
  expect(render().uploadStatus).toBe("uploading");
  render().setPreviewUrl("blob:test");
  expect(render("B").previewUrl).toBeNull();
  expect(render("B").attachments).toEqual([]);
  select("B");
  await vi.waitFor(() => expect(render("B").uploadStatus).toBe("success"));
  finish({ ok: true, result: { url: "https://example.org/a.png", name: "a.png", size: 4, provider: "uguu" } });
  await pending;
  const b = render("B");
  expect(b.attachments.map((item) => item.result?.url)).toEqual(["https://example.org/b.png"]);
  b.clearAttachments();
  expect(render("B").attachments).toEqual([]);
  expect(render().attachments.map((item) => item.result?.url)).toEqual(["https://example.org/a.png"]);
});

it("移除上传中的图片后，异步失败不恢复附件", async () => {
  const uploadFile = vi.fn().mockRejectedValue(new Error("失败"));
  vi.stubGlobal("window", { owncoder: { uploadFile, cancelUpload: vi.fn() } });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
  select();
  const a = render();
  a.removeAttachment(a.attachments[0]);
  await Promise.resolve();
  expect(render().attachments).toEqual([]);
  expect(render("B").attachments).toEqual([]);
});
