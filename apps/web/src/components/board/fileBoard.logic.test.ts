import { describe, expect, it } from "vite-plus/test";

import {
  FILE_BOARD_MAX_BYTES,
  FILE_BOARD_PATH,
  applyFileBoardChange,
  buildFileBoardColumns,
  parseFileBoard,
  serializeFileBoard,
  type FileBoardDocument,
} from "./fileBoard.logic";

function expectOk(result: ReturnType<typeof parseFileBoard>): FileBoardDocument {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.message);
  return result.document;
}

function expectInvalid(result: ReturnType<typeof parseFileBoard>): string {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected invalid parse result");
  return result.message;
}

describe("parseFileBoard", () => {
  it("treats null, empty, and whitespace-only contents as an empty board", () => {
    expect(FILE_BOARD_PATH).toBe(".t3-board/board.json");
    expect(FILE_BOARD_MAX_BYTES).toBe(1_000_000);

    for (const input of [null, "", "   \r\n\t  ", "\uFEFF   \n"]) {
      const doc = expectOk(parseFileBoard(input));
      expect(doc.cards).toEqual([]);
      expect(doc.nextId).toBe(1);
    }
  });

  it("reads leniently: BOM, CRLF, missing optional fields, numeric string ids, and case-insensitive trimmed columns", () => {
    const raw =
      '\uFEFF{\r\n  "cards": [\r\n    { "id": "4", "title": "Fix login", "column": "  DOING " },\r\n    { "id": 2, "title": "Ship release", "column": "Review", "notes": "Check docs" }\r\n  ]\r\n}\r\n';
    const doc = expectOk(parseFileBoard(raw));
    expect(doc.nextId).toBe(5);
    expect(doc.cards).toEqual([
      {
        id: 4,
        title: "Fix login",
        notes: "",
        column: "doing",
        createdAt: null,
        updatedAt: null,
      },
      {
        id: 2,
        title: "Ship release",
        notes: "Check docs",
        column: "review",
        createdAt: null,
        updatedAt: null,
      },
    ]);
  });

  it("computes nextId as max(nextId, highestId + 1)", () => {
    const higherDeclared = expectOk(
      parseFileBoard(
        JSON.stringify({
          version: 1,
          nextId: 10,
          cards: [{ id: 3, title: "Card", column: "todo" }],
        }),
      ),
    );
    expect(higherDeclared.nextId).toBe(10);

    const staleDeclared = expectOk(
      parseFileBoard(
        JSON.stringify({
          version: 1,
          nextId: 2,
          cards: [{ id: 7, title: "Card", column: "todo" }],
        }),
      ),
    );
    expect(staleDeclared.nextId).toBe(8);

    const emptyWithNextId = expectOk(
      parseFileBoard(JSON.stringify({ version: 1, nextId: 6, cards: [] })),
    );
    expect(emptyWithNextId.nextId).toBe(6);
  });

  it("rejects every INVALID case with a message naming the card and problem", () => {
    // Not JSON
    expect(expectInvalid(parseFileBoard("{not json"))).toMatch(/JSON/i);

    // Root not an object
    for (const badRoot of ["null", "[]", "42", '"hello"', "true"]) {
      expect(expectInvalid(parseFileBoard(badRoot))).toMatch(/object/i);
    }

    // Version other than 1 when present
    for (const badVersion of [2, 0, "1", null, false]) {
      const msg = expectInvalid(parseFileBoard(JSON.stringify({ version: badVersion, cards: [] })));
      expect(msg).toMatch(/version/i);
    }

    // cards missing or not an array
    for (const badCards of [{}, { cards: null }, { cards: {} }, { cards: "[]" }]) {
      expect(expectInvalid(parseFileBoard(JSON.stringify(badCards)))).toMatch(/cards/i);
    }

    // Card entry not an object
    expect(expectInvalid(parseFileBoard(JSON.stringify({ cards: ["oops"] })))).toMatch(/1/);

    // Card without a usable positive integer id
    for (const badId of [undefined, null, 0, -3, 1.5, "0", "-2", "1.5", "abc", "", "1e2", true]) {
      const msg = expectInvalid(
        parseFileBoard(JSON.stringify({ cards: [{ id: badId, title: "A", column: "todo" }] })),
      );
      expect(msg).toMatch(/1/);
      expect(msg).toMatch(/id/i);
    }

    // Card without a non-empty string title
    for (const badTitle of [undefined, null, "", "   ", 123, {}]) {
      const msg = expectInvalid(
        parseFileBoard(JSON.stringify({ cards: [{ id: 9, title: badTitle, column: "todo" }] })),
      );
      expect(msg).toContain("#9");
      expect(msg).toMatch(/title/i);
    }

    // Unknown or missing column
    const unknownCol = expectInvalid(
      parseFileBoard(JSON.stringify({ cards: [{ id: 5, title: "A", column: "blocked" }] })),
    );
    expect(unknownCol).toContain("#5");
    expect(unknownCol).toContain("blocked");

    for (const missingCol of [undefined, null, "", "   ", 42]) {
      const msg = expectInvalid(
        parseFileBoard(JSON.stringify({ cards: [{ id: 6, title: "A", column: missingCol }] })),
      );
      expect(msg).toContain("#6");
      expect(msg).toMatch(/column/i);
    }

    // Duplicate card ids (numeric and numeric-string)
    const dupNumeric = expectInvalid(
      parseFileBoard(
        JSON.stringify({
          cards: [
            { id: 3, title: "First", column: "todo" },
            { id: 3, title: "Second", column: "doing" },
          ],
        }),
      ),
    );
    expect(dupNumeric).toContain("#3");
    expect(dupNumeric).toMatch(/duplicate/i);

    const dupString = expectInvalid(
      parseFileBoard(
        JSON.stringify({
          cards: [
            { id: 4, title: "First", column: "todo" },
            { id: "4", title: "Second", column: "doing" },
          ],
        }),
      ),
    );
    expect(dupString).toContain("#4");
    expect(dupString).toMatch(/duplicate/i);
  });
});

