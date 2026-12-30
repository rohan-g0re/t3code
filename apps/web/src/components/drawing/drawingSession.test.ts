import { mSource } from "gt-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  DrawingSession,
  POLL_MS,
  SAVE_DELAY_MS,
  getDrawingSession,
  retainDrawingSession,
  type DrawingCodec,
  type DrawingScene,
} from "./drawingSession";

interface El {
  id: string;
  type: string;
  version: number;
  versionNonce: number;
  isDeleted: boolean;
}
const el = (id: string, version = 1): El => ({
  id,
  type: "rectangle",
  version,
  versionNonce: version,
  isDeleted: false,
});
const text = (...elements: El[]) => JSON.stringify({ elements, appState: {}, files: {} });
const codec: DrawingCodec<El> = {
  restore: (file) => ({ elements: file.elements as unknown as El[], appState: {}, files: {} }),
  serialize: (scene) =>
    JSON.stringify({ ...scene, elements: scene.elements.filter((e) => !e.isDeleted) }),
};
const scene = (...elements: El[]): DrawingScene<El> => ({ elements, appState: {}, files: {} });

function makeDisk(contents: string | null) {
  const disk = { contents, writes: 0, failWrites: false, onSleep: () => undefined as void };
  const session = new DrawingSession<El>(
    {
      read: async () => ({
        ok: true,
        file: { contents: disk.contents ?? "", truncated: false, exists: disk.contents !== null },
      }),
      write: async (next) => {
        if (disk.failWrites) return { ok: false, message: "No space" };
        disk.contents = next;
        disk.writes++;
        return { ok: true };
      },
      sleep: async () => disk.onSleep(),
      resolve: mSource,
    },
    codec,
  );
  const ids = () => (JSON.parse(disk.contents!) as { elements: El[] }).elements.map((e) => e.id);
  return { disk, session, ids };
}

describe("DrawingSession", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("creates the file with the first change, not by opening", async () => {
    const { disk, session, ids } = makeDisk(null);
    await session.sync();
    expect(session.state.status).toBe("ready");
    session.changed(scene());
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS * 2);
    expect(disk.contents).toBeNull();

    session.changed(scene(el("a")));
    expect(session.state.saving).toBe("pending");
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS);
    expect(ids()).toEqual(["a"]);
    expect(session.state.saving).toBe("saved");
  });

  it("does not rewrite a file that was only opened", async () => {
    const { disk, session } = makeDisk(text(el("a")));
    await session.sync();
    session.changed(scene(el("a")));
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS * 2);
    expect(disk.writes).toBe(0);
  });

  it("joins an outside addition with an unsaved one", async () => {
    const { disk, session, ids } = makeDisk(text(el("a")));
    await session.sync();
    const applied: string[][] = [];
    session.attach({
      isBusy: () => false,
      apply: (next) => void applied.push(next.elements.map((e) => e.id)),
    });
    session.changed(scene(el("a"), el("mine")));
    disk.contents = text(el("a"), el("agent"));
    await session.sync();
    expect(ids()).toEqual(["a", "mine", "agent"]);
    expect(applied).toEqual([["a", "mine", "agent"]]);
    expect(session.isDirty()).toBe(false);
  });

  it("leaves the canvas alone in the middle of a stroke", async () => {
    const { disk, session, ids } = makeDisk(text(el("a")));
    await session.sync();
    let busy = true;
    const apply = vi.fn();
    session.attach({ isBusy: () => busy, apply });
    disk.contents = text(el("a"), el("agent"));
    session.changed(scene(el("a"), el("mine")));
    await session.sync();
    expect(apply).not.toHaveBeenCalled();
    expect(ids()).toEqual(["a", "agent"]);
    busy = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ids()).toEqual(["a", "mine", "agent"]);
  });

  it("never writes over a file it cannot read, and saves once it is repaired", async () => {
    const { disk, session, ids } = makeDisk(text(el("a")));
    await session.sync();
    disk.contents = "{ damaged";
    session.changed(scene(el("a"), el("mine")));
    await session.sync();
    expect(disk.contents).toBe("{ damaged");
    expect(session.state.saving).toBe("failed");
    disk.contents = text(el("a"));
    await session.sync();
    expect(ids()).toEqual(["a", "mine"]);
  });

  it("reads again when the file was caught empty in the middle of a write", async () => {
    const { disk, session } = makeDisk("");
    disk.onSleep = () => {
      disk.contents = text(el("a"));
    };
    await session.sync();
    expect(session.scene?.elements.map((e) => e.id)).toEqual(["a"]);
  });

  it("keeps the drawing when its file disappears, and writes it only when asked", async () => {
    const { disk, session, ids } = makeDisk(text(el("a")));
    await session.sync();
    disk.contents = null;
    session.changed(scene(el("a"), el("mine")));
    await session.sync();
    expect(disk.contents).toBeNull();
    expect(session.state.fileGone).toBe(true);
    await session.saveAgain();
    expect(ids()).toEqual(["a", "mine"]);
    expect(session.state).toMatchObject({ fileGone: false, saving: "saved" });
  });

  it("goes on saving by itself when a deleted file comes back", async () => {
    const { disk, session, ids } = makeDisk(text(el("a")));
    await session.sync();
    disk.contents = null;
    session.changed(scene(el("a"), el("mine")));
    await session.sync();
    disk.contents = text(el("a"));
    await session.sync();
    expect(session.state).toMatchObject({ fileGone: false, saving: "saved" });
    session.changed(scene(el("a"), el("mine"), el("more")));
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS + 100);
    expect(ids()).toEqual(["a", "mine", "more"]);
  });

  it("saves on closing, also when React held it twice", async () => {
    const { session, ids } = makeDisk(text());
    getDrawingSession("twice", () => session);
    await session.sync();
    retainDrawingSession("twice", session)();
    await vi.advanceTimersByTimeAsync(0);
    const release = retainDrawingSession("twice", session);
    session.changed(scene(el("a")));
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(ids()).toEqual(["a"]);
  });

  it("keeps work that cannot be saved after closing, without trying forever", async () => {
    const { disk, session } = makeDisk(text(el("a")));
    getDrawingSession("gone", () => session);
    await session.sync();
    const release = retainDrawingSession("gone", session);
    disk.contents = null;
    session.changed(scene(el("a"), el("mine")));
    await session.sync();
    release();
    await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    expect(vi.getTimerCount()).toBe(0);
    expect(getDrawingSession("gone", () => makeDisk(null).session)).toBe(session);
  });

  it("keeps a failed save as unsaved, and saves with the next try", async () => {
    const { disk, session, ids } = makeDisk(text());
    await session.sync();
    disk.failWrites = true;
    session.changed(scene(el("a")));
    await session.sync();
    expect(session.state).toMatchObject({ saving: "failed", message: "No space" });
    disk.failWrites = false;
    await session.sync();
    expect(ids()).toEqual(["a"]);
  });

  it("refuses a drawing the server could not hand out again", async () => {
    const { disk, session } = makeDisk(text(el("a")));
    await session.sync();
    session.changed(scene(el("a"), el("x".repeat(1_000_001))));
    await session.sync();
    expect(disk.writes).toBe(0);
    expect(session.state.message).toContain("over 1 MB");
  });
});
