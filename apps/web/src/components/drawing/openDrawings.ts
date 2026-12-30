const STORAGE_KEY = "t3code:open-drawings:v1";
const MAX_CHATS = 200;

function readAll(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

/** Which drawing a chat has open, so that it opens the same one next time. */
export function readOpenDrawing(chatKey: string): string | null {
  const path = readAll()[chatKey];
  return typeof path === "string" ? path : null;
}

export function rememberOpenDrawing(chatKey: string, path: string): void {
  const { [chatKey]: _previous, ...others } = readAll();
  const entries = [...Object.entries(others), [chatKey, path]].slice(-MAX_CHATS);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Only the choice is lost.
  }
}
