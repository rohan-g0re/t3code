import { RegistryContext } from "@effect/atom-react";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemWriteScope, type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { AtomRegistry } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon, TriangleAlertIcon } from "lucide-react";
import { useContext, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";
import { useProject } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentScope } from "~/state/session";

import { createProjectFileIO } from "../board/projectFileIO";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  DEFAULT_DRAWING_PATH,
  DRAWINGS_FOLDER,
  DRAWING_EXTENSION,
  drawingLabel,
  drawingPathFromName,
  drawingPaths,
} from "./drawing.logic";
import DrawingCanvas, { drawingCodec } from "./DrawingCanvas";
import { DrawingSession, POLL_MS, getDrawingSession, retainDrawingSession } from "./drawingSession";
import { readOpenDrawing, rememberOpenDrawing } from "./openDrawings";
import { passWindowShortcut } from "./windowShortcuts";

export interface DrawingPanelProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  /** The chat this panel belongs to. Every chat keeps its own open drawing. */
  readonly threadKey: string;
  readonly visible: boolean;
}

export function DrawingPanel(props: DrawingPanelProps) {
  const project = useProject(
    props.projectId === null
      ? null
      : { environmentId: props.environmentId, projectId: props.projectId },
  );
  // Excalidraw listens to the page it was loaded in, so in a pop-out it would not hear the mouse.
  if (useOwnerWindow() !== window) {
    return (
      <p className="p-4 text-center text-sm text-muted-foreground">
        <T>Drawings open only in the main window.</T>
      </p>
    );
  }
  if (project === null) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner />
      </div>
    );
  }
  return (
    <ProjectDrawings
      key={project.workspaceRoot}
      environmentId={props.environmentId}
      workspaceRoot={project.workspaceRoot}
      threadKey={props.threadKey}
      visible={props.visible}
    />
  );
}

async function listDrawings(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  workspaceRoot: string,
): Promise<ReadonlyArray<string>> {
  const options = { refresh: true, reportFailure: false };
  // The folder is missing until the first drawing is saved, and then its listing fails.
  const results = await Promise.all([
    executeAtomQuery(
      registry,
      projectEnvironment.listEntries({
        environmentId,
        input: { cwd: workspaceRoot, directoryPath: DRAWINGS_FOLDER },
      }),
      options,
    ),
    executeAtomQuery(
      registry,
      projectEnvironment.searchEntries({
        environmentId,
        input: { cwd: workspaceRoot, query: DRAWING_EXTENSION, limit: 200, kind: "file" },
      }),
      options,
    ),
  ]);
  return results.flatMap((result) =>
    result._tag === "Success"
      ? result.value.entries.filter((entry) => entry.kind === "file").map((entry) => entry.path)
      : [],
  );
}

