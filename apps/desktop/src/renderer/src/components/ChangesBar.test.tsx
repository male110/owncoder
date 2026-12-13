import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { ChangeFileDto } from "../../../preload/index";
import { ChangesBar } from "./ChangesBar";

const hooks = vi.hoisted(() => ({
  open: false,
  effects: [] as (() => void)[],
}));

vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: () => [hooks.open, (next: boolean | ((open: boolean) => boolean)) => {
    hooks.open = typeof next === "function" ? next(hooks.open) : next;
  }],
  useMemo: <T,>(compute: () => T) => compute(),
  useEffect: (effect: () => void) => hooks.effects.push(effect),
}));

vi.mock("../i18n", () => ({ useI18n: () => ({ t: (text: string) => text }) }));

it("回合结束刷新变更时保持收起，仍可手动展开", () => {
  const file: ChangeFileDto = { path: "src/a.ts", kind: "modified", before: "old", after: "new", preview: "" };
  const noop = () => {};
  const render = (sending: boolean, changes = [file]) => {
    const bar = ChangesBar({ changes, sending, onKeepAll: noop, onUndoAll: noop, onKeepFile: noop, onUndoFile: noop });
    hooks.effects.splice(0).forEach((effect) => effect());
    return bar;
  };
  const toggle = (bar: ReturnType<typeof render>) => {
    const [header] = bar?.props.children;
    const [button] = header.props.children;
    expect(button.props.className).toBe("review-bar-toggle");
    button.props.onClick();
  };
  const list = "class=\"changes-list\"";

  const idle = render(false);
  expect(renderToStaticMarkup(idle)).not.toContain(list);
  toggle(idle);
  expect(renderToStaticMarkup(render(false))).toContain(list);

  render(true);
  expect(renderToStaticMarkup(render(false))).not.toContain(list);
  const refreshed = render(false, [{ ...file, path: "src/b.ts" }]);
  expect(renderToStaticMarkup(refreshed)).not.toContain(list);
  toggle(refreshed);
  expect(renderToStaticMarkup(render(false, [{ ...file, path: "src/b.ts" }]))).toContain("b.ts");
});
