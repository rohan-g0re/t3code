import type { MessageResolver } from "~/i18n/messages";
import { msg } from "gt-react";

import type { FileBoardIO, FileBoardReadSnapshot } from "../board/fileBoardStore";
import {
  DRAWING_MAX_BYTES,
  EMPTY_BASE,
  canvasRevisions,
  fileRevisions,
  hasCanvasChanges,
  mergeDrawing,
  parseDrawing,
  type DrawingFile,
  type SceneElement,
  type SyncBase,
} from "./drawing.logic";

export const SAVE_DELAY_MS = 800;
export const POLL_MS = 5_000;
const BUSY_RETRY_MS = 1_500;
const READ_ATTEMPTS = 3;
const READ_RETRY_DELAY_MS = 150;

export interface DrawingScene<T extends SceneElement> {
  readonly elements: ReadonlyArray<T>;
  /** The few settings that belong to the drawing, such as its background. */
  readonly appState: Record<string, unknown>;
  readonly files: Record<string, unknown>;
}

/** The parts Excalidraw does, passed in so that syncing can be tested without a canvas. */
export interface DrawingCodec<T extends SceneElement> {
  readonly restore: (file: DrawingFile) => DrawingScene<T>;
  readonly serialize: (scene: DrawingScene<T>) => string;
  /** Makes heavy pictures smaller before they are written. */
  readonly prepareFiles?: (scene: DrawingScene<T>) => Promise<Record<string, unknown>>;
}

export interface DrawingCanvasHandle<T extends SceneElement> {
  /** True in the middle of a stroke, a drag or typing, when the canvas must not be replaced. */
  readonly isBusy: () => boolean;
  readonly apply: (scene: DrawingScene<T>) => void;
}

export interface DrawingSessionState {
  readonly status: "loading" | "ready" | "error";
  readonly saving: "saved" | "pending" | "failed";
  readonly message: string | null;
  /** The file was there and is gone, for example after changing the Git branch. */
  readonly fileGone: boolean;
  readonly readOnly: boolean;
}

type DiskRead =
  | { readonly kind: "missing" }
  | {
      readonly kind: "file";
      readonly contents: string;
      readonly file: DrawingFile;
      readonly readOnly: boolean;
    }
  | { readonly kind: "failed"; readonly message: string };

const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;

/**
 * Keeps one open canvas and one drawing file the same. Each panel has its own session, so two
 * drawings, projects or chats share nothing but the files themselves.
 */
export class DrawingSession<T extends SceneElement> {
  scene: DrawingScene<T> | null = null;
  state: DrawingSessionState = {
    status: "loading",
    saving: "saved",
    message: null,
    fileGone: false,
    readOnly: false,
  };

