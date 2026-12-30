import { RegistryContext } from "@effect/atom-react";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import { useContext, useEffect, useEffectEvent, useState } from "react";

import { projectEnvironment } from "~/state/projects";
import { useEnvironmentScope } from "~/state/session";

import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import type { BoardColumnId } from "./board.logic";
import {
  FILE_BOARD_PATH,
  buildFileBoardColumns,
  emptyFileBoardDocument,
  type FileBoardCard,
} from "./fileBoard.logic";
import {
  INITIAL_FILE_BOARD_SCOPE_STATE,
  fileBoardScopeKey,
  loadFileBoard,
  mutateFileBoard,
  readFileBoardScope,
  resolveFileBoardView,
  useFileBoardStore,
  type FileBoardIO,
} from "./fileBoardStore";

export type { FileBoardCard };

export interface FileBoard {
  readonly status: "loading" | "ready" | "error";
  readonly message: string | null;
  readonly columns: Readonly<Record<BoardColumnId, ReadonlyArray<FileBoardCard>>>;
  readonly canWrite: boolean;
  readonly refreshing: boolean;
  readonly refresh: () => void;
  readonly move: (card: FileBoardCard, to: BoardColumnId) => Promise<string | null>;
  readonly create: (
    title: string,
    column: Exclude<BoardColumnId, "done">,
  ) => Promise<string | null>;
  readonly edit: (
    id: number,
    changes: { title?: string; notes?: string },
  ) => Promise<string | null>;
  readonly remove: (id: number) => Promise<string | null>;
}

const FILE_BOARD_POLL_MS = 5_000;
// Longer than the server's own limit for reading a file.
const FILE_BOARD_READ_TIMEOUT_MS = 12_000;
const EMPTY_DOCUMENT = emptyFileBoardDocument();

export function useFileBoard(input: {
  environmentId: EnvironmentId;
  workspaceRoot: string;
  visible: boolean;
}): FileBoard {
  const { environmentId, workspaceRoot, visible } = input;
  const registry = useContext(RegistryContext);
  const messages = useMessages();
  const scopeKey = fileBoardScopeKey(environmentId, workspaceRoot);
  const hasWriteScope = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);

  const scopeState = useFileBoardStore(
    (state) => state.byScope[scopeKey] ?? INITIAL_FILE_BOARD_SCOPE_STATE,
  );

  const [manualRefresh, setManualRefresh] = useState<{
    readonly scopeKey: string;
    readonly count: number;
  }>({ scopeKey, count: 0 });
  const refreshing = manualRefresh.scopeKey === scopeKey && manualRefresh.count > 0;

  const createIO = (): FileBoardIO => {
    const readAtom = projectEnvironment.readFile({
      environmentId,
      input: {
        cwd: workspaceRoot,
        relativePath: FILE_BOARD_PATH,
        allowMissing: true,
      },
    });
    return {
      read: async ({ refresh }) => {
        // While the environment reconnects a read waits for as long as that takes, and would keep
        // the card dialog and every later change waiting with it.
        const signal = AbortSignal.timeout(FILE_BOARD_READ_TIMEOUT_MS);
        const result = await executeAtomQuery(registry, readAtom, {
          refresh,
          reportFailure: false,
          signal,
        });
        if (result._tag === "Failure" && signal.aborted) {
          return {
            ok: false,
            message: messages(
              msg("The machine that hosts this project is not answering. Try again."),
            ),
          };
        }
        if (result._tag === "Failure") {
          return {
            ok: false,
            message: readableFailure(
              squashAtomCommandFailure(result),
              messages(msg("Could not read the board file.")),
            ),
          };
        }
        return { ok: true, file: result.value };
      },
      write: async (contents) => {
        const result = await runAtomCommand(
          registry,
          projectEnvironment.writeFile,
          {
            environmentId,
            input: {
              cwd: workspaceRoot,
              relativePath: FILE_BOARD_PATH,
              contents,
            },
          },
          { reportFailure: false },
        );
        if (result._tag === "Failure") {
          return {
            ok: false,
            message: readableFailure(
              squashAtomCommandFailure(result),
              messages(msg("Could not save the board file.")),
            ),
          };
        }
        return { ok: true };
      },
      resolve: messages,
    };
  };

  const runLoad = useEffectEvent((mode: "initial" | "background") => {
    void loadFileBoard(scopeKey, createIO(), { mode });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the board file on show and every 5s while both panel and document are visible
  useEffect(() => {
    if (!visible) return;
    const isDocumentVisible = () =>
      typeof document === "undefined" || document.visibilityState === "visible";

    if (isDocumentVisible()) {
      runLoad(readFileBoardScope(scopeKey).loaded ? "background" : "initial");
    }

    let timer: ReturnType<typeof setInterval> | undefined;
    const syncTimer = () => {
      clearInterval(timer);
      timer = isDocumentVisible()
        ? setInterval(() => {
            if (isDocumentVisible()) runLoad("background");
          }, FILE_BOARD_POLL_MS)
        : undefined;
    };
    const onVisibilityChange = () => {
      if (isDocumentVisible()) {
        runLoad(readFileBoardScope(scopeKey).loaded ? "background" : "initial");
      }
      syncTimer();
    };

    syncTimer();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [visible, scopeKey]);

  const { status, message } = resolveFileBoardView(scopeState);
  const columns = buildFileBoardColumns(scopeState.document ?? EMPTY_DOCUMENT, scopeState.moving);
  const canWrite = hasWriteScope && !scopeState.readOnly;

  const refresh = () => {
    if (!visible) return;
    const targetScope = scopeKey;
    setManualRefresh((current) => ({
      scopeKey: targetScope,
      count: current.scopeKey === targetScope ? current.count + 1 : 1,
    }));
    void loadFileBoard(targetScope, createIO(), { mode: "manual" }).finally(() => {
      setManualRefresh((current) =>
        current.scopeKey === targetScope
          ? { scopeKey: targetScope, count: Math.max(0, current.count - 1) }
          : current,
      );
    });
  };

  const checkWriteScope = (): string | null => {
    if (hasWriteScope) return null;
    return messages(msg("Writing to the board file needs the filesystem write scope."));
  };

  const move = async (card: FileBoardCard, to: BoardColumnId): Promise<string | null> => {
    if (card.column === to) return null;
    const scopeError = checkWriteScope();
    if (scopeError !== null) return scopeError;
    return mutateFileBoard(scopeKey, { kind: "move", id: card.card.id, column: to }, createIO());
  };

  const create = async (
    title: string,
    column: Exclude<BoardColumnId, "done">,
  ): Promise<string | null> => {
    const scopeError = checkWriteScope();
    if (scopeError !== null) return scopeError;
    return mutateFileBoard(scopeKey, { kind: "add", title, column }, createIO());
  };

  const edit = async (
    id: number,
    changes: { title?: string; notes?: string },
  ): Promise<string | null> => {
    const scopeError = checkWriteScope();
    if (scopeError !== null) return scopeError;
    return mutateFileBoard(
      scopeKey,
      {
        kind: "edit",
        id,
        ...(changes.title !== undefined ? { title: changes.title } : {}),
        ...(changes.notes !== undefined ? { notes: changes.notes } : {}),
      },
      createIO(),
    );
  };

  const remove = async (id: number): Promise<string | null> => {
    const scopeError = checkWriteScope();
    if (scopeError !== null) return scopeError;
    return mutateFileBoard(scopeKey, { kind: "remove", id }, createIO());
  };

  return {
    status,
    message,
    columns,
    canWrite,
    refreshing,
    refresh,
    move,
    create,
    edit,
    remove,
  };
}
