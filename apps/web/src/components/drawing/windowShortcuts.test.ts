import { describe, expect, it } from "vite-plus/test";

import { isWindowShortcut } from "./windowShortcuts";

const press = (key: string, ...modifiers: Array<"ctrl" | "alt" | "shift" | "meta">) => ({
  key,
  ctrlKey: modifiers.includes("ctrl"),
  altKey: modifiers.includes("alt"),
  shiftKey: modifiers.includes("shift"),
  metaKey: modifiers.includes("meta"),
});

describe("isWindowShortcut", () => {
  it("lets T3 Code have its panel and window shortcuts", () => {
    for (const event of [
      press("F6"),
      press("w", "ctrl"),
      press("b", "meta"),
      press("B", "ctrl", "alt"),
      press("T", "ctrl", "shift"),
      press("Tab", "ctrl"),
    ])
      expect(isWindowShortcut(event)).toBe(true);
  });

  it("leaves drawing keys to the canvas", () => {
    for (const event of [
      press("r"),
      press("t"),
      press("Tab"),
      press("Escape"),
      press("z", "ctrl"),
      press("d", "ctrl"),
      press("k", "ctrl"),
      press("[", "ctrl"),
      press("E", "ctrl", "shift"),
    ])
      expect(isWindowShortcut(event)).toBe(false);
  });
});
