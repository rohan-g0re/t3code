import { mSource, msg } from "gt-react";
import { create } from "zustand";

import type { MessageResolver } from "~/i18n/messages";

import type { BoardColumnId } from "./board.logic";
import {
  FILE_BOARD_MAX_BYTES,
  applyFileBoardChange,
  parseFileBoard,
  serializeFileBoard,
  type FileBoardChange,
  type FileBoardDocument,
} from "./fileBoard.logic";

export const FILE_BOARD_PARSE_RETRY_ATTEMPTS = 3;
export const FILE_BOARD_PARSE_RETRY_DELAY_MS = 150;

export interface FileBoardReadSnapshot {
  readonly contents: string;
  readonly truncated: boolean;
  readonly exists?: boolean | undefined;
  readonly readOnly?: boolean | undefined;
}

export type FileBoardReadResult =
  | { readonly ok: true; readonly file: FileBoardReadSnapshot }
  | { readonly ok: false; readonly message: string };

export type FileBoardWriteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

export interface FileBoardIO {
  /**
   * Reads the board file. `refresh: false` settles any read in flight without starting a new one;
   * `refresh: true` requests a fresh read (which, like `executeAtomQuery`, may join an in-flight
   * read if one was not settled first).
   */
  readonly read: (options: { readonly refresh: boolean }) => Promise<FileBoardReadResult>;
  readonly write: (contents: string) => Promise<FileBoardWriteResult>;
  readonly now?: () => string;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly resolve?: MessageResolver;
}

export interface FileBoardScopeState {
  readonly document: FileBoardDocument | null;
  readonly readOnly: boolean;
  readonly loaded: boolean;
  readonly error: string | null;
  readonly moving: ReadonlyMap<number, BoardColumnId>;
}

const EMPTY_MOVING: ReadonlyMap<number, BoardColumnId> = new Map();

export const INITIAL_FILE_BOARD_SCOPE_STATE: FileBoardScopeState = {
  document: null,
  readOnly: false,
  loaded: false,
  error: null,
  moving: EMPTY_MOVING,
};

export function fileBoardScopeKey(environmentId: string, workspaceRoot: string): string {
  return `${environmentId}\u0000${workspaceRoot}`;
}

/**
 * Board state and mutation queues live outside React so queued edits finish after the panel
 * unmounts and transient half-written reads never flash an error over the last good board.
 */
export const useFileBoardStore = create<{
  readonly byScope: Readonly<Record<string, FileBoardScopeState>>;
}>(() => ({ byScope: {} }));

const mutationQueues = new Map<string, Promise<void>>();
const pendingMutationsByScope = new Map<string, number>();
const mutationGenerations = new Map<string, number>();
const loadGenerations = new Map<string, number>();
const inFlightLoads = new Map<string, Promise<void>>();
const latestMoveTokens = new Map<string, Map<number, number>>();
let nextMoveToken = 0;

const utf8Encoder = new TextEncoder();

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function defaultNow(): string {
  return new Date().toISOString();
}

function getMutationGeneration(scopeKey: string): number {
  return mutationGenerations.get(scopeKey) ?? 0;
}

function bumpMutationGeneration(scopeKey: string): number {
  const next = getMutationGeneration(scopeKey) + 1;
  mutationGenerations.set(scopeKey, next);
  return next;
}

function getLoadGeneration(scopeKey: string): number {
  return loadGenerations.get(scopeKey) ?? 0;
}

function bumpLoadGeneration(scopeKey: string): number {
  const next = getLoadGeneration(scopeKey) + 1;
  loadGenerations.set(scopeKey, next);
  return next;
}

export function readFileBoardScope(scopeKey: string): FileBoardScopeState {
  return useFileBoardStore.getState().byScope[scopeKey] ?? INITIAL_FILE_BOARD_SCOPE_STATE;
}

function updateFileBoardScope(
  scopeKey: string,
  change: (current: FileBoardScopeState) => FileBoardScopeState,
): void {
  useFileBoardStore.setState((state) => {
    const current = state.byScope[scopeKey] ?? INITIAL_FILE_BOARD_SCOPE_STATE;
    const next = change(current);
    if (next === current) return state;
    return { byScope: { ...state.byScope, [scopeKey]: next } };
  });
}

export function resolveFileBoardView(state: FileBoardScopeState): {
  readonly status: "loading" | "ready" | "error";
  readonly message: string | null;
} {
  if (!state.loaded) {
    return { status: "loading", message: null };
  }
  if (state.document === null) {
    return { status: "error", message: state.error };
  }
  return { status: "ready", message: state.error };
}

type ReadParsedOutcome =
  | { readonly ok: true; readonly document: FileBoardDocument; readonly readOnly: boolean }
  | {
      readonly ok: false;
      readonly kind: "read-error" | "invalid" | "truncated";
      readonly message: string;
    };