  private base: SyncBase = EMPTY_BASE;
  private baseContents: string | null = null;
  private baseAppState = "{}";
  private canvas: DrawingCanvasHandle<T> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | null = null;
  private again = false;
  private tooBig = false;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly io: FileBoardIO & { readonly resolve: MessageResolver },
    private readonly codec: DrawingCodec<T>,
  ) {}

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  readonly getState = () => this.state;

  attach(canvas: DrawingCanvasHandle<T>): () => void {
    this.canvas = canvas;
    return () => {
      if (this.canvas === canvas) this.canvas = null;
    };
  }

  /** Whether the canvas holds anything the file does not. */
  isDirty(): boolean {
    return (
      this.scene !== null &&
      (hasCanvasChanges(this.base, this.scene.elements) ||
        JSON.stringify(this.scene.appState) !== this.baseAppState)
    );
  }

  /** Unsaved work that no further try can save, only the user. */
  needsUser(): boolean {
    return this.state.readOnly || this.state.fileGone || this.tooBig;
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  changed(scene: DrawingScene<T>): void {
    if (this.state.status !== "ready") return;
    this.scene = scene;
    if (!this.isDirty() || this.state.readOnly || this.state.fileGone) return;
    if (this.state.saving === "saved") this.update({ saving: "pending" });
    if (this.timer === undefined) this.schedule(SAVE_DELAY_MS);
  }

  /** Reads the file, joins it with the canvas and writes what is new. One run at a time. */
  sync(): Promise<void> {
    this.stop();
    if (this.running !== null) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.run();
      } while (this.again);
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Writes the whole canvas to a file that was deleted meanwhile. */
  saveAgain(): Promise<void> {
    this.base = EMPTY_BASE;
    this.baseContents = null;
    this.baseAppState = "";
    this.update({ fileGone: false, message: null, saving: "pending" });
    return this.sync();
  }

  private schedule(delay: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.sync(), delay);
  }

  private update(patch: Partial<DrawingSessionState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private async read(): Promise<DiskRead> {
    const { io } = this;
    const sleep =
      io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let message = "";
    for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt++) {
      // A second try, because a writer empties the file before it fills it.
      if (attempt > 1) await sleep(READ_RETRY_DELAY_MS);
      let file: FileBoardReadSnapshot;
      try {
        // Let a read in flight finish, or the fresh one would join it and return the old file.
        await io.read({ refresh: false });
        const result = await io.read({ refresh: true });
        if (!result.ok) return { kind: "failed", message: result.message };
        file = result.file;
      } catch {
        return { kind: "failed", message: io.resolve(msg("Could not read the file.")) };
      }
      if (file.exists === false) return { kind: "missing" };
      if (file.truncated) {
        return {
          kind: "failed",
          message: io.resolve(msg("This drawing file is too large to open (over 1 MB).")),
        };
      }
      const readOnly = file.readOnly === true;
      const parsed = parseDrawing(file.contents, io.resolve);
      if (parsed.ok) return { kind: "file", contents: file.contents, file: parsed.file, readOnly };
      message = parsed.message;
    }
    return { kind: "failed", message };
  }

  private agree(contents: string, file: DrawingFile, scene: DrawingScene<T>) {
    this.baseContents = contents;
    this.base = {
      inFile: fileRevisions(file.elements),
      onCanvas: canvasRevisions(scene.elements),
    };
    this.baseAppState = JSON.stringify(scene.appState);
  }

  private async run(): Promise<void> {
    const disk = await this.read();

    if (disk.kind === "failed") {
      if (this.scene === null) this.update({ status: "error", message: disk.message });
      else {
        this.update({ message: disk.message, saving: this.isDirty() ? "failed" : "saved" });
      }
      return;
    }

    if (this.scene === null) {
      const file = disk.kind === "file" ? disk.file : { elements: [], appState: {}, files: {} };
      const scene = this.codec.restore(file);
      if (disk.kind === "file") this.agree(disk.contents, file, scene);
      else this.baseAppState = JSON.stringify(scene.appState);
      this.scene = scene;
      this.update({
        status: "ready",
        message: null,
        readOnly: disk.kind === "file" && disk.readOnly,
      });
      return;
    }

    if (disk.kind === "missing") {
      if (this.baseContents !== null) {
        this.update({ fileGone: true, message: null, saving: "failed" });
        return;
      }
    } else if (disk.contents !== this.baseContents) {
      if (this.canvas?.isBusy()) {
        this.schedule(BUSY_RETRY_MS);
        return;
      }
      const theirs = this.codec.restore(disk.file);
      const mine = this.scene;
      const ownAppState = JSON.stringify(mine.appState) !== this.baseAppState;
      const merged: DrawingScene<T> = {
        elements: mergeDrawing({
          base: this.base,
          canvas: mine.elements,
          file: theirs.elements,
          fileRevisions: fileRevisions(disk.file.elements),
        }),
        appState: ownAppState ? mine.appState : theirs.appState,
        files: { ...theirs.files, ...mine.files },
      };
      this.agree(disk.contents, disk.file, theirs);
      this.scene = merged;
      this.canvas?.apply(merged);
    }

    const readOnly = disk.kind === "file" && disk.readOnly;
    if (!this.isDirty() || readOnly) {
      this.update({ saving: "saved", message: null, fileGone: false, readOnly });
      return;
    }
    await this.write();
  }

  private async write(): Promise<void> {
    const { io, codec } = this;
    let files = this.scene!.files;
    try {
      files = (await codec.prepareFiles?.(this.scene!)) ?? files;
    } catch {
      // The picture goes in as it is.
    }
    // From here to the write nothing waits, so this is one moment of the canvas: Excalidraw
    // changes elements in place.
    const scene = this.scene!;
    const contents = codec.serialize({ ...scene, files: { ...scene.files, ...files } });
    this.tooBig = byteLength(contents) > DRAWING_MAX_BYTES;
    if (this.tooBig) {
      this.update({
        saving: "failed",
        message: io.resolve(
          msg("This drawing is over 1 MB and cannot be saved. Remove a picture from it."),
        ),
      });
      return;
    }
    const parsed = parseDrawing(contents, io.resolve);
    const revisions = canvasRevisions(scene.elements);
    const appState = JSON.stringify(scene.appState);
    let failure: string | null = null;
    try {
      const written = await io.write(contents);
      if (!written.ok) failure = written.message;
    } catch {
      failure = io.resolve(msg("Could not save the file."));
    }
    if (failure !== null || !parsed.ok) {
      this.update({ saving: "failed", message: failure });
      return;
    }
    this.base = { inFile: fileRevisions(parsed.file.elements), onCanvas: revisions };
    this.baseContents = contents;
    this.baseAppState = appState;
    if (this.isDirty()) {
      this.update({ saving: "pending", message: null, fileGone: false, readOnly: false });
      if (this.timer === undefined) this.schedule(SAVE_DELAY_MS);
    } else {
      this.update({ saving: "saved", message: null, fileGone: false, readOnly: false });
    }
  }
}

interface Entry {
  readonly session: DrawingSession<SceneElement>;
  users: number;
  retry: ReturnType<typeof setInterval> | undefined;
}

const entries = new Map<string, Entry>();

export function getDrawingSession<T extends SceneElement>(
  key: string,
  create: () => DrawingSession<T>,
): DrawingSession<T> {
  let entry = entries.get(key);
  if (entry === undefined) {
    entry = {
      session: create() as unknown as DrawingSession<SceneElement>,
      users: 0,
      retry: undefined,
    };
    entries.set(key, entry);
  }
  return entry.session as unknown as DrawingSession<T>;
}

/** Holds a session while its panel is open. Closing saves, and unsaved work is kept until it is. */
export function retainDrawingSession<T extends SceneElement>(
  key: string,
  session: DrawingSession<T>,
): () => void {
  // React may hold, let go and hold again, and letting go of a saved session forgets it.
  getDrawingSession(key, () => session);
  const entry = entries.get(key)!;
  entry.users++;
  clearInterval(entry.retry);
  entry.retry = undefined;
  return () => {
    entry.users--;
    const finish = async () => {
      const { session } = entry;
      if (session.isDirty() && !session.state.readOnly && !session.state.fileGone) {
        await session.sync();
      }
      if (entry.users > 0) return;
      if (session.isDirty() && !session.needsUser()) {
        entry.retry ??= setInterval(() => void finish(), POLL_MS);
        return;
      }
      clearInterval(entry.retry);
      entry.retry = undefined;
      // Kept for when the drawing is opened again.
      if (session.isDirty() && !session.state.readOnly) return;
      session.stop();
      if (entries.get(key) === entry) entries.delete(key);
    };
    void finish();
  };
}
