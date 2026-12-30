import { mSource, msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

import { BOARD_COLUMN_IDS, type BoardColumnId } from "./board.logic";

export const FILE_BOARD_PATH = ".t3-board/board.json";
export const FILE_BOARD_MAX_BYTES = 1_000_000;

const FILE_BOARD_ABOUT =
  "Kanban board of this project, shown in T3 Code (right panel > Board). Columns are backlog, todo, doing, review, done. To add a card, give it the number in nextId, raise nextId by 1, set createdAt and updatedAt (ISO-8601), and keep the JSON valid. Update updatedAt when editing or moving a card.";

const VALID_COLUMNS = new Set<string>(BOARD_COLUMN_IDS);
const POSITIVE_INT_PATTERN = /^\d+$/;

export interface FileCard {
  readonly id: number;
  readonly title: string;
  readonly notes: string;
  readonly column: BoardColumnId;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
}

export interface FileBoardDocument {
  readonly cards: ReadonlyArray<FileCard>;
  readonly nextId: number;
  readonly raw: Readonly<Record<string, unknown>>;
}

export type FileBoardParse =
  | { readonly ok: true; readonly document: FileBoardDocument }
  | { readonly ok: false; readonly message: string };

export type FileBoardChange =
  | {
      readonly kind: "add";
      readonly title: string;
      readonly notes?: string;
      readonly column: BoardColumnId;
    }
  | { readonly kind: "move"; readonly id: number; readonly column: BoardColumnId }
  | { readonly kind: "edit"; readonly id: number; readonly title?: string; readonly notes?: string }
  | { readonly kind: "remove"; readonly id: number };

export interface FileBoardCard {
  readonly key: string;
  readonly card: FileCard;
  readonly column: BoardColumnId;
  readonly moving: boolean;
}

export function emptyFileBoardDocument(): FileBoardDocument {
  return { cards: [], nextId: 1, raw: {} };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 1 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!POSITIVE_INT_PATTERN.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
  }
  return null;
}

function parseColumn(value: unknown): BoardColumnId | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return VALID_COLUMNS.has(normalized) ? (normalized as BoardColumnId) : null;
}

function parseOptionalTimestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseOptionalNotes(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parseCardEntry(
  entry: unknown,
  position: number,
  resolve: MessageResolver,
):
  | { readonly ok: true; readonly card: FileCard }
  | { readonly ok: false; readonly message: string } {
  if (!isPlainRecord(entry)) {
    return {
      ok: false,
      message: resolve(msg`Card at position ${{ position }} is not a JSON object.`),
    };
  }
  const id = parsePositiveInt(entry.id);
  if (id === null) {
    return {
      ok: false,
      message: resolve(msg`Card at position ${{ position }} must have a positive integer id.`),
    };
  }
  if (typeof entry.title !== "string" || entry.title.trim().length === 0) {
    return {
      ok: false,
      message: resolve(msg`Card #${{ id }} must have a non-empty string title.`),
    };
  }
  const column = parseColumn(entry.column);
  if (column === null) {
    if (typeof entry.column === "string" && entry.column.trim().length > 0) {
      return {
        ok: false,
        message: resolve(msg`Card #${{ id }} has an unknown column "${{ column: entry.column }}".`),
      };
    }
    return {
      ok: false,
      message: resolve(msg`Card #${{ id }} must have a valid column.`),
    };
  }
  return {
    ok: true,
    card: {
      id,
      title: entry.title.trim(),
      notes: parseOptionalNotes(entry.notes),
      column,
      createdAt: parseOptionalTimestamp(entry.createdAt),
      updatedAt: parseOptionalTimestamp(entry.updatedAt),
    },
  };
}

export function parseFileBoard(
  contents: string | null,
  resolve: MessageResolver = mSource,
): FileBoardParse {
  if (contents === null) {
    return { ok: true, document: emptyFileBoardDocument() };
  }
  const withoutBom = contents.startsWith("\uFEFF") ? contents.slice(1) : contents;
  if (withoutBom.trim().length === 0) {
    return { ok: true, document: emptyFileBoardDocument() };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(withoutBom);
  } catch {
    return { ok: false, message: resolve(msg("The board file is not valid JSON.")) };
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, message: resolve(msg("The board file must contain a JSON object.")) };
  }

  if ("version" in parsed && parsed.version !== undefined && parsed.version !== 1) {
    return {
      ok: false,
      message: resolve(
        msg`Unsupported board file version: ${{ version: String(parsed.version) }}.`,
      ),
    };
  }

  if (!Array.isArray(parsed.cards)) {
    return { ok: false, message: resolve(msg('The board file must have a "cards" array.')) };
  }

  const cards: FileCard[] = [];
  const rawCards: Array<Record<string, unknown>> = [];
  const seenIds = new Set<number>();
  let highestId = 0;

  for (let index = 0; index < parsed.cards.length; index++) {
    const entry = parsed.cards[index];
    const result = parseCardEntry(entry, index + 1, resolve);
    if (!result.ok) return result;
    if (seenIds.has(result.card.id)) {
      return {
        ok: false,
        message: resolve(
          msg`Duplicate card id #${{ id: result.card.id }} (at position ${{ position: index + 1 }}).`,
        ),
      };
    }
    seenIds.add(result.card.id);
    if (result.card.id > highestId) highestId = result.card.id;
    cards.push(result.card);
    rawCards.push({ ...(entry as Record<string, unknown>) });
  }

  const declaredNextId = parsePositiveInt(parsed.nextId) ?? 1;
  const nextId = Math.max(declaredNextId, highestId + 1);

  return {
    ok: true,
    document: {
      cards,
      nextId,
      raw: { ...parsed, cards: rawCards },
    },
  };
}

