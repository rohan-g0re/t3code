// oxlint-disable t3code/no-mock-soup-in-tests, t3code/require-disposable-render -- drives the real FileBoardPanel, useFileBoard, and logic in a real browser; only readFile/writeFile and write-scope permission are faked, as in BoardPanel.browser.test.tsx
import "~/index.css";

import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  type ProjectReadFileInput,
  type ProjectReadFileResult,
  type ProjectWriteFileInput,
  type ProjectWriteFileResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent, type Locator } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ToastProvider, toastManager } from "../ui/toast";
import { BOARD_COLUMN_IDS, type BoardColumnId } from "./board.logic";
import { FILE_BOARD_PATH } from "./fileBoard.logic";
import { resetFileBoardStore } from "./fileBoardStore";

interface FakeFileRecord {
  contents: string | null;
  truncated?: boolean;
  readOnly?: boolean;
}

const ENVIRONMENT_ID = EnvironmentId.make("env-file-board");
const WORKSPACE_ROOT = "/workspace/local-project";

const canWriteScopeAtom = Atom.make(true).pipe(Atom.keepAlive);

const state = vi.hoisted(() => ({
  file: { contents: null as string | null, truncated: false, readOnly: false } as FakeFileRecord,
  readError: null as Error | null,
  writeError: null as Error | null,
  readCalls: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly input: ProjectReadFileInput;
  }>,
  writeCalls: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly input: ProjectWriteFileInput;
  }>,
  readAtoms: new Map<string, Atom.Atom<unknown>>(),
  addedToastIds: [] as Array<ReturnType<typeof toastManager.add>>,
}));

function readAtomKey(target: {
  readonly environmentId: EnvironmentId;
  readonly input: ProjectReadFileInput;
}): string {
  return JSON.stringify([
    target.environmentId,
    target.input.cwd,
    target.input.relativePath,
    target.input.allowMissing ?? false,
  ]);
}

vi.mock(import("~/state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      readFile: ((target: {
        readonly environmentId: EnvironmentId;
        readonly input: ProjectReadFileInput;
      }) => {
        const key = readAtomKey(target);
        let atom = state.readAtoms.get(key);
        if (atom === undefined) {
          atom = Atom.make(
            Effect.suspend((): Effect.Effect<ProjectReadFileResult, Error> => {
              state.readCalls.push(target);
              if (state.readError !== null) {
                return Effect.fail(state.readError);
              }
              if (state.file.contents === null) {
                return Effect.succeed({
                  relativePath: target.input.relativePath,
                  contents: "",
                  byteLength: 0,
                  truncated: false,
                  exists: false,
                  ...(state.file.readOnly ? { readOnly: true } : {}),
                });
              }
              const contents = state.file.contents;
              return Effect.succeed({
                relativePath: target.input.relativePath,
                contents,
                byteLength: new TextEncoder().encode(contents).byteLength,
                truncated: state.file.truncated === true,
                exists: true,
                ...(state.file.readOnly ? { readOnly: true } : {}),
              });
            }),
          );
          state.readAtoms.set(key, atom);
        }
        return atom;
      }) as never,
      writeFile: {
        ...actual.projectEnvironment.writeFile,
        run: (
          _registry: AtomRegistry.AtomRegistry,
          request: {
            readonly environmentId: EnvironmentId;
            readonly input: ProjectWriteFileInput;
          },
        ): Effect.Effect<ProjectWriteFileResult, Error> =>
          Effect.suspend(() => {
            state.writeCalls.push(request);
            if (state.writeError !== null) {
              const error = state.writeError;
              state.writeError = null;
              return Effect.fail(error);
            }
            state.file.contents = request.input.contents;
            return Effect.succeed({ relativePath: request.input.relativePath });
          }),
      } as never,
    },
  };
});

vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentScope: () => useAtomValue(canWriteScopeAtom),
  };
});

import { FileBoardPanel } from "./FileBoardPanel";

