import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_DRAWING_PATH,
  canvasRevisions,
  drawingPathFromName,
  drawingPaths,
  fileRevisions,
  mergeDrawing,
  parseDrawing,
} from "./drawing.logic";

const el = (id: string, version = 1, extra: { isDeleted?: boolean; x?: number } = {}) => ({
  id,
  type: "rectangle",
  version,
  versionNonce: version * 10,
  isDeleted: false,
  ...extra,
});
const agreed = (elements: ReturnType<typeof el>[]) => ({
  inFile: fileRevisions(elements),
  onCanvas: canvasRevisions(elements),
});
const merge = (
  before: ReturnType<typeof el>[],
  canvas: ReturnType<typeof el>[],
  file: ReturnType<typeof el>[],
) => mergeDrawing({ base: agreed(before), canvas, file, fileRevisions: fileRevisions(file) });

describe("mergeDrawing", () => {
  it("takes the file as it is when nothing was drawn here", () => {
    const file = [el("b"), el("a", 1, { x: 5 })];
    expect(merge([el("a")], [el("a")], file)).toBe(file);
  });

  it("keeps what each side added", () => {
    const ids = merge([el("a")], [el("a"), el("here")], [el("a"), el("there")]).map((e) => e.id);
    expect(ids).toEqual(["a", "here", "there"]);
  });

  it("takes a change an agent made without raising the version", () => {
    const merged = merge(
      [el("a"), el("b")],
      [el("a"), el("b", 2)],
      [el("a", 1, { x: 99 }), el("b")],
    );
    expect(merged).toEqual([el("a", 1, { x: 99 }), el("b", 2)]);
  });

  it("removes what either side deleted and brings nothing back", () => {
    const merged = merge(
      [el("a"), el("b"), el("c")],
      [el("a", 2, { isDeleted: true }), el("b"), el("c")],
      [el("a"), el("c")],
    );
    expect(merged.filter((e) => !e.isDeleted).map((e) => e.id)).toEqual(["c"]);
  });

  it("keeps the canvas when both changed one element, but a change over a deletion", () => {
    expect(merge([el("a")], [el("a", 2, { x: 1 })], [el("a", 3, { x: 2 })])).toEqual([
      el("a", 2, { x: 1 }),
    ]);
    expect(merge([el("a")], [el("a", 2, { isDeleted: true })], [el("a", 3, { x: 2 })])).toEqual([
      el("a", 3, { x: 2 }),
    ]);
  });
});

describe("drawing files", () => {
  it("refuses files that are not drawings", () => {
    for (const contents of ["", "{", "[]", "{}", '{"elements":[{"type":"text"}]}']) {
      expect(parseDrawing(contents).ok).toBe(false);
    }
    expect(parseDrawing(JSON.stringify({ elements: [el("a"), el("a")] })).ok).toBe(false);
    expect(parseDrawing(JSON.stringify({ elements: [el("a")] })).ok).toBe(true);
  });

  it("makes a safe path from a name and refuses names in use", () => {
    expect(drawingPathFromName(" Login flow.excalidraw ", [])).toEqual({
      ok: true,
      path: ".t3-board/drawings/Login flow.excalidraw",
    });
    for (const name of ["", "../x", "a/b", ".hidden", "CON", "a."]) {
      expect(drawingPathFromName(name, []).ok, name).toBe(false);
    }
    expect(drawingPathFromName("Main", [DEFAULT_DRAWING_PATH]).ok).toBe(false);
  });

  it("lists the main drawing first and each file once", () => {
    expect(
      drawingPaths(
        ["docs/z.excalidraw", ".t3-board/drawings/b.excalidraw"],
        [DEFAULT_DRAWING_PATH, "docs/z.excalidraw", "notes.md"],
      ),
    ).toEqual([DEFAULT_DRAWING_PATH, ".t3-board/drawings/b.excalidraw", "docs/z.excalidraw"]);
  });
});