describe("serializeFileBoard and applyFileBoardChange", () => {
  it("formats with 2-space indent, trailing newline, and agent-readable about text", () => {
    const empty = expectOk(parseFileBoard(null));
    const added = expectOk(
      applyFileBoardChange(
        empty,
        { kind: "add", title: "First task", notes: "Details", column: "todo" },
        "2026-12-30T10:00:00.000Z",
      ),
    );
    const serialized = serializeFileBoard(added);
    expect(serialized.endsWith("\n")).toBe(true);
    expect(serialized).toContain('\n  "version": 1,');

    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    expect(parsed.version).toBe(1);
    expect(parsed.nextId).toBe(2);
    expect(typeof parsed.about).toBe("string");
    expect(parsed.about).toContain("backlog, todo, doing, review, done");
    expect(parsed.about).toContain("nextId");
    expect(parsed.about).toContain("updatedAt");
    expect(parsed.cards).toEqual([
      {
        id: 1,
        title: "First task",
        notes: "Details",
        column: "todo",
        createdAt: "2026-12-30T10:00:00.000Z",
        updatedAt: "2026-12-30T10:00:00.000Z",
      },
    ]);
  });

  it("preserves unknown keys on root and cards, card order, and untouched card fields across every change", () => {
    const original = {
      version: 1,
      nextId: 5,
      projectTag: "alpha",
      customMeta: { owner: "team-a" },
      cards: [
        {
          id: "2",
          title: "Untouched card",
          column: "BACKLOG",
          priority: "high",
        },
        {
          id: 4,
          title: "Editable card",
          notes: "Old notes",
          column: "todo",
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-02T00:00:00.000Z",
          assignee: "alice",
          tags: ["backend"],
        },
        {
          id: 1,
          title: "Card to remove",
          column: "done",
        },
      ],
    };

    const doc0 = expectOk(parseFileBoard(JSON.stringify(original)));
    const doc1 = expectOk(
      applyFileBoardChange(
        doc0,
        { kind: "move", id: 4, column: "doing" },
        "2026-12-30T11:00:00.000Z",
      ),
    );
    const doc2 = expectOk(
      applyFileBoardChange(
        doc1,
        { kind: "edit", id: 4, notes: "Updated notes" },
        "2026-12-30T12:00:00.000Z",
      ),
    );
    const doc3 = expectOk(
      applyFileBoardChange(doc2, { kind: "remove", id: 1 }, "2026-12-30T12:30:00.000Z"),
    );
    const doc4 = expectOk(
      applyFileBoardChange(
        doc3,
        { kind: "add", title: "Brand new", column: "review" },
        "2026-12-30T13:00:00.000Z",
      ),
    );

    const out = JSON.parse(serializeFileBoard(doc4)) as {
      projectTag: string;
      customMeta: { owner: string };
      nextId: number;
      cards: Array<Record<string, unknown>>;
    };

    expect(out.projectTag).toBe("alpha");
    expect(out.customMeta).toEqual({ owner: "team-a" });
    expect(out.nextId).toBe(6);
    expect(out.cards).toEqual([
      // Card #2 was never touched: its string id, uppercase column, absent notes/dates, and priority stay verbatim.
      {
        id: "2",
        title: "Untouched card",
        column: "BACKLOG",
        priority: "high",
      },
      // Card #4 stayed in slot 2, kept assignee & tags & column ("doing") & title, updated notes & updatedAt.
      {
        id: 4,
        title: "Editable card",
        notes: "Updated notes",
        column: "doing",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-30T12:00:00.000Z",
        assignee: "alice",
        tags: ["backend"],
      },
      // Card #5 appended with nextId 5 -> 6.
      {
        id: 5,
        title: "Brand new",
        notes: "",
        column: "review",
        createdAt: "2026-12-30T13:00:00.000Z",
        updatedAt: "2026-12-30T13:00:00.000Z",
      },
    ]);
  });

  it("changes only the fields supplied to edit so concurrent column moves survive", () => {
    const doc = expectOk(
      parseFileBoard(
        JSON.stringify({
          version: 1,
          nextId: 2,
          cards: [
            {
              id: 1,
              title: "Original",
              notes: "Keep me",
              column: "review",
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-02T00:00:00.000Z",
            },
          ],
        }),
      ),
    );

    const titleOnly = expectOk(
      applyFileBoardChange(
        doc,
        { kind: "edit", id: 1, title: "Renamed" },
        "2026-12-30T12:00:00.000Z",
      ),
    );
    expect(titleOnly.cards[0]).toEqual({
      id: 1,
      title: "Renamed",
      notes: "Keep me",
      column: "review",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-30T12:00:00.000Z",
    });

    const notesOnly = expectOk(
      applyFileBoardChange(
        titleOnly,
        { kind: "edit", id: 1, notes: "New notes" },
        "2026-12-30T13:00:00.000Z",
      ),
    );
    expect(notesOnly.cards[0]).toEqual({
      id: 1,
      title: "Renamed",
      notes: "New notes",
      column: "review",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-30T13:00:00.000Z",
    });
  });

  it("errors with exact message when moving, editing, or removing a missing card", () => {
    const doc = expectOk(
      parseFileBoard(
        JSON.stringify({ version: 1, nextId: 2, cards: [{ id: 1, title: "A", column: "todo" }] }),
      ),
    );
    for (const change of [
      { kind: "move", id: 99, column: "doing" } as const,
      { kind: "edit", id: 99, title: "New" } as const,
      { kind: "remove", id: 99 } as const,
    ]) {
      expect(expectInvalid(applyFileBoardChange(doc, change, "2026-12-30T10:00:00.000Z"))).toBe(
        "This card no longer exists.",
      );
    }
  });

  it("rejects empty titles on add and edit", () => {
    const doc = expectOk(
      parseFileBoard(
        JSON.stringify({ version: 1, nextId: 2, cards: [{ id: 1, title: "A", column: "todo" }] }),
      ),
    );
    expect(
      applyFileBoardChange(
        doc,
        { kind: "add", title: "   ", column: "todo" },
        "2026-12-30T10:00:00.000Z",
      ).ok,
    ).toBe(false);
    expect(
      applyFileBoardChange(doc, { kind: "edit", id: 1, title: "   " }, "2026-12-30T10:00:00.000Z")
        .ok,
    ).toBe(false);
  });
});