function boardJson(
  cards: ReadonlyArray<{
    readonly id: number;
    readonly title: string;
    readonly notes?: string;
    readonly column: BoardColumnId;
    readonly createdAt?: string;
    readonly updatedAt?: string;
  }>,
  nextId?: number,
): string {
  const maxId = cards.reduce((highest, card) => Math.max(highest, card.id), 0);
  return `${JSON.stringify(
    {
      version: 1,
      nextId: nextId ?? maxId + 1,
      cards: cards.map((card) => ({
        id: card.id,
        title: card.title,
        notes: card.notes ?? "",
        column: card.column,
        createdAt: card.createdAt ?? "2026-12-30T10:00:00.000Z",
        updatedAt: card.updatedAt ?? "2026-12-30T10:00:00.000Z",
      })),
    },
    null,
    2,
  )}\n`;
}

function setup(options: { contents?: string | null; canWrite?: boolean; readOnly?: boolean } = {}) {
  resetFileBoardStore();
  state.file = {
    contents: options.contents ?? null,
    truncated: false,
    readOnly: options.readOnly === true,
  };
  state.readError = null;
  state.writeError = null;
  state.readCalls = [];
  state.writeCalls = [];
  state.readAtoms.clear();

  const registry = AtomRegistry.make();
  registry.set(canWriteScopeAtom, options.canWrite ?? true);

  const originalToastAdd = toastManager.add.bind(toastManager);
  const toastAddSpy = vi.spyOn(toastManager, "add").mockImplementation((toastOptions) => {
    const id = originalToastAdd(toastOptions);
    state.addedToastIds.push(id);
    return id;
  });

  return {
    registry,
    [Symbol.dispose]: () => {
      toastAddSpy.mockRestore();
      for (const id of state.addedToastIds.splice(0)) {
        toastManager.close(id);
      }
      resetFileBoardStore();
      state.readAtoms.clear();
      registry.dispose();
    },
  };
}

function makePanelContainer(widthPx: number, heightPx: number): HTMLDivElement {
  const container = document.createElement("div");
  container.style.width = `${widthPx}px`;
  container.style.height = `${heightPx}px`;
  container.style.display = "flex";
  container.style.flexDirection = "column";
  container.style.overflow = "hidden";
  return container;
}

function columnSection(container: HTMLElement, column: BoardColumnId): HTMLElement {
  const section = container.querySelector<HTMLElement>(`[data-board-column="${column}"]`);
  expect(section, `expected column "${column}"`).not.toBeNull();
  return section!;
}

function cardKeysInColumn(container: HTMLElement, column: BoardColumnId): string[] {
  return Array.from(
    columnSection(container, column).querySelectorAll<HTMLElement>("[data-board-card-key]"),
    (node) => node.dataset.boardCardKey ?? "",
  );
}

function cardActivator(container: HTMLElement, id: number): Locator {
  const key = String(id);
  const card = Array.from(container.querySelectorAll<HTMLElement>("[data-board-card-key]")).find(
    (node) => node.dataset.boardCardKey === key,
  );
  const activator = card?.querySelector<HTMLElement>('[role="button"]') ?? null;
  expect(activator, `expected card activator for #${id}`).not.toBeNull();
  return page.elementLocator(activator!);
}

async function dragCardToColumn(source: Locator, targetColumn: Locator) {
  await userEvent.hover(source, { position: { x: 20, y: 20 } });
  await commands.pointerDown();
  try {
    // Exceed BoardPointerSensor's 6 px activation constraint, then move into the droppable column.
    await userEvent.hover(source, { position: { x: 40, y: 20 }, force: true });
    await userEvent.hover(targetColumn, { position: { x: 80, y: 80 }, force: true });
  } finally {
    await commands.pointerUp();
  }
}

afterEach(async () => {
  await page.viewport(1280, 800);
});