async function safeRead(
  io: FileBoardIO,
  options: { readonly refresh: boolean },
  resolve: MessageResolver,
): Promise<FileBoardReadResult> {
  try {
    return await io.read(options);
  } catch (error) {
    return {
      ok: false,
      message:
        error instanceof Error && error.message.length > 0
          ? error.message
          : resolve(msg("Could not read the board file.")),
    };
  }
}

async function safeWrite(
  io: FileBoardIO,
  contents: string,
  resolve: MessageResolver,
): Promise<FileBoardWriteResult> {
  try {
    return await io.write(contents);
  } catch (error) {
    return {
      ok: false,
      message:
        error instanceof Error && error.message.length > 0
          ? error.message
          : resolve(msg("Could not save the board file.")),
    };
  }
}

async function readAndParseFileBoard(
  io: FileBoardIO,
  options: { readonly settleInFlight: boolean },
): Promise<ReadParsedOutcome> {
  const resolve = io.resolve ?? mSource;
  const sleep = io.sleep ?? defaultSleep;
  let lastInvalidMessage = resolve(msg("The board file is not valid JSON."));

  for (let attempt = 1; attempt <= FILE_BOARD_PARSE_RETRY_ATTEMPTS; attempt++) {
    if (options.settleInFlight || attempt > 1) {
      // Settle any read already in flight so `refresh: true` starts a new read instead of joining it.
      await safeRead(io, { refresh: false }, resolve);
    }
    const readResult = await safeRead(io, { refresh: true }, resolve);
    if (!readResult.ok) {
      return { ok: false, kind: "read-error", message: readResult.message };
    }
    const { file } = readResult;
    if (file.truncated) {
      return {
        ok: false,
        kind: "truncated",
        message: resolve(msg("The board file is too large to load (over 1 MB).")),
      };
    }
    const contents = file.exists === false ? null : file.contents;
    // Writers empty the file before they fill it, so an empty one may be half written. Taking it
    // for an empty board at once would let the next added card replace all the others.
    if (contents?.trim().length === 0 && attempt < FILE_BOARD_PARSE_RETRY_ATTEMPTS) {
      await sleep(FILE_BOARD_PARSE_RETRY_DELAY_MS);
      continue;
    }
    const parsed = parseFileBoard(contents, resolve);
    if (parsed.ok) {
      return {
        ok: true,
        document: parsed.document,
        readOnly: file.readOnly === true,
      };
    }
    lastInvalidMessage = parsed.message;
    if (attempt < FILE_BOARD_PARSE_RETRY_ATTEMPTS) {
      await sleep(FILE_BOARD_PARSE_RETRY_DELAY_MS);
    }
  }

  return { ok: false, kind: "invalid", message: lastInvalidMessage };
}

function recordMoveToken(scopeKey: string, cardId: number): number {
  const token = ++nextMoveToken;
  let byCard = latestMoveTokens.get(scopeKey);
  if (byCard === undefined) {
    byCard = new Map();
    latestMoveTokens.set(scopeKey, byCard);
  }
  byCard.set(cardId, token);
  return token;
}

function clearMoveIfLatest(
  scopeKey: string,
  cardId: number,
  token: number,
  moving: ReadonlyMap<number, BoardColumnId>,
): ReadonlyMap<number, BoardColumnId> {
  const byCard = latestMoveTokens.get(scopeKey);
  if (byCard?.get(cardId) !== token) return moving;
  byCard.delete(cardId);
  if (byCard.size === 0) latestMoveTokens.delete(scopeKey);
  if (!moving.has(cardId)) return moving;
  const next = new Map(moving);
  next.delete(cardId);
  return next;
}

function enqueueScopeMutation<T>(scopeKey: string, task: () => Promise<T>): Promise<T> {
  const previous = mutationQueues.get(scopeKey) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  mutationQueues.set(scopeKey, tail);
  void tail.finally(() => {
    if (mutationQueues.get(scopeKey) === tail) {
      mutationQueues.delete(scopeKey);
    }
  });
  return run;
}

export async function loadFileBoard(
  scopeKey: string,
  io: FileBoardIO,
  options: { readonly mode: "initial" | "background" | "manual" } = { mode: "initial" },
): Promise<void> {
  if (options.mode === "background") {
    if ((pendingMutationsByScope.get(scopeKey) ?? 0) > 0) return;
    if (inFlightLoads.has(scopeKey)) return;
  }

  if (options.mode === "initial") {
    const existing = inFlightLoads.get(scopeKey);
    if (existing !== undefined) return existing;
    const pendingTail = mutationQueues.get(scopeKey);
    if (pendingTail !== undefined) {
      await pendingTail;
      if (readFileBoardScope(scopeKey).loaded) return;
    }
  }

  if (options.mode === "manual") {
    const pendingTail = mutationQueues.get(scopeKey);
    if (pendingTail !== undefined) {
      await pendingTail;
    }
  }

  const capturedMutationGen = getMutationGeneration(scopeKey);
  const capturedLoadGen = bumpLoadGeneration(scopeKey);

  const run = (async () => {
    const outcome = await readAndParseFileBoard(io, {
      settleInFlight: options.mode === "manual",
    });

    if (
      getMutationGeneration(scopeKey) !== capturedMutationGen ||
      (pendingMutationsByScope.get(scopeKey) ?? 0) > 0 ||
      getLoadGeneration(scopeKey) !== capturedLoadGen
    ) {
      return;
    }

    updateFileBoardScope(scopeKey, (current) => {
      if (outcome.ok) {
        return {
          ...current,
          document: outcome.document,
          readOnly: outcome.readOnly,
          loaded: true,
          error: null,
        };
      }
      if (outcome.kind === "invalid" || outcome.kind === "truncated") {
        return {
          ...current,
          document: null,
          loaded: true,
          error: outcome.message,
        };
      }
      return {
        ...current,
        loaded: true,
        error: outcome.message,
      };
    });
  })();

  inFlightLoads.set(scopeKey, run);
  try {
    await run;
  } finally {
    if (inFlightLoads.get(scopeKey) === run) {
      inFlightLoads.delete(scopeKey);
    }
  }
}

