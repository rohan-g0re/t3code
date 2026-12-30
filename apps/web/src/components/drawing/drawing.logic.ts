import { mSource, msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

export const DRAWINGS_FOLDER = ".t3-board/drawings";
export const DRAWING_EXTENSION = ".excalidraw";
export const DEFAULT_DRAWING_PATH = `${DRAWINGS_FOLDER}/main${DRAWING_EXTENSION}`;
/** The server hands out at most 1 MiB of a file, so a larger one could not be opened again. */
export const DRAWING_MAX_BYTES = 1_000_000;

const FORBIDDEN_NAME = /[\\/:*?"<>|\p{Cc}]/u;
const RESERVED_NAME = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

export function drawingPathFromName(
  name: string,
  existing: ReadonlyArray<string>,
  resolve: MessageResolver = mSource,
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly message: string } {
  let trimmed = name.trim();
  if (trimmed.toLowerCase().endsWith(DRAWING_EXTENSION)) {
    trimmed = trimmed.slice(0, -DRAWING_EXTENSION.length).trim();
  }
  if (trimmed.length === 0) return { ok: false, message: resolve(msg("Enter a name.")) };
  if (
    trimmed.length > 80 ||
    FORBIDDEN_NAME.test(trimmed) ||
    trimmed.startsWith(".") ||
    trimmed.endsWith(".") ||
    RESERVED_NAME.test(trimmed)
  ) {
    return { ok: false, message: resolve(msg("This name cannot be used for a file.")) };
  }
  const path = `${DRAWINGS_FOLDER}/${trimmed}${DRAWING_EXTENSION}`;
  // Windows and macOS keep one file for names that differ only in case.
  if (existing.some((other) => other.toLowerCase() === path.toLowerCase())) {
    return { ok: false, message: resolve(msg("A drawing with this name already exists.")) };
  }
  return { ok: true, path };
}

export function drawingLabel(path: string): string {
  const relative = path.startsWith(`${DRAWINGS_FOLDER}/`)
    ? path.slice(DRAWINGS_FOLDER.length + 1)
    : path;
  return relative.toLowerCase().endsWith(DRAWING_EXTENSION)
    ? relative.slice(0, -DRAWING_EXTENSION.length)
    : relative;
}

/** The project's main drawing first, whether or not its file exists yet, then the others by name. */
export function drawingPaths(...lists: ReadonlyArray<ReadonlyArray<string>>): string[] {
  const found = new Set(
    lists.flat().filter((path) => path.toLowerCase().endsWith(DRAWING_EXTENSION)),
  );
  found.delete(DEFAULT_DRAWING_PATH);
  return [
    DEFAULT_DRAWING_PATH,
    ...[...found].toSorted((left, right) => drawingLabel(left).localeCompare(drawingLabel(right))),
  ];
}

/** What the merge needs of an Excalidraw element. */
export interface SceneElement {
  readonly id: string;
  readonly version: number;
  readonly versionNonce: number;
  readonly isDeleted: boolean;
}

export interface DrawingFile {
  readonly elements: ReadonlyArray<Record<string, unknown>>;
  readonly appState: Record<string, unknown>;
  readonly files: Record<string, unknown>;
}

export type DrawingParse =
  | { readonly ok: true; readonly file: DrawingFile }
  | { readonly ok: false; readonly message: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function parseDrawing(contents: string, resolve: MessageResolver = mSource): DrawingParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents.startsWith("\uFEFF") ? contents.slice(1) : contents);
  } catch {
    return { ok: false, message: resolve(msg("The drawing file is not valid JSON.")) };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.elements)) {
    return { ok: false, message: resolve(msg("The file is not an Excalidraw drawing.")) };
  }
  const ids = new Set<string>();
  for (const [index, element] of parsed.elements.entries()) {
    if (
      !isRecord(element) ||
      typeof element.id !== "string" ||
      element.id.length === 0 ||
      typeof element.type !== "string"
    ) {
      return {
        ok: false,
        message: resolve(msg`Element ${{ position: index + 1 }} needs an id and a type.`),
      };
    }
    if (ids.has(element.id)) {
      return { ok: false, message: resolve(msg`Two elements have the id ${{ id: element.id }}.`) };
    }
    ids.add(element.id);
  }
  return {
    ok: true,
    file: {
      elements: parsed.elements as ReadonlyArray<Record<string, unknown>>,
      appState: isRecord(parsed.appState) ? parsed.appState : {},
      files: isRecord(parsed.files) ? parsed.files : {},
    },
  };
}

/** What the file and the canvas held when they last agreed. */
export interface SyncBase {
  /** Each element as it stands in the file. Agents change elements without raising `version`. */
  readonly inFile: ReadonlyMap<string, string>;
  /** Each element's revision on the canvas. Excalidraw raises it with every change. */
  readonly onCanvas: ReadonlyMap<string, string>;
}

export const EMPTY_BASE: SyncBase = { inFile: new Map(), onCanvas: new Map() };

const revision = (element: SceneElement) => `${element.version}:${element.versionNonce}`;

export function fileRevisions(
  elements: ReadonlyArray<Record<string, unknown>>,
): ReadonlyMap<string, string> {
  return new Map(elements.map((element) => [String(element.id), JSON.stringify(element)]));
}

export function canvasRevisions(
  elements: ReadonlyArray<SceneElement>,
): ReadonlyMap<string, string> {
  return new Map(
    elements
      .filter((element) => !element.isDeleted)
      .map((element) => [element.id, revision(element)]),
  );
}

function changedOnCanvas(base: SyncBase, id: string, element: SceneElement | undefined): boolean {
  const known = base.onCanvas.get(id);
  if (element === undefined || element.isDeleted) return known !== undefined;
  return known !== revision(element);
}

export function hasCanvasChanges(base: SyncBase, canvas: ReadonlyArray<SceneElement>): boolean {
  const present = new Set<string>();
  for (const element of canvas) {
    if (changedOnCanvas(base, element.id, element)) return true;
    if (!element.isDeleted) present.add(element.id);
  }
  return present.size !== base.onCanvas.size;
}

/**
 * Joins what was drawn here with what somebody else wrote to the file since both last agreed.
 * Each element is taken from the side that changed it; when both did, the canvas wins, except that
 * a change made elsewhere is kept over a deletion here.
 */
export function mergeDrawing<T extends SceneElement>(input: {
  readonly base: SyncBase;
  readonly canvas: ReadonlyArray<T>;
  readonly file: ReadonlyArray<T>;
  readonly fileRevisions: ReadonlyMap<string, string>;
}): ReadonlyArray<T> {
  const { base, canvas, file } = input;
  if (!hasCanvasChanges(base, canvas)) return file;

  const inFile = new Map(file.map((element) => [element.id, element]));
  const pick = (id: string, here: T | undefined): T | undefined => {
    const there = inFile.get(id);
    if (!changedOnCanvas(base, id, here)) return there;
    const changedThere = input.fileRevisions.get(id) !== base.inFile.get(id);
    if (changedThere && there !== undefined && (here === undefined || here.isDeleted)) return there;
    return here;
  };

  const merged: T[] = [];
  const seen = new Set<string>();
  for (const element of canvas) {
    seen.add(element.id);
    const picked = pick(element.id, element);
    if (picked !== undefined) merged.push(picked);
  }
  for (const element of file) {
    if (seen.has(element.id)) continue;
    const picked = pick(element.id, undefined);
    if (picked !== undefined) merged.push(picked);
  }
  return merged;
}