describe("buildFileBoardColumns", () => {
  it("orders newest updatedAt first, missing dates last, then higher id first, and applies moving overrides", () => {
    const doc = expectOk(
      parseFileBoard(
        JSON.stringify({
          version: 1,
          nextId: 10,
          cards: [
            { id: 1, title: "No date low", column: "todo" },
            { id: 5, title: "No date high", column: "todo" },
            {
              id: 2,
              title: "Older",
              column: "todo",
              updatedAt: "2026-12-30T08:00:00.000Z",
            },
            {
              id: 3,
              title: "Same time lower id",
              column: "todo",
              updatedAt: "2026-12-30T10:00:00.000Z",
            },
            {
              id: 7,
              title: "Same time higher id",
              column: "todo",
              updatedAt: "2026-12-30T10:00:00.000Z",
            },
            {
              id: 4,
              title: "Moving out of todo",
              column: "todo",
              updatedAt: "2026-12-30T12:00:00.000Z",
            },
          ],
        }),
      ),
    );

    const columns = buildFileBoardColumns(doc, new Map([[4, "doing"]]));
    expect(columns.todo.map((entry) => entry.card.id)).toEqual([7, 3, 2, 5, 1]);
    expect(columns.todo.every((entry) => !entry.moving)).toBe(true);
    expect(columns.doing).toEqual([
      {
        key: "4",
        card: doc.cards.find((card) => card.id === 4)!,
        column: "doing",
        moving: true,
      },
    ]);
    expect(columns.backlog).toEqual([]);
    expect(columns.review).toEqual([]);
    expect(columns.done).toEqual([]);
  });
});