function ProjectDrawings({
  environmentId,
  workspaceRoot,
  threadKey,
  visible,
}: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly threadKey: string;
  readonly visible: boolean;
}) {
  const gt = useGT();
  // With the project, because a chat that is not sent yet can change to another one.
  const chatKey = JSON.stringify([threadKey, workspaceRoot]);
  const [path, setPath] = useState(() => readOpenDrawing(chatKey) ?? DEFAULT_DRAWING_PATH);
  const [naming, setNaming] = useState(false);
  const registry = useContext(RegistryContext);
  const [found, setFound] = useState<ReadonlyArray<string>>([]);
  const reload = () => void listDrawings(registry, environmentId, workspaceRoot).then(setFound);
  const paths = drawingPaths(found, [path]);
  const canWrite = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);

  const open = (next: string) => {
    rememberOpenDrawing(chatKey, next);
    setPath(next);
  };

  return (
    // The role keeps typing and pastes meant for the canvas away from the chat box.
    <div
      role="application"
      aria-label={gt`Drawing`}
      className="flex h-full min-h-0 flex-col bg-background"
    >
      <DrawingEditor
        key={path}
        environmentId={environmentId}
        workspaceRoot={workspaceRoot}
        path={path}
        threadKey={threadKey}
        visible={visible}
        canWrite={canWrite}
        picker={
          <>
            <Select
              value={path}
              onValueChange={(next) => {
                if (typeof next === "string") open(next);
              }}
              onOpenChange={(isOpen) => {
                // Agents add drawings too, so the list is read whenever it is opened.
                if (isOpen) reload();
              }}
            >
              <SelectTrigger
                size="xs"
                className="w-auto min-w-24 max-w-56"
                aria-label={gt`Drawing`}
              >
                <SelectValue>
                  <span className="truncate">{drawingLabel(path)}</span>
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {paths.map((candidate) => (
                  <SelectItem key={candidate} value={candidate}>
                    {drawingLabel(candidate)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              disabled={!canWrite}
              aria-label={gt`New drawing`}
              onClick={() => setNaming(true)}
            >
              <PlusIcon aria-hidden />
            </Button>
          </>
        }
      />
      {naming ? (
        <NewDrawingDialog
          existing={paths}
          onClose={() => setNaming(false)}
          onCreate={(next) => {
            setNaming(false);
            open(next);
          }}
        />
      ) : null}
    </div>
  );
}

function NewDrawingDialog({
  existing,
  onClose,
  onCreate,
}: {
  readonly existing: ReadonlyArray<string>;
  readonly onClose: () => void;
  readonly onCreate: (path: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nameId = useId();
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-sm">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            const result = drawingPathFromName(name, existing, messages);
            if (result.ok) onCreate(result.path);
            else setError(result.message);
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>New drawing</T>
            </DialogTitle>
            <DialogDescription>
              <T>It gets a file of its own in this project.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={nameId}>
                <T>Name</T>
              </Label>
              <Input
                id={nameId}
                dir="auto"
                autoFocus
                value={name}
                placeholder={gt`Login flow`}
                onChange={(event) => {
                  setName(event.target.value);
                  setError(null);
                }}
              />
            </div>
            {error !== null ? (
              <Alert variant="error" size="compact">
                <TriangleAlertIcon aria-hidden />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={name.trim().length === 0}>
              <T>Create</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function DrawingEditor({
  environmentId,
  workspaceRoot,
  path,
  threadKey,
  visible,
  canWrite,
  picker,
}: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly path: string;
  readonly threadKey: string;
  readonly visible: boolean;
  readonly canWrite: boolean;
  readonly picker: React.ReactNode;
}) {
  const registry = useContext(RegistryContext);
  const resolve = useMessages();
  const sessionKey = JSON.stringify([threadKey, environmentId, workspaceRoot, path]);
  const [session] = useState(() =>
    getDrawingSession(
      sessionKey,
      () =>
        new DrawingSession<OrderedExcalidrawElement>(
          createProjectFileIO({ registry, environmentId, workspaceRoot, path, resolve }),
          drawingCodec,
        ),
    ),
  );
  const state = useSyncExternalStore(session.subscribe, session.getState);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the session while the drawing is open; closing it saves
  useEffect(() => {
    const release = retainDrawingSession(sessionKey, session);
    void session.sync();
    const flush = () => {
      if (session.isDirty()) void session.sync();
    };
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      release();
    };
  }, [session, sessionKey]);

  const canvasRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to the element itself, ahead of Excalidraw
  useEffect(() => {
    const element = canvasRef.current;
    if (element === null) return;
    const pass = (event: KeyboardEvent) => passWindowShortcut(event, element.parentElement!);
    element.addEventListener("keydown", pass, { capture: true });
    return () => element.removeEventListener("keydown", pass, { capture: true });
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads outside changes every 5s while shown, and keeps trying to save while hidden
  useEffect(() => {
    const timer = setInterval(() => {
      if ((visible && document.visibilityState === "visible") || session.isDirty()) {
        void session.sync();
      }
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [session, visible]);

  return (
    <>
      <header className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border/60 px-3">
        {picker}
        <Tooltip>
          <TooltipTrigger
            render={
              <span role="status" className="ms-auto shrink-0 text-2xs text-muted-foreground" />
            }
          >
            {state.status !== "ready" ||
            (state.saving === "saved" && state.message !== null) ? null : !canWrite ||
              state.readOnly ? (
              <T>Read-only</T>
            ) : state.saving === "saved" ? (
              <T>Saved</T>
            ) : state.saving === "pending" ? (
              <T>Saving…</T>
            ) : (
              <T>Not saved</T>
            )}
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            <span className="font-mono">{path}</span>
          </TooltipPopup>
        </Tooltip>
      </header>
      {state.fileGone || state.message !== null ? (
        <div className="shrink-0 px-2.5 py-2">
          <Alert variant="warning" size="compact">
            <TriangleAlertIcon aria-hidden />
            <AlertDescription>
              {state.fileGone ? (
                <T>The file of this drawing was deleted or is not on this Git branch.</T>
              ) : (
                state.message
              )}
            </AlertDescription>
            <AlertAction>
              <Button
                size="xs"
                variant="outline"
                onClick={() => void (state.fileGone ? session.saveAgain() : session.sync())}
              >
                {state.fileGone ? <T>Save it again</T> : <T>Retry</T>}
              </Button>
            </AlertAction>
          </Alert>
        </div>
      ) : null}
      <div
        ref={canvasRef}
        data-keybinding-capture=""
        data-drawing-canvas=""
        className="relative min-h-0 flex-1"
      >
        {state.status === "ready" ? (
          <DrawingCanvas
            session={session}
            name={drawingLabel(path)}
            readOnly={!canWrite || state.readOnly}
          />
        ) : state.status === "loading" ? (
          <div className="flex h-full items-center justify-center">
            <Spinner />
          </div>
        ) : null}
      </div>
    </>
  );
}
