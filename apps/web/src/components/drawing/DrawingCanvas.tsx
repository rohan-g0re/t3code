import "@excalidraw/excalidraw/index.css";
import "./drawing.css";

import {
  CaptureUpdateAction,
  Excalidraw,
  MainMenu,
  restoreAppState,
  restoreElements,
  serializeAsJSON,
} from "@excalidraw/excalidraw";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type {
  AppState,
  BinaryFileData,
  BinaryFiles,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";
import { useEffect, useRef, useState } from "react";

import { useTheme } from "~/hooks/useTheme";

import type { DrawingCodec, DrawingScene, DrawingSession } from "./drawingSession";
import { shrinkPicture } from "./shrinkPicture";

// The desktop app loads no fonts from other sites, so the build carries them.
(window as { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH = new URL(
  "/excalidraw/",
  window.location.href,
).href;

/** What Excalidraw's bars cover of the canvas, so that a drawing opens between them. */
const BARS = { top: 72, right: 56, bottom: 80, left: 16 };

function drawingAppState(appState: Partial<AppState>): Record<string, unknown> {
  return {
    viewBackgroundColor: appState.viewBackgroundColor ?? "#ffffff",
    gridSize: appState.gridSize ?? 20,
    gridStep: appState.gridStep ?? 5,
    gridModeEnabled: appState.gridModeEnabled ?? false,
  };
}

const smallerPictures = new WeakMap<BinaryFileData, Promise<BinaryFileData>>();

export const drawingCodec: DrawingCodec<OrderedExcalidrawElement> = {
  restore: (file) => ({
    elements: restoreElements(file.elements as never, null, { repairBindings: true }),
    appState: drawingAppState(restoreAppState(file.appState as Partial<AppState>, null)),
    files: file.files,
  }),
  serialize: (scene) =>
    `${serializeAsJSON(
      scene.elements,
      scene.appState as Partial<AppState>,
      scene.files as BinaryFiles,
      "local",
    )}\n`,
  prepareFiles: async (scene) => {
    const used = new Set(
      scene.elements.flatMap((element) =>
        element.type === "image" && !element.isDeleted && element.fileId !== null
          ? [element.fileId as string]
          : [],
      ),
    );
    const files: Record<string, unknown> = {};
    await Promise.all(
      Object.entries(scene.files as BinaryFiles).map(async ([id, file]) => {
        if (!used.has(id)) return;
        let smaller = smallerPictures.get(file);
        if (smaller === undefined) {
          smaller = shrinkPicture(file);
          smallerPictures.set(file, smaller);
        }
        files[id] = await smaller;
      }),
    );
    return files;
  },
};

export default function DrawingCanvas({
  session,
  name,
  readOnly,
}: {
  readonly session: DrawingSession<OrderedExcalidrawElement>;
  readonly name: string;
  readonly readOnly: boolean;
}) {
  const { resolvedTheme } = useTheme();
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  // Read when Excalidraw asks for it, so that a change from outside just before is not lost.
  const [initial] = useState(() => () => {
    const scene = session.scene;
    return scene === null
      ? null
      : {
          elements: scene.elements,
          appState: scene.appState as Partial<AppState>,
          files: scene.files as BinaryFiles,
          scrollToContent: true,
        };
  });
  const fitted = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- gives the session the mounted canvas, which it writes outside changes to
  useEffect(() => {
    if (api === null) return;
    return session.attach({
      isBusy: () => {
        const state = api.getAppState();
        return (
          state.isLoading ||
          state.cursorButton === "down" ||
          state.editingTextElement !== null ||
          state.newElement !== null ||
          state.multiElement !== null
        );
      },
      apply: (scene: DrawingScene<OrderedExcalidrawElement>) => {
        api.addFiles(Object.values(scene.files as BinaryFiles));
        api.updateScene({
          elements: scene.elements,
          appState: scene.appState as never,
          captureUpdate: CaptureUpdateAction.NEVER,
        });
      },
    });
  }, [api, session]);

  return (
    <Excalidraw
      excalidrawAPI={setApi}
      initialData={initial}
      name={name}
      theme={resolvedTheme}
      viewModeEnabled={readOnly}
      onChange={(elements, appState, files) => {
        if (!fitted.current && api !== null && !appState.isLoading) {
          fitted.current = true;
          if (elements.length > 0)
            api.scrollToContent(undefined, { fitToContent: true, canvasOffsets: BARS });
        }
        session.changed({
          elements: elements as ReadonlyArray<OrderedExcalidrawElement>,
          appState: drawingAppState(appState),
          files,
        });
      }}
      UIOptions={{
        canvasActions: { loadScene: false, saveToActiveFile: false, toggleTheme: false },
      }}
    >
      <MainMenu>
        <MainMenu.DefaultItems.SaveAsImage />
        <MainMenu.DefaultItems.SearchMenu />
        <MainMenu.DefaultItems.Help />
        <MainMenu.DefaultItems.ClearCanvas />
        <MainMenu.Separator />
        <MainMenu.DefaultItems.ChangeCanvasBackground />
      </MainMenu>
    </Excalidraw>
  );
}
