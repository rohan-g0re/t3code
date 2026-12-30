import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  FILE_BOARD_MAX_BYTES,
  parseFileBoard,
  serializeFileBoard,
  type FileBoardDocument,
} from "./fileBoard.logic";
import {
  FILE_BOARD_PARSE_RETRY_ATTEMPTS,
  FILE_BOARD_PARSE_RETRY_DELAY_MS,
  fileBoardScopeKey,
  loadFileBoard,
  mutateFileBoard,
  readFileBoardScope,
  resetFileBoardStore,
  resolveFileBoardView,
  type FileBoardIO,
  type FileBoardReadResult,
  type FileBoardReadSnapshot,
} from "./fileBoardStore";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeFileJson(
  cards: ReadonlyArray<Record<string, unknown>>,
  extra: Record<string, unknown> = {},
): string {
  return `${JSON.stringify({ version: 1, nextId: cards.length + 1, ...extra, cards }, null, 2)}\n`;
}

function makeDiskIO(initial: string | null, extra: Partial<FileBoardIO> = {}) {
  let disk: string | null = initial;
  const writes: string[] = [];
  const sleeps: number[] = [];
  let clockTick = 0;

  const io: FileBoardIO = {
    read: async () =>
      disk === null
        ? { ok: true, file: { contents: "", truncated: false, exists: false } }
        : { ok: true, file: { contents: disk, truncated: false, exists: true } },
    write: async (contents) => {
      disk = contents;
      writes.push(contents);
      return { ok: true };
    },
    now: () => {
      clockTick += 1;
      return `2026-12-30T10:00:0${clockTick}.000Z`;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...extra,
  };

  return {
    io,
    getDisk: () => disk,
    setDisk: (next: string | null) => {
      disk = next;
    },
    writes,
    sleeps,
  };
}

describe("fileBoardStore", () => {
  afterEach(() => {
    resetFileBoardStore();
  });

  it("Point 1: reads freshest disk contents before every change instead of mutating what is on screen", async () => {
    const scope = fileBoardScopeKey("env-1", "/repo");
    const disk = makeDiskIO(makeFileJson([{ id: 1, title: "Initial", column: "todo" }]));

    await loadFileBoard(scope, disk.io, { mode: "initial" });
    expect(readFileBoardScope(scope).document?.cards.map((c) => c.id)).toEqual([1]);

    // An external agent adds card #2 directly on disk without this window knowing yet.
    disk.setDisk(
      makeFileJson(
        [
          { id: 1, title: "Initial", column: "todo" },
          { id: 2, title: "Added by agent", column: "doing" },
        ],
        { nextId: 3 },
      ),
    );

    const err = await mutateFileBoard(
      scope,
      { kind: "add", title: "Added in UI", column: "backlog" },
      disk.io,
    );
    expect(err).toBeNull();

    const parsed = parseFileBoard(disk.getDisk());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.document.cards.map((c) => ({ id: c.id, title: c.title }))).toEqual([
      { id: 1, title: "Initial" },
      { id: 2, title: "Added by agent" },
      { id: 3, title: "Added in UI" },
    ]);
    // Store already reflects the written document before the promise resolved.
    expect(readFileBoardScope(scope).document?.cards.map((c) => c.id)).toEqual([1, 2, 3]);
  });

  it("Point 2: settles a stale read in flight before refreshing, so executeAtomQuery never returns stale contents", async () => {
    const scope = fileBoardScopeKey("env-1", "/repo-inflight");
    const staleDeferred = createDeferred<FileBoardReadSnapshot>();
    let disk = makeFileJson(
      [
        { id: 1, title: "Old card", column: "todo" },
        { id: 2, title: "Written while stale read was in flight", column: "doing" },
      ],
      { nextId: 3 },
    );

    let readCount = 0;
    const atom = Atom.make(
      Effect.suspend(() => {
        readCount += 1;
        if (readCount === 1) {
          return Effect.promise(() => staleDeferred.promise);
        }
        return Effect.succeed<FileBoardReadSnapshot>({
          contents: disk,
          truncated: false,
          exists: true,
        });
      }),
    );

    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    try {
      // Read #1 is now in flight (waiting === true) and will return STALE contents (only card #1).
      expect(readCount).toBe(1);
      expect(registry.get(atom).waiting).toBe(true);

      const io: FileBoardIO = {
        read: async ({ refresh }) => {
          const result = await executeAtomQuery(registry, atom, {
            refresh,
            reportFailure: false,
          });
          if (result._tag === "Failure") return { ok: false, message: "read failed" };
          return { ok: true, file: result.value };
        },
        write: async (contents) => {
          disk = contents;
          return { ok: true };
        },
        now: () => "2026-12-30T12:00:00.000Z",
        sleep: async () => {},
      };

      const mutationPromise = mutateFileBoard(
        scope,
        { kind: "add", title: "New card", column: "review" },
        io,
      );

      // Resolve the stale in-flight read with only card #1.
      staleDeferred.resolve({
        contents: makeFileJson([{ id: 1, title: "Old card", column: "todo" }], { nextId: 2 }),
        truncated: false,
        exists: true,
      });

      const err = await mutationPromise;
      expect(err).toBeNull();
      // Read #1 settled, then read #2 ran fresh and saw card #2.
      expect(readCount).toBe(2);

      const finalDoc = parseFileBoard(disk);
      expect(finalDoc.ok).toBe(true);
      if (!finalDoc.ok) return;
      expect(finalDoc.document.cards.map((c) => c.id)).toEqual([1, 2, 3]);
    } finally {
      unmount();
    }
  });

  it("Point 3: serializes concurrent changes so both survive, and a failed change does not block the next", async () => {
    const scope = fileBoardScopeKey("env-1", "/repo-queue");
    let disk = makeFileJson([{ id: 1, title: "Existing", column: "todo" }], { nextId: 2 });
    const firstWriteGate = createDeferred<void>();
    let writeCount = 0;

    const io: FileBoardIO = {
      read: async () => ({
        ok: true,
        file: { contents: disk, truncated: false, exists: true },
      }),
      write: async (contents) => {
        writeCount += 1;
        if (writeCount === 1) {
          await firstWriteGate.promise;
        }
        disk = contents;
        return { ok: true };
      },
      now: () => "2026-12-30T12:00:00.000Z",
      sleep: async () => {},
    };

    // Start two adds and one doomed move (missing card) concurrently.
    const addA = mutateFileBoard(scope, { kind: "add", title: "Card A", column: "todo" }, io);
    const failMove = mutateFileBoard(scope, { kind: "move", id: 999, column: "done" }, io);
    const addB = mutateFileBoard(scope, { kind: "add", title: "Card B", column: "doing" }, io);

    firstWriteGate.resolve();
    const [errA, errFail, errB] = await Promise.all([addA, failMove, addB]);

    expect(errA).toBeNull();
    expect(errFail).toBe("This card no longer exists.");
    expect(errB).toBeNull();

    const parsed = parseFileBoard(disk);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.document.cards.map((c) => ({ id: c.id, title: c.title }))).toEqual([
      { id: 1, title: "Existing" },
      { id: 2, title: "Card A" },
      { id: 3, title: "Card B" },
    ]);
  });

  it("Point 3: a throwing write does not stall subsequent queued changes", async () => {
    const scope = fileBoardScopeKey("env-1", "/repo-throw");
    const disk = makeDiskIO(makeFileJson([], { nextId: 1 }));
    let calls = 0;
    const flakyIO: FileBoardIO = {
      ...disk.io,
      write: async (contents) => {
        calls += 1;
        if (calls === 1) throw new Error("Disk busy");
        return disk.io.write(contents);
      },
    };

    const first = mutateFileBoard(scope, { kind: "add", title: "Fails", column: "todo" }, flakyIO);
    const second = mutateFileBoard(
      scope,
      { kind: "add", title: "Succeeds", column: "todo" },
      flakyIO,
    );

    expect(await first).toBe("Disk busy");
    expect(await second).toBeNull();
    expect(readFileBoardScope(scope).document?.cards.map((c) => c.title)).toEqual(["Succeeds"]);
  });

  it("Point 4: retries half-written JSON up to 3 times 150ms apart and never flashes an error over the last good board", async () => {
    const scope = fileBoardScopeKey("env-1", "/repo-half");
    const initialJson = makeFileJson([{ id: 1, title: "Good card", column: "todo" }], {
      nextId: 2,
    });
    const updatedJson = makeFileJson(
      [
        { id: 1, title: "Good card", column: "doing" },
        { id: 2, title: "Finished write", column: "todo" },
      ],
      { nextId: 3 },
    );

    const disk = makeDiskIO(initialJson);
    await loadFileBoard(scope, disk.io, { mode: "initial" });
    expect(resolveFileBoardView(readFileBoardScope(scope))).toEqual({
      status: "ready",
      message: null,
    });

    // Simulate two half-written reads followed by a complete read on try 3.
    let refreshReads = 0;
    const observedStatusesDuringRetry: string[] = [];
    const sleeps: number[] = [];
    const halfWrittenIO: FileBoardIO = {
      read: async ({ refresh }) => {
        if (!refresh) return { ok: true, file: { contents: initialJson, truncated: false } };
        refreshReads += 1;
        if (refreshReads <= 2) {
          return {
            ok: true,
            file: { contents: '{"version": 1, "cards": [{"id": 1', truncated: false },
          };
        }
        return { ok: true, file: { contents: updatedJson, truncated: false } };
      },
      write: disk.io.write,
      sleep: async (ms) => {
        sleeps.push(ms);
        observedStatusesDuringRetry.push(resolveFileBoardView(readFileBoardScope(scope)).status);
      },
    };

    await loadFileBoard(scope, halfWrittenIO, { mode: "background" });

    expect(refreshReads).toBe(FILE_BOARD_PARSE_RETRY_ATTEMPTS);
    expect(sleeps).toEqual([FILE_BOARD_PARSE_RETRY_DELAY_MS, FILE_BOARD_PARSE_RETRY_DELAY_MS]);
    // Never flashed "error" while re-reading!
    expect(observedStatusesDuringRetry).toEqual(["ready", "ready"]);
    expect(resolveFileBoardView(readFileBoardScope(scope))).toEqual({
      status: "ready",
      message: null,
    });
    expect(readFileBoardScope(scope).document?.cards.map((c) => c.id)).toEqual([1, 2]);
  });

  it("Point 4: a mutation also recovers when a half-written file finishes before try 3", async () => {
    const scope = fileBoardScopeKey("env-1", "/repo-half-mutate");
    let disk = makeFileJson([{ id: 1, title: "Card 1", column: "todo" }], { nextId: 2 });
    let refreshReads = 0;
    const sleeps: number[] = [];

    const io: FileBoardIO = {
      read: async ({ refresh }) => {
        if (!refresh) return { ok: true, file: { contents: disk, truncated: false } };
        refreshReads += 1;
        if (refreshReads === 1) {
          return { ok: true, file: { contents: '{"version": 1, "cards": [', truncated: false } };
        }
        return { ok: true, file: { contents: disk, truncated: false } };
      },
      write: async (contents) => {
        disk = contents;
        return { ok: true };
      },
      now: () => "2026-12-30T12:00:00.000Z",
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    };

    const err = await mutateFileBoard(
      scope,
      { kind: "add", title: "Recovered", column: "doing" },
      io,
    );
    expect(err).toBeNull();
    expect(refreshReads).toBe(2);
    expect(sleeps).toEqual([FILE_BOARD_PARSE_RETRY_DELAY_MS]);
    expect(readFileBoardScope(scope).document?.cards.map((c) => c.title)).toEqual([
      "Card 1",
      "Recovered",
    ]);
  });

  it("Point 4: a file emptied by another writer is read again before a card is added", async () => {
    const scope = fileBoardScopeKey("env-1", "/repo-emptied");
    const full = makeFileJson([{ id: 1, title: "Existing", column: "todo" }]);
    const disk = makeDiskIO("", {
      sleep: async () => {
        disk.setDisk(full);
      },
    });

    const error = await mutateFileBoard(
      scope,
      { kind: "add", title: "New", column: "backlog" },
      disk.io,
    );

    expect(error).toBeNull();
    const parsed = parseFileBoard(disk.getDisk());
    expect(parsed.ok && parsed.document.cards.map((card) => card.title)).toEqual([
      "Existing",
      "New",
    ]);
  });

  it("treats a file that stays empty as an empty board", async () => {
    const scope = fileBoardScopeKey("env-1", "/repo-empty");
    const disk = makeDiskIO("");
    await loadFileBoard(scope, disk.io, { mode: "initial" });
    expect(readFileBoardScope(scope).document?.cards).toEqual([]);
    expect(readFileBoardScope(scope).error).toBeNull();
  });

  it("Point 5: never writes when file is invalid, truncated, readOnly, unreadable, or exceeds 1,000,000 bytes", async () => {
    const write = vi.fn<FileBoardIO["write"]>(async () => ({ ok: true }));
    const noopSleep = async () => {};

    // Invalid file (fails all 3 tries)
    const invalidScope = fileBoardScopeKey("env-1", "/invalid");
    const invalidErr = await mutateFileBoard(
      invalidScope,
      { kind: "add", title: "Card", column: "todo" },
      {
        read: async () => ({
          ok: true,
          file: { contents: "{broken", truncated: false, exists: true },
        }),
        write,
        sleep: noopSleep,
      },
    );
    expect(invalidErr).toMatch(/JSON/i);
    expect(write).not.toHaveBeenCalled();
    expect(resolveFileBoardView(readFileBoardScope(invalidScope)).status).toBe("error");

    // Truncated file
    const truncatedScope = fileBoardScopeKey("env-1", "/truncated");
    const truncatedErr = await mutateFileBoard(
      truncatedScope,
      { kind: "add", title: "Card", column: "todo" },
      {
        read: async () => ({
          ok: true,
          file: { contents: makeFileJson([]), truncated: true, exists: true },
        }),
        write,
        sleep: noopSleep,
      },
    );
    expect(truncatedErr).toMatch(/1 MB/i);
    expect(write).not.toHaveBeenCalled();
    expect(resolveFileBoardView(readFileBoardScope(truncatedScope)).status).toBe("error");

    // Read-only file
    const readOnlyScope = fileBoardScopeKey("env-1", "/readonly");
    const readOnlyErr = await mutateFileBoard(
      readOnlyScope,
      { kind: "add", title: "Card", column: "todo" },
      {
        read: async () => ({
          ok: true,
          file: { contents: makeFileJson([]), truncated: false, exists: true, readOnly: true },
        }),
        write,
        sleep: noopSleep,
      },
    );
    expect(readOnlyErr).toMatch(/read-only/i);
    expect(write).not.toHaveBeenCalled();
    expect(readFileBoardScope(readOnlyScope).readOnly).toBe(true);

    // Read failure
    const failedReadScope = fileBoardScopeKey("env-1", "/failed-read");
    const readErr = await mutateFileBoard(
      failedReadScope,
      { kind: "add", title: "Card", column: "todo" },
      {
        read: async (): Promise<FileBoardReadResult> => ({
          ok: false,
          message: "Permission denied",
        }),
        write,
        sleep: noopSleep,
      },
    );
    expect(readErr).toBe("Permission denied");
    expect(write).not.toHaveBeenCalled();

    // Size > 1,000,000 UTF-8 bytes after change (test multi-byte UTF-8 too)
    const oversizedScope = fileBoardScopeKey("env-1", "/oversized");
    const bigNotes = "😀".repeat(Math.ceil(FILE_BOARD_MAX_BYTES / 4) + 10);
    const sizeErr = await mutateFileBoard(
      oversizedScope,
      { kind: "add", title: "Too big", notes: bigNotes, column: "todo" },
      {
        read: async () => ({
          ok: true,
          file: { contents: "", truncated: false, exists: false },
        }),
        write,
        sleep: noopSleep,
      },
    );
    expect(sizeErr).toMatch(/1 MB/i);
    expect(write).not.toHaveBeenCalled();
  });

  it("Point 6: moving, editing, or removing a gone card returns exact error and writes nothing", async () => {
    const scope = fileBoardScopeKey("env-1", "/repo-gone");
    const write = vi.fn<FileBoardIO["write"]>(async () => ({ ok: true }));
    const io: FileBoardIO = {
      read: async () => ({
        ok: true,
        file: {
          contents: makeFileJson([{ id: 1, title: "Remaining", column: "todo" }], { nextId: 3 }),
          truncated: false,
          exists: true,
        },
      }),
      write,
      sleep: async () => {},
    };

    expect(await mutateFileBoard(scope, { kind: "move", id: 2, column: "doing" }, io)).toBe(
      "This card no longer exists.",
    );
    expect(await mutateFileBoard(scope, { kind: "edit", id: 2, title: "X" }, io)).toBe(
      "This card no longer exists.",
    );
    expect(await mutateFileBoard(scope, { kind: "remove", id: 2 }, io)).toBe(
      "This card no longer exists.",
    );
    expect(write).not.toHaveBeenCalled();
  });

  it("Point 7: edit keeps a column moved elsewhere on disk meanwhile", async () => {
    const scope = fileBoardScopeKey("env-1", "/repo-edit-merge");
    const disk = makeDiskIO(
      makeFileJson([{ id: 1, title: "Fix bug", notes: "Old", column: "todo" }], { nextId: 2 }),
    );
    await loadFileBoard(scope, disk.io, { mode: "initial" });

    // Elsewhere, someone moves card #1 from todo to review.
    disk.setDisk(
      makeFileJson([{ id: 1, title: "Fix bug", notes: "Old", column: "review" }], { nextId: 2 }),
    );

    const err = await mutateFileBoard(
      scope,
      { kind: "edit", id: 1, notes: "Updated from dialog" },
      disk.io,
    );
    expect(err).toBeNull();

    const parsed = parseFileBoard(disk.getDisk());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.document.cards[0]).toMatchObject({
      id: 1,
      title: "Fix bug",
      notes: "Updated from dialog",
      column: "review",
    });
  });

  it("shows optimistic move immediately, reverts on failure, and shows new state before promise resolves on success", async () => {
    const scope = fileBoardScopeKey("env-1", "/repo-optimistic");
    const disk = makeDiskIO(
      makeFileJson([{ id: 1, title: "Task", column: "todo" }], { nextId: 2 }),
    );
    await loadFileBoard(scope, disk.io, { mode: "initial" });

    // 1. In-flight move shows in target column immediately, then updates document before promise resolves.
    const writeGate = createDeferred<void>();
    const gatedIO: FileBoardIO = {
      ...disk.io,
      write: async (contents) => {
        await writeGate.promise;
        return disk.io.write(contents);
      },
    };

    const movePromise = mutateFileBoard(scope, { kind: "move", id: 1, column: "doing" }, gatedIO);
    expect(readFileBoardScope(scope).moving.get(1)).toBe("doing");

    writeGate.resolve();
    const err = await movePromise;
    expect(err).toBeNull();
    expect(readFileBoardScope(scope).moving.has(1)).toBe(false);
    expect(readFileBoardScope(scope).document?.cards[0]?.column).toBe("doing");

    // 2. Failed move reverts optimistic state back to old column.
    const failGate = createDeferred<void>();
    const failingIO: FileBoardIO = {
      ...disk.io,
      write: async () => {
        await failGate.promise;
        return { ok: false, message: "Disk full" };
      },
    };

    const failPromise = mutateFileBoard(scope, { kind: "move", id: 1, column: "done" }, failingIO);
    expect(readFileBoardScope(scope).moving.get(1)).toBe("done");

    failGate.resolve();
    expect(await failPromise).toBe("Disk full");
    expect(readFileBoardScope(scope).moving.has(1)).toBe(false);
    expect(readFileBoardScope(scope).document?.cards[0]?.column).toBe("doing");
  });

  it("treats missing file (exists: false) as empty board without writing, and creates it on first add", async () => {
    const scope = fileBoardScopeKey("env-1", "/repo-missing");
    const disk = makeDiskIO(null);

    await loadFileBoard(scope, disk.io, { mode: "initial" });
    expect(resolveFileBoardView(readFileBoardScope(scope))).toEqual({
      status: "ready",
      message: null,
    });
    expect(readFileBoardScope(scope).document?.cards).toEqual([]);
    expect(disk.writes).toHaveLength(0);

    const err = await mutateFileBoard(
      scope,
      { kind: "add", title: "First card", column: "backlog" },
      disk.io,
    );
    expect(err).toBeNull();
    expect(disk.writes).toHaveLength(1);
    const parsed = parseFileBoard(disk.getDisk());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.document.cards.map((c) => c.title)).toEqual(["First card"]);
  });

  it("prevents a stale background load from overwriting a newer mutation", async () => {
    const scope = fileBoardScopeKey("env-1", "/repo-stale-bg");
    const initialJson = makeFileJson([{ id: 1, title: "Card 1", column: "todo" }], { nextId: 2 });
    const disk = makeDiskIO(initialJson);
    await loadFileBoard(scope, disk.io, { mode: "initial" });

    const bgDeferred = createDeferred<FileBoardReadResult>();
    const bgIO: FileBoardIO = {
      ...disk.io,
      read: () => bgDeferred.promise,
    };

    const bgLoad = loadFileBoard(scope, bgIO, { mode: "background" });

    // Mutation completes while the background poll is still pending.
    const err = await mutateFileBoard(
      scope,
      { kind: "add", title: "Card 2", column: "doing" },
      disk.io,
    );
    expect(err).toBeNull();
    expect(readFileBoardScope(scope).document?.cards.map((c) => c.id)).toEqual([1, 2]);

    // Now the stale background read resolves with only card #1.
    bgDeferred.resolve({
      ok: true,
      file: { contents: initialJson, truncated: false, exists: true },
    });
    await bgLoad;

    // Newer state is untouched.
    const doc = readFileBoardScope(scope).document as FileBoardDocument;
    expect(doc.cards.map((c) => c.id)).toEqual([1, 2]);
    expect(serializeFileBoard(doc)).toBe(disk.getDisk());
  });
});