describe("FileBoardPanel", () => {
  it("shows five empty columns for a project with no board file and writes nothing", async () => {
    using env = setup({ contents: null });

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <FileBoardPanel environmentId={ENVIRONMENT_ID} workspaceRoot={WORKSPACE_ROOT} visible />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    await expect.element(screen.getByText(FILE_BOARD_PATH, { exact: true })).toBeVisible();
    await expect.poll(() => state.readCalls.length).toBeGreaterThanOrEqual(1);

    for (const columnId of BOARD_COLUMN_IDS) {
      expect(cardKeysInColumn(screen.container, columnId)).toEqual([]);
    }
    expect(state.writeCalls).toHaveLength(0);
    expect(state.file.contents).toBeNull();
    expect(state.readCalls[0]?.input).toEqual({
      cwd: WORKSPACE_ROOT,
      relativePath: FILE_BOARD_PATH,
      allowMissing: true,
    });
  });

  it("adds a card and writes valid JSON with version, about, nextId, and the new card", async () => {
    using env = setup({ contents: null });

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <FileBoardPanel environmentId={ENVIRONMENT_ID} workspaceRoot={WORKSPACE_ROOT} visible />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    const todoColumn = page.elementLocator(columnSection(screen.container, "todo"));
    await userEvent.click(todoColumn.getByRole("button", { name: "Add card" }));
    await userEvent.fill(
      todoColumn.getByRole("textbox", { name: "New card title in Todo" }),
      "Ship local file board",
    );
    await userEvent.click(todoColumn.getByRole("button", { name: "Add", exact: true }));

    await expect.element(todoColumn.getByText("Ship local file board")).toBeVisible();
    await expect.element(todoColumn.getByText("#1", { exact: true })).toBeVisible();
    expect(cardKeysInColumn(screen.container, "todo")).toEqual(["1"]);

    expect(state.writeCalls).toHaveLength(1);
    const written = state.file.contents;
    expect(written).not.toBeNull();
    expect(written!.endsWith("\n")).toBe(true);
    const parsed = JSON.parse(written!) as {
      version: number;
      about: string;
      nextId: number;
      cards: Array<{
        id: number;
        title: string;
        notes: string;
        column: string;
        createdAt: string;
        updatedAt: string;
      }>;
    };
    expect(parsed.version).toBe(1);
    expect(typeof parsed.about).toBe("string");
    expect(parsed.about.length).toBeGreaterThan(20);
    expect(parsed.nextId).toBe(2);
    expect(parsed.cards).toHaveLength(1);
    expect(parsed.cards[0]).toMatchObject({
      id: 1,
      title: "Ship local file board",
      notes: "",
      column: "todo",
    });
    expect(parsed.cards[0]?.createdAt).toBeTruthy();
    expect(parsed.cards[0]?.updatedAt).toBeTruthy();
  });

  it("moves a card by menu and by dragging across columns", async () => {
    using env = setup({
      contents: boardJson([
        { id: 1, title: "Move by menu", column: "backlog" },
        { id: 2, title: "Move by drag", column: "todo" },
      ]),
    });

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <FileBoardPanel environmentId={ENVIRONMENT_ID} workspaceRoot={WORKSPACE_ROOT} visible />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    await expect.element(screen.getByText("Move by menu")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Move to: #1" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Review" }));

    await expect.poll(() => cardKeysInColumn(screen.container, "review")).toEqual(["1"]);
    expect(cardKeysInColumn(screen.container, "backlog")).toEqual([]);

    await dragCardToColumn(
      cardActivator(screen.container, 2),
      page.elementLocator(columnSection(screen.container, "doing")),
    );

    await expect.poll(() => cardKeysInColumn(screen.container, "doing")).toEqual(["2"]);
    expect(cardKeysInColumn(screen.container, "todo")).toEqual([]);

    const saved = JSON.parse(state.file.contents!) as {
      cards: Array<{ id: number; column: string }>;
    };
    expect(saved.cards.find((card) => card.id === 1)?.column).toBe("review");
    expect(saved.cards.find((card) => card.id === 2)?.column).toBe("doing");
  });

  it("edits title and notes in the dialog, keeps typed text on failed save, and preserves edits across background re-reads", async () => {
    using env = setup({
      contents: boardJson([
        {
          id: 1,
          title: "Initial title",
          notes: "First line\nSecond line\nThird line",
          column: "doing",
        },
      ]),
    });

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <FileBoardPanel environmentId={ENVIRONMENT_ID} workspaceRoot={WORKSPACE_ROOT} visible />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    await expect.element(screen.getByText("Initial title")).toBeVisible();

    await userEvent.click(cardActivator(screen.container, 1));
    await expect.element(page.getByRole("dialog")).toBeVisible();

    const titleInput = page.getByLabelText("Title");
    const notesInput = page.getByLabelText("Notes");
    await userEvent.clear(titleInput);
    await userEvent.fill(titleInput, "Updated title");
    await userEvent.clear(notesInput);
    await userEvent.fill(notesInput, "Remember to check edge cases\nVerify mobile layout");

    // An external change arriving via background re-read must not overwrite what is typed.
    state.file.contents = boardJson([
      {
        id: 1,
        title: "Changed externally while editing",
        notes: "External notes",
        column: "review",
      },
    ]);
    document.dispatchEvent(new Event("visibilitychange"));
    await expect.poll(() => cardKeysInColumn(screen.container, "review")).toEqual(["1"]);
    await expect.element(titleInput).toHaveValue("Updated title");
    await expect
      .element(notesInput)
      .toHaveValue("Remember to check edge cases\nVerify mobile layout");

    // Simulate a failed write: dialog must stay open with typed text and show the error.
    state.writeError = new Error("Permission denied");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect.element(page.getByText("Permission denied")).toBeVisible();
    await expect.element(titleInput).toHaveValue("Updated title");
    await expect
      .element(notesInput)
      .toHaveValue("Remember to check edge cases\nVerify mobile layout");

    // A file damaged meanwhile is not written, and the dialog survives the board's error screen.
    const intact = state.file.contents;
    state.file.contents = "{ damaged";
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect.element(screen.getByText("Could not load board")).toBeInTheDocument();
    await expect.element(titleInput).toHaveValue("Updated title");
    expect(state.file.contents).toBe("{ damaged");
    state.file.contents = intact;
    await expect.element(page.getByRole("button", { name: "Save" })).toBeEnabled();

    // Save succeeds on retry, keeping the column moved externally while editing.
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

    await expect.element(screen.getByText("Updated title")).toBeVisible();
    const saved = JSON.parse(state.file.contents!) as {
      cards: Array<{ id: number; title: string; notes: string; column: string }>;
    };
    expect(saved.cards[0]).toMatchObject({
      id: 1,
      title: "Updated title",
      notes: "Remember to check edge cases\nVerify mobile layout",
      column: "review",
    });
  });

  it("deletes a card only after confirming inside the dialog", async () => {
    using env = setup({
      contents: boardJson([
        { id: 1, title: "Card to remove", column: "backlog" },
        { id: 2, title: "Card to keep", column: "todo" },
      ]),
    });

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <FileBoardPanel environmentId={ENVIRONMENT_ID} workspaceRoot={WORKSPACE_ROOT} visible />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    await expect.element(screen.getByText("Card to remove")).toBeVisible();

    await userEvent.click(cardActivator(screen.container, 1));
    await userEvent.click(page.getByRole("button", { name: "Delete" }));

    // First click asks for confirmation without writing yet.
    await expect.element(page.getByText("Delete this card? This cannot be undone.")).toBeVisible();
    expect(state.writeCalls).toHaveLength(0);

    // Backing out keeps the card untouched.
    await userEvent.click(page.getByRole("button", { name: "Keep card" }));
    await expect.element(page.getByRole("button", { name: "Save" })).toBeVisible();
    expect(state.writeCalls).toHaveLength(0);

    // Confirming removes the card from the board and file.
    await userEvent.click(page.getByRole("button", { name: "Delete" }));
    await userEvent.click(page.getByRole("button", { name: "Confirm delete" }));

    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await expect.poll(() => cardKeysInColumn(screen.container, "backlog")).toEqual([]);
    expect(cardKeysInColumn(screen.container, "todo")).toEqual(["2"]);

    const saved = JSON.parse(state.file.contents!) as { cards: Array<{ id: number }> };
    expect(saved.cards.map((card) => card.id)).toEqual([2]);
  });

  it("picks up a card added outside by an agent on its own", async () => {
    using env = setup({
      contents: boardJson([{ id: 1, title: "Existing card", column: "backlog" }]),
    });

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <FileBoardPanel environmentId={ENVIRONMENT_ID} workspaceRoot={WORKSPACE_ROOT} visible />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    await expect.element(screen.getByText("Existing card")).toBeVisible();

    // Another agent writes to the file while the board is open.
    state.file.contents = boardJson([
      { id: 1, title: "Existing card", column: "backlog" },
      { id: 2, title: "Added by external agent", column: "doing" },
    ]);

    await expect
      .element(screen.getByText("Added by external agent"), { timeout: 8_000 })
      .toBeVisible();
    expect(cardKeysInColumn(screen.container, "doing")).toEqual(["2"]);
  });

  it("preserves a card added outside just before a move when writing", async () => {
    using env = setup({
      contents: boardJson([{ id: 1, title: "My card", column: "backlog" }]),
    });

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <FileBoardPanel environmentId={ENVIRONMENT_ID} workspaceRoot={WORKSPACE_ROOT} visible />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    await expect.element(screen.getByText("My card")).toBeVisible();

    // Before the user moves #1, an external agent adds #2 directly to the file.
    state.file.contents = boardJson(
      [
        { id: 1, title: "My card", column: "backlog" },
        { id: 2, title: "Concurrent agent card", column: "todo" },
      ],
      3,
    );

    await userEvent.click(screen.getByRole("button", { name: "Move to: #1" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Doing" }));

    await expect.poll(() => cardKeysInColumn(screen.container, "doing")).toEqual(["1"]);
    await expect.element(screen.getByText("Concurrent agent card")).toBeVisible();
    expect(cardKeysInColumn(screen.container, "todo")).toEqual(["2"]);

    const saved = JSON.parse(state.file.contents!) as {
      nextId: number;
      cards: Array<{ id: number; column: string; title: string }>;
    };
    expect(saved.nextId).toBe(3);
    expect(saved.cards).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 1, title: "My card", column: "doing" }),
        expect.objectContaining({ id: 2, title: "Concurrent agent card", column: "todo" }),
      ]),
    );
  });

  it("shows the exact error and file name for an invalid board file and writes nothing", async () => {
    using env = setup({
      contents: JSON.stringify({
        version: 1,
        nextId: 2,
        cards: [{ id: 1, title: "Broken card", column: "archived" }],
      }),
    });

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <FileBoardPanel environmentId={ENVIRONMENT_ID} workspaceRoot={WORKSPACE_ROOT} visible />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(900, 600) },
    );

    await expect.element(screen.getByText("Could not load board")).toBeVisible();
    await expect
      .element(screen.getByText('Card #1 has an unknown column "archived".'))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    expect(screen.container.textContent).toContain(FILE_BOARD_PATH);
    expect(screen.container.querySelectorAll("[data-board-column]")).toHaveLength(0);
    expect(state.writeCalls).toHaveLength(0);
  });

  it("reverts a moved card and shows an error toast when writing fails", async () => {
    using env = setup({
      contents: boardJson([{ id: 1, title: "Failing move", column: "backlog" }]),
    });

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <FileBoardPanel environmentId={ENVIRONMENT_ID} workspaceRoot={WORKSPACE_ROOT} visible />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    await expect.element(screen.getByText("Failing move")).toBeVisible();

    state.writeError = new Error("Disk is full");
    await userEvent.click(screen.getByRole("button", { name: "Move to: #1" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Doing" }));

    await expect.element(page.getByText("Could not move #1")).toBeVisible();
    await expect.element(page.getByText("Disk is full")).toBeVisible();
    expect(cardKeysInColumn(screen.container, "backlog")).toEqual(["1"]);
    expect(cardKeysInColumn(screen.container, "doing")).toEqual([]);
  });

  it("disables adding, moving, editing, and deleting when write permission is absent", async () => {
    using env = setup({
      canWrite: false,
      contents: boardJson([
        { id: 1, title: "Read-only card", notes: "Cannot edit this", column: "backlog" },
      ]),
    });

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <FileBoardPanel environmentId={ENVIRONMENT_ID} workspaceRoot={WORKSPACE_ROOT} visible />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    await expect.element(screen.getByText("Read-only card")).toBeVisible();

    expect(screen.container.querySelectorAll('button[aria-label^="Move to:"]')).toHaveLength(0);
    expect(
      Array.from(screen.container.querySelectorAll("button")).filter((button) =>
        button.textContent?.includes("Add card"),
      ),
    ).toHaveLength(0);

    // Dragging does not move the card or trigger any write.
    await dragCardToColumn(
      cardActivator(screen.container, 1),
      page.elementLocator(columnSection(screen.container, "doing")),
    );
    expect(cardKeysInColumn(screen.container, "backlog")).toEqual(["1"]);
    expect(cardKeysInColumn(screen.container, "doing")).toEqual([]);

    // Clicking opens the dialog in read-only mode with no Save or Delete actions.
    await userEvent.click(cardActivator(screen.container, 1));
    await expect.element(page.getByRole("dialog")).toBeVisible();
    await expect.element(page.getByText("This board is read-only.")).toBeVisible();
    await expect.element(page.getByLabelText("Title")).toHaveAttribute("readonly");
    await expect.element(page.getByLabelText("Notes")).toHaveAttribute("readonly");
    expect(page.getByRole("button", { name: "Save" }).query()).toBeNull();
    expect(page.getByRole("button", { name: "Delete" }).query()).toBeNull();
    await expect.element(page.getByText("Close", { exact: true })).toBeVisible();

    expect(state.writeCalls).toHaveLength(0);
  });

  it("renders cleanly at 1100 px and 420 px wide and opens the card dialog cleanly", async () => {
    using env = setup({
      contents: boardJson([
        {
          id: 1,
          title: "Document local setup steps for new contributors",
          notes:
            "Include Node version, pnpm install, and troubleshooting for Windows paths.\nKeep examples short.",
          column: "backlog",
          updatedAt: "2026-12-30T09:00:00.000Z",
        },
        {
          id: 2,
          title: "Add keyboard shortcut to jump to search",
          notes: "",
          column: "backlog",
          updatedAt: "2026-12-30T08:30:00.000Z",
        },
        {
          id: 3,
          title: "Support CSV export for weekly summary report",
          notes:
            "Escape commas and quotes per RFC 4180.\nVerify Excel opens UTF-8 with BOM cleanly.",
          column: "todo",
          updatedAt: "2026-12-30T09:30:00.000Z",
        },
        {
          id: 4,
          title: "Refine dark-mode contrast on secondary badges",
          notes:
            "Check AA contrast ratio on muted surfaces and hover states.\nCompare against sidebar chips.",
          column: "doing",
          updatedAt: "2026-12-30T10:15:00.000Z",
        },
        {
          id: 5,
          title: "Debounce workspace file watcher bursts",
          notes: "Batch rapid saves from formatters so the UI refreshes once.",
          column: "review",
          updatedAt: "2026-12-30T10:40:00.000Z",
        },
        {
          id: 6,
          title: "Migrate project settings schema to v2",
          notes: "Added backward-compatible defaults and round-trip unit tests.",
          column: "done",
          updatedAt: "2026-12-30T11:00:00.000Z",
        },
      ]),
    });

    await page.viewport(1100, 680);
    const container = makePanelContainer(1100, 680);

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <FileBoardPanel environmentId={ENVIRONMENT_ID} workspaceRoot={WORKSPACE_ROOT} visible />
        </ToastProvider>
      </RegistryContext>,
      { container },
    );

    await expect
      .element(screen.getByText("Document local setup steps for new contributors"))
      .toBeVisible();

    const backlog = columnSection(screen.container, "backlog");
    const scroller = backlog.parentElement!;
    await expect.poll(() => scroller.clientWidth).toBeGreaterThanOrEqual(1080);

    const wideShot = await page.screenshot({ save: false, base64: true });
    expect(wideShot.length).toBeGreaterThan(0);

    // Open card #4 in the dialog and verify layout.
    await userEvent.click(cardActivator(screen.container, 4));
    await expect.element(page.getByRole("dialog")).toBeVisible();
    await expect
      .element(page.getByLabelText("Title"))
      .toHaveValue("Refine dark-mode contrast on secondary badges");

    const dialogShot = await page.screenshot({ save: false, base64: true });
    expect(dialogShot.length).toBeGreaterThan(0);

    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

    // Narrow layout at 420 px wide.
    await page.viewport(420, 640);
    container.style.width = "420px";
    container.style.height = "640px";

    await expect.poll(() => scroller.clientWidth).toBeLessThanOrEqual(420);
    expect(scroller.scrollWidth).toBeGreaterThan(scroller.clientWidth);

    const narrowShot = await page.screenshot({ save: false, base64: true });
    expect(narrowShot.length).toBeGreaterThan(0);
  });
});