function rawCardsById(
  raw: Readonly<Record<string, unknown>>,
): Map<number, Record<string, unknown>> {
  const map = new Map<number, Record<string, unknown>>();
  if (!Array.isArray(raw.cards)) return map;
  for (const entry of raw.cards) {
    if (!isPlainRecord(entry)) continue;
    const id = parsePositiveInt(entry.id);
    if (id !== null && !map.has(id)) {
      map.set(id, entry);
    }
  }
  return map;
}

function canonicalRawCard(card: FileCard): Record<string, unknown> {
  return {
    id: card.id,
    title: card.title,
    notes: card.notes,
    column: card.column,
    ...(card.createdAt !== null ? { createdAt: card.createdAt } : {}),
    ...(card.updatedAt !== null ? { updatedAt: card.updatedAt } : {}),
  };
}

function rawCardMatches(rawCard: Record<string, unknown>, card: FileCard): boolean {
  return (
    parsePositiveInt(rawCard.id) === card.id &&
    typeof rawCard.title === "string" &&
    rawCard.title.trim() === card.title &&
    parseOptionalNotes(rawCard.notes) === card.notes &&
    parseColumn(rawCard.column) === card.column &&
    parseOptionalTimestamp(rawCard.createdAt) === card.createdAt &&
    parseOptionalTimestamp(rawCard.updatedAt) === card.updatedAt
  );
}

export function serializeFileBoard(document: FileBoardDocument): string {
  const rawById = rawCardsById(document.raw);
  const serializedCards = document.cards.map((card) => {
    const rawCard = rawById.get(card.id);
    if (rawCard === undefined) return canonicalRawCard(card);
    if (rawCardMatches(rawCard, card)) return rawCard;
    return { ...rawCard, ...canonicalRawCard(card) };
  });

  const {
    version: _version,
    about: _about,
    nextId: _nextId,
    cards: _cards,
    ...extraRoot
  } = document.raw;

  const output = {
    version: 1,
    about: FILE_BOARD_ABOUT,
    nextId: document.nextId,
    ...extraRoot,
    cards: serializedCards,
  };
  return `${JSON.stringify(output, null, 2)}\n`;
}

function cloneRawCards(document: FileBoardDocument): Array<Record<string, unknown>> {
  const rawById = rawCardsById(document.raw);
  return document.cards.map((card) => {
    const existing = rawById.get(card.id);
    return existing !== undefined ? { ...existing } : canonicalRawCard(card);
  });
}

