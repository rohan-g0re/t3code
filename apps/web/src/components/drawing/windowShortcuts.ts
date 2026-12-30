const PLAIN = new Set(["b", "j", "n", "p", "t", "w"]);
const WITH_ALT = new Set(["b", "e"]);

/** Shortcuts for T3 Code's window and panels that mean nothing to Excalidraw. */
export function isWindowShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
): boolean {
  const key = event.key.toLowerCase();
  if (key === "f6") return true;
  if (key === "tab") return event.ctrlKey;
  if (!event.ctrlKey && !event.metaKey) return false;
  if (event.altKey) return !event.shiftKey && WITH_ALT.has(key);
  if (event.shiftKey) return key === "t";
  return PLAIN.has(key);
}

/** Sends the key to `to` in place of the canvas, which T3 Code's shortcuts leave alone. */
export function passWindowShortcut(event: KeyboardEvent, to: Element): void {
  if (!isWindowShortcut(event)) return;
  event.stopPropagation();
  const copy = new KeyboardEvent("keydown", {
    key: event.key,
    code: event.code,
    keyCode: event.keyCode,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey,
    repeat: event.repeat,
    bubbles: true,
    cancelable: true,
  });
  if (!to.dispatchEvent(copy)) event.preventDefault();
}