export async function mutateFileBoard(
  scopeKey: string,
  change: FileBoardChange,
  io: FileBoardIO,
): Promise<string | null> {
  const resolve = io.resolve ?? mSource;
  if (change.kind === "add" && change.title.trim().length === 0) {
    return resolve(msg("Enter a title for the card."));
  }
  if (change.kind === "edit" && change.title !== undefined && change.title.trim().length === 0) {
    return resolve(msg("Enter a title for the card."));
  }

  let moveToken: number | null = null;
  if (change.kind === "move") {
    moveToken = recordMoveToken(scopeKey, change.id);
    updateFileBoardScope(scopeKey, (current) => {
      const nextMoving = new Map(current.moving);
      nextMoving.set(change.id, change.column);
      return { ...current, moving: nextMoving };
    });
  }

  const revertMove = (
    moving: ReadonlyMap<number, BoardColumnId>,
  ): ReadonlyMap<number, BoardColumnId> =>
    change.kind === "move" && moveToken !== null
      ? clearMoveIfLatest(scopeKey, change.id, moveToken, moving)
      : moving;

  pendingMutationsByScope.set(scopeKey, (pendingMutationsByScope.get(scopeKey) ?? 0) + 1);
  bumpMutationGeneration(scopeKey);

  try {
    return await enqueueScopeMutation(scopeKey, async () => {
      const fresh = await readAndParseFileBoard(io, { settleInFlight: true });
      if (!fresh.ok) {
        updateFileBoardScope(scopeKey, (current) => ({
          ...current,
          ...(fresh.kind === "invalid" || fresh.kind === "truncated"
            ? { document: null, loaded: true, error: fresh.message }
            : {}),
          moving: revertMove(current.moving),
        }));
        return fresh.message;
      }

      if (fresh.readOnly) {
        updateFileBoardScope(scopeKey, (current) => ({
          ...current,
          document: fresh.document,
          readOnly: true,
          loaded: true,
          error: null,
          moving: revertMove(current.moving),
        }));
        return resolve(msg("This board file is read-only and cannot be modified."));
      }

      const now = (io.now ?? defaultNow)();
      const applied = applyFileBoardChange(fresh.document, change, now, resolve);
      if (!applied.ok) {
        updateFileBoardScope(scopeKey, (current) => ({
          ...current,
          document: fresh.document,
          readOnly: false,
          loaded: true,
          error: null,
          moving: revertMove(current.moving),
        }));
        return applied.message;
      }

      const serialized = serializeFileBoard(applied.document);
      if (utf8Encoder.encode(serialized).byteLength > FILE_BOARD_MAX_BYTES) {
        updateFileBoardScope(scopeKey, (current) => ({
          ...current,
          document: fresh.document,
          readOnly: false,
          loaded: true,
          error: null,
          moving: revertMove(current.moving),
        }));
        return resolve(msg("This change would make the board file larger than 1 MB."));
      }

      const written = await safeWrite(io, serialized, resolve);
      if (!written.ok) {
        updateFileBoardScope(scopeKey, (current) => ({
          ...current,
          document: fresh.document,
          readOnly: false,
          loaded: true,
          error: null,
          moving: revertMove(current.moving),
        }));
        return written.message;
      }

      bumpMutationGeneration(scopeKey);
      updateFileBoardScope(scopeKey, (current) => ({
        ...current,
        document: applied.document,
        readOnly: false,
        loaded: true,
        error: null,
        moving: revertMove(current.moving),
      }));
      return null;
    });
  } finally {
    const remaining = (pendingMutationsByScope.get(scopeKey) ?? 1) - 1;
    if (remaining <= 0) pendingMutationsByScope.delete(scopeKey);
    else pendingMutationsByScope.set(scopeKey, remaining);
  }
}

export function resetFileBoardStore(): void {
  useFileBoardStore.setState({ byScope: {} });
  mutationQueues.clear();
  pendingMutationsByScope.clear();
  mutationGenerations.clear();
  loadGenerations.clear();
  inFlightLoads.clear();
  latestMoveTokens.clear();
  nextMoveToken = 0;
}