export function applyFileBoardChange(
  document: FileBoardDocument,
  change: FileBoardChange,
  now: string,
  resolve: MessageResolver = mSource,
): FileBoardParse {
  switch (change.kind) {
    case "add": {
      const title = change.title.trim();
      if (title.length === 0) {
        return { ok: false, message: resolve(msg("Enter a title for the card.")) };
      }
      if (!VALID_COLUMNS.has(change.column)) {
        return {
          ok: false,
          message: resolve(msg`Unknown column "${{ column: change.column }}".`),
        };
      }
      let highestId = 0;
      for (const card of document.cards) {
        if (card.id > highestId) highestId = card.id;
      }
      const id = Math.max(document.nextId, highestId + 1);
      const notes = change.notes ?? "";
      const added: FileCard = {
        id,
        title,
        notes,
        column: change.column,
        createdAt: now,
        updatedAt: now,
      };
      const rawCards = cloneRawCards(document);
      rawCards.push(canonicalRawCard(added));
      return {
        ok: true,
        document: {
          cards: [...document.cards, added],
          nextId: id + 1,
          raw: { ...document.raw, cards: rawCards },
        },
      };
    }

    case "move": {
      const index = document.cards.findIndex((card) => card.id === change.id);
      if (index === -1) {
        return { ok: false, message: resolve(msg("This card no longer exists.")) };
      }
      if (!VALID_COLUMNS.has(change.column)) {
        return {
          ok: false,
          message: resolve(msg`Unknown column "${{ column: change.column }}".`),
        };
      }
      const current = document.cards[index]!;
      const updated: FileCard = {
        ...current,
        column: change.column,
        updatedAt: now,
      };
      const cards = [...document.cards];
      cards[index] = updated;
      const rawCards = cloneRawCards(document);
      rawCards[index] = {
        ...rawCards[index],
        column: change.column,
        updatedAt: now,
      };
      return {
        ok: true,
        document: {
          cards,
          nextId: document.nextId,
          raw: { ...document.raw, cards: rawCards },
        },
      };
    }

    case "edit": {
      const index = document.cards.findIndex((card) => card.id === change.id);
      if (index === -1) {
        return { ok: false, message: resolve(msg("This card no longer exists.")) };
      }
      let nextTitle: string | undefined;
      if (change.title !== undefined) {
        nextTitle = change.title.trim();
        if (nextTitle.length === 0) {
          return { ok: false, message: resolve(msg("Enter a title for the card.")) };
        }
      }
      const current = document.cards[index]!;
      const updated: FileCard = {
        ...current,
        ...(nextTitle !== undefined ? { title: nextTitle } : {}),
        ...(change.notes !== undefined ? { notes: change.notes } : {}),
        updatedAt: now,
      };
      const cards = [...document.cards];
      cards[index] = updated;
      const rawCards = cloneRawCards(document);
      rawCards[index] = {
        ...rawCards[index],
        ...(nextTitle !== undefined ? { title: nextTitle } : {}),
        ...(change.notes !== undefined ? { notes: change.notes } : {}),
        updatedAt: now,
      };
      return {
        ok: true,
        document: {
          cards,
          nextId: document.nextId,
          raw: { ...document.raw, cards: rawCards },
        },
      };
    }

    case "remove": {
      const index = document.cards.findIndex((card) => card.id === change.id);
      if (index === -1) {
        return { ok: false, message: resolve(msg("This card no longer exists.")) };
      }
      const cards = document.cards.filter((_, i) => i !== index);
      const rawCards = cloneRawCards(document).filter((_, i) => i !== index);
      return {
        ok: true,
        document: {
          cards,
          nextId: document.nextId,
          raw: { ...document.raw, cards: rawCards },
        },
      };
    }
  }
}

function timestampMs(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

export function buildFileBoardColumns(
  document: FileBoardDocument,
  moving: ReadonlyMap<number, BoardColumnId>,
): Readonly<Record<BoardColumnId, ReadonlyArray<FileBoardCard>>> {
  const columns: Record<BoardColumnId, FileBoardCard[]> = {
    backlog: [],
    todo: [],
    doing: [],
    review: [],
    done: [],
  };

  const ordered = document.cards.toSorted((left, right) => {
    const leftMs = timestampMs(left.updatedAt);
    const rightMs = timestampMs(right.updatedAt);
    if (leftMs !== null && rightMs !== null) {
      if (rightMs !== leftMs) return rightMs - leftMs;
    } else if (leftMs !== null) {
      return -1;
    } else if (rightMs !== null) {
      return 1;
    }
    return right.id - left.id;
  });

  for (const card of ordered) {
    const pendingColumn = moving.get(card.id);
    const column = pendingColumn ?? card.column;
    columns[column].push({
      key: String(card.id),
      card,
      column,
      moving: pendingColumn !== undefined,
    });
  }

  return columns;
}
