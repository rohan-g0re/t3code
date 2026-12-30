// oxlint-disable t3code/no-mock-soup-in-tests, t3code/require-disposable-render -- drives the real board in a real browser; only the server calls behind it are faked, as in IssuesPage.browser.test.tsx
import "~/index.css";

import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueCapabilities,
  type IssueCreateInput,
  type IssueCreateResult,
  type IssueDetail,
  type IssueListEntry,
  type IssueListResult,
  type IssueRef,
  type IssueSetStateInput,
  type IssueState,
  type IssueTrackerSummary,
  type IssueUpdateInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent, type Locator } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { IssueListTarget } from "~/state/issues";
import { ToastProvider, toastManager } from "../ui/toast";
import { boardCardKey, type BoardColumnId } from "./board.logic";
import { useBoardOverridesStore } from "./boardOverrides";

interface MockListState {
  readonly answers: ReadonlyArray<readonly [EnvironmentId, IssueListResult]>;
  readonly error: string | null;
  readonly isPending: boolean;
}

type CommandCall<Input> = {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
};

const ENVIRONMENT_ID = EnvironmentId.make("env-1");
const PROJECT_ID = ProjectId.make("project-1");
const GITHUB = IssueTrackerKind.make("github");

const OPEN_STATE: IssueState = { category: "open", name: "Open" };
const COMPLETED_STATE: IssueState = {
  category: "closed",
  name: "Completed",
  closeReason: "completed",
};
const NOT_PLANNED_STATE: IssueState = {
  category: "closed",
  name: "Not planned",
  closeReason: "not-planned",
};
const GITHUB_STATES: ReadonlyArray<IssueState> = [OPEN_STATE, COMPLETED_STATE, NOT_PLANNED_STATE];

const FULL_CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: true,
  templates: true,
  linkedPullRequests: true,
  events: true,
  search: true,
};

const EMPTY_LIST_STATE: MockListState = {
  answers: [],
  error: null,
  isPending: false,
};

const openListAtom = Atom.make<MockListState>(EMPTY_LIST_STATE).pipe(Atom.keepAlive);
const closedListAtom = Atom.make<MockListState>(EMPTY_LIST_STATE).pipe(Atom.keepAlive);
const idleListAtom = Atom.make<MockListState>(EMPTY_LIST_STATE).pipe(Atom.keepAlive);
const canWriteCreateAtom = Atom.make(true).pipe(Atom.keepAlive);
const canWriteLabelsAtom = Atom.make(true).pipe(Atom.keepAlive);
const canWriteStateAtom = Atom.make(true).pipe(Atom.keepAlive);

const state = vi.hoisted(() => ({
  registry: null as unknown as AtomRegistry.AtomRegistry,
  details: new Map<string, AsyncResult.AsyncResult<IssueDetail, Error>>(),
  createIssue:
    vi.fn<
      (
        request: CommandCall<IssueCreateInput>,
      ) => Promise<AsyncResult.AsyncResult<IssueCreateResult, Error>>
    >(),
  updateIssue:
    vi.fn<
      (request: CommandCall<IssueUpdateInput>) => Promise<AsyncResult.AsyncResult<void, Error>>
    >(),
  setIssueState:
    vi.fn<
      (request: CommandCall<IssueSetStateInput>) => Promise<AsyncResult.AsyncResult<void, Error>>
    >(),
  oweDetailRefresh: vi.fn(),
  refreshLists: vi.fn<(environmentId: EnvironmentId) => void>(),
  onRefreshLists: null as ((environmentId: EnvironmentId) => void) | null,
  onListAction: null as
    | ((kind: "open" | "closed", mode: "refresh" | "reload" | "retry") => void)
    | null,
  addedToastIds: [] as Array<ReturnType<typeof toastManager.add>>,
}));

function detailLookupKey(ref: Pick<IssueRef, "tracker" | "host" | "scope" | "key">): string {
  return boardCardKey({
    tracker: ref.tracker,
    host: ref.host ?? "github.com",
    scope: ref.scope,
    key: ref.key,
  });
}

vi.mock(import("~/state/issues"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    issueEnvironment: {
      ...actual.issueEnvironment,
      create: {
        ...actual.issueEnvironment.create,
        permissionAtom: () => canWriteCreateAtom,
      },
      update: {
        ...actual.issueEnvironment.update,
        permissionAtom: () => canWriteLabelsAtom,
      },
      setState: {
        ...actual.issueEnvironment.setState,
        permissionAtom: () => canWriteStateAtom,
      },
      detail: ((target: { readonly environmentId: EnvironmentId; readonly input: IssueRef }) =>
        Atom.make(() => {
          const match = state.details.get(detailLookupKey(target.input));
          return (
            match ??
            AsyncResult.failure(
              Cause.fail(new Error(`Missing fake issue detail for ${target.input.key}`)),
            )
          );
        })) as never,
      oweDetailRefresh: ((registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<unknown>) => {
        state.oweDetailRefresh(registry, atom);
      }) as never,
    },
    useIssueList: (targets: ReadonlyArray<IssueListTarget>) => {
      const targetState = targets[0]?.input.state;
      const listAtom =
        targets.length === 0
          ? idleListAtom
          : targetState === "closed"
            ? closedListAtom
            : openListAtom;
      const listKind: "open" | "closed" = targetState === "closed" ? "closed" : "open";
      const view = useAtomValue(listAtom);
      return {
        answers: view.answers,
        readAnswers: () => state.registry.get(listAtom).answers,
        isPending: view.isPending,
        error: view.error,
        refresh: () => state.onListAction?.(listKind, "refresh"),
        reload: () => state.onListAction?.(listKind, "reload"),
        retry: () => state.onListAction?.(listKind, "retry"),
      };
    },
    refreshIssueLists: (environmentId: EnvironmentId) => {
      state.refreshLists(environmentId);
      state.onRefreshLists?.(environmentId);
    },
  };
});

vi.mock(import("~/state/use-atom-command"), async (original) => {
  const { useAtomCommand } = await original();
  const { issueEnvironment } = await import("~/state/issues");
  return {
    useAtomCommand: (command, options) => {
      if (Object.is(command, issueEnvironment.create)) {
        return state.createIssue as never;
      }
      if (Object.is(command, issueEnvironment.update)) {
        return state.updateIssue as never;
      }
      if (Object.is(command, issueEnvironment.setState)) {
        return state.setIssueState as never;
      }
      return useAtomCommand(command, options);
    },
  };
});

import { BoardPanel } from "./BoardPanel";

function makeTracker(overrides: Partial<IssueTrackerSummary> = {}): IssueTrackerSummary {
  return {
    tracker: GITHUB,
    host: "github.com",
    projectCount: 1,
    capabilities: FULL_CAPABILITIES,
    configured: true,
    detail: null,
    ...overrides,
  };
}

function makeIssue(overrides: Partial<IssueListEntry> = {}): IssueListEntry {
  const key = overrides.key ?? "1";
  return {
    tracker: GITHUB,
    host: "github.com",
    scope: "owner/repo",
    key,
    displayKey: `#${key}`,
    title: `Issue ${key}`,
    url: `https://github.com/owner/repo/issues/${key}`,
    projectId: PROJECT_ID,
    projectTitle: "repo",
    state: OPEN_STATE,
    createdAt: "2026-10-01T09:00:00.000Z",
    updatedAt: "2026-10-01T10:00:00.000Z",
    closedAt: null,
    author: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    ...overrides,
  };
}

function makeDetail(issue: IssueListEntry, overrides: Partial<IssueDetail> = {}): IssueDetail {
  return {
    ...issue,
    writable: true,
    capabilities: FULL_CAPABILITIES,
    viewerPermissions: {
      setState: true,
      comment: true,
      edit: true,
      labels: true,
      assignees: true,
    },
    states: GITHUB_STATES,
    viewer: "octocat",
    body: "",
    comments: [],
    commentsCursor: null,
    events: [],
    linkedPullRequests: [],
    ...overrides,
  };
}

function makeListResult(overrides: Partial<IssueListResult> = {}): IssueListResult {
  return {
    viewers: {},
    trackers: [makeTracker()],
    entries: [],
    errors: [],
    nextCursors: {},
    scopes: [
      {
        projectId: PROJECT_ID,
        tracker: GITHUB,
        host: "github.com",
        scope: "owner/repo",
      },
    ],
    ...overrides,
  };
}

function setup() {
  useBoardOverridesStore.setState({ byScope: {} });
  state.details.clear();
  state.createIssue.mockReset();
  state.updateIssue.mockReset();
  state.setIssueState.mockReset();
  state.oweDetailRefresh.mockReset();
  state.refreshLists.mockReset();
  state.onRefreshLists = null;
  state.onListAction = null;

  state.updateIssue.mockResolvedValue(AsyncResult.success(undefined));
  state.setIssueState.mockResolvedValue(AsyncResult.success(undefined));

  const registry = AtomRegistry.make();
  state.registry = registry;
  const originalToastAdd = toastManager.add.bind(toastManager);
  const toastAddSpy = vi.spyOn(toastManager, "add").mockImplementation((options) => {
    const id = originalToastAdd(options);
    state.addedToastIds.push(id);
    return id;
  });
  registry.set(canWriteCreateAtom, true);
  registry.set(canWriteLabelsAtom, true);
  registry.set(canWriteStateAtom, true);
  registry.set(openListAtom, EMPTY_LIST_STATE);
  registry.set(closedListAtom, EMPTY_LIST_STATE);

  const seedIssues = (
    openEntries: ReadonlyArray<IssueListEntry>,
    closedEntries: ReadonlyArray<IssueListEntry> = [],
    listOverrides: Partial<IssueListResult> = {},
  ) => {
    for (const issue of [...openEntries, ...closedEntries]) {
      state.details.set(boardCardKey(issue), AsyncResult.success(makeDetail(issue)));
    }
    registry.set(openListAtom, {
      answers: [[ENVIRONMENT_ID, makeListResult({ ...listOverrides, entries: [...openEntries] })]],
      error: null,
      isPending: false,
    });
    registry.set(closedListAtom, {
      answers: [
        [ENVIRONMENT_ID, makeListResult({ ...listOverrides, entries: [...closedEntries] })],
      ],
      error: null,
      isPending: false,
    });
  };

  return {
    registry,
    seedIssues,
    [Symbol.dispose]: () => {
      toastAddSpy.mockRestore();
      for (const id of state.addedToastIds.splice(0)) {
        toastManager.close(id);
      }
      useBoardOverridesStore.setState({ byScope: {} });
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

function cardActivator(container: HTMLElement, issue: IssueListEntry): Locator {
  const key = boardCardKey(issue);
  const card = Array.from(container.querySelectorAll<HTMLElement>("[data-board-card-key]")).find(
    (node) => node.dataset.boardCardKey === key,
  );
  const activator = card?.querySelector<HTMLElement>('[role="button"]') ?? null;
  expect(activator, `expected card activator for ${issue.displayKey}`).not.toBeNull();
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

describe("BoardPanel", () => {
  it("places issues into Backlog, Todo, Doing, Review, and Done based on status labels and state", async () => {
    using env = setup();
    const backlogIssue = makeIssue({
      key: "1",
      title: "Unlabeled backlog work",
      labels: [{ name: "bug", color: "d73a4a" }],
    });
    const todoIssue = makeIssue({
      key: "2",
      title: "Queued in todo",
      labels: [{ name: "status:todo", color: "0075ca" }],
    });
    const doingIssue = makeIssue({
      key: "3",
      title: "Actively in progress",
      labels: [{ name: "status:doing", color: "fbca04" }],
    });
    const reviewIssue = makeIssue({
      key: "4",
      title: "Ready for review",
      labels: [{ name: "status:review", color: "5319e7" }],
    });
    const doneIssue = makeIssue({
      key: "5",
      title: "Shipped and closed",
      state: COMPLETED_STATE,
      closedAt: "2026-10-01T11:00:00.000Z",
      labels: [{ name: "status:doing", color: "fbca04" }],
    });

    env.seedIssues([backlogIssue, todoIssue, doingIssue, reviewIssue], [doneIssue]);

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <BoardPanel
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            issuesSupported
            visible
            onOpenIssue={vi.fn()}
          />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    await expect.element(screen.getByText("Unlabeled backlog work")).toBeVisible();
    await expect.element(screen.getByText("owner/repo", { exact: true })).toBeVisible();

    expect(cardKeysInColumn(screen.container, "backlog")).toEqual([boardCardKey(backlogIssue)]);
    expect(cardKeysInColumn(screen.container, "todo")).toEqual([boardCardKey(todoIssue)]);
    expect(cardKeysInColumn(screen.container, "doing")).toEqual([boardCardKey(doingIssue)]);
    expect(cardKeysInColumn(screen.container, "review")).toEqual([boardCardKey(reviewIssue)]);
    expect(cardKeysInColumn(screen.container, "done")).toEqual([boardCardKey(doneIssue)]);

    // Non-status labels render as chips while status:* labels stay hidden from cards.
    await expect.element(screen.getByText("bug", { exact: true })).toBeVisible();
    expect(screen.container.textContent).not.toContain("status:todo");
    expect(screen.container.textContent).not.toContain("status:doing");
    expect(screen.container.textContent).not.toContain("status:review");
  });

  it("drags a card from Backlog to Doing with a real pointer gesture and updates the full label set", async () => {
    using env = setup();
    await page.viewport(1280, 800);

    const issue = makeIssue({
      key: "11",
      title: "Drag me across columns",
      labels: [
        { name: "bug", color: "d73a4a" },
        { name: "priority:high", color: "b60205" },
      ],
    });
    env.seedIssues([issue]);

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <BoardPanel
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            issuesSupported
            visible
            onOpenIssue={vi.fn()}
          />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    await expect.element(screen.getByText("Drag me across columns")).toBeVisible();

    await dragCardToColumn(
      cardActivator(screen.container, issue),
      page.elementLocator(columnSection(screen.container, "doing")),
    );

    await expect
      .poll(() => cardKeysInColumn(screen.container, "doing"))
      .toEqual([boardCardKey(issue)]);
    expect(cardKeysInColumn(screen.container, "backlog")).toEqual([]);

    expect(state.updateIssue).toHaveBeenCalledTimes(1);
    expect(state.updateIssue).toHaveBeenCalledWith({
      environmentId: ENVIRONMENT_ID,
      input: {
        projectId: PROJECT_ID,
        tracker: GITHUB,
        host: "github.com",
        scope: "owner/repo",
        key: "11",
        labels: ["bug", "priority:high", "status:doing"],
      },
    });
    expect(state.setIssueState).not.toHaveBeenCalled();
  });

  it("moves a card to Done via the Move to menu calling setState, and reverts with an error toast when a command fails", async () => {
    using env = setup();
    await page.viewport(1280, 800);

    const okIssue = makeIssue({
      key: "21",
      title: "Finish via menu",
      labels: [
        { name: "feature", color: "0e8a16" },
        { name: "status:review", color: "5319e7" },
      ],
    });
    const failingIssue = makeIssue({
      key: "22",
      title: "Fail on close",
      labels: [{ name: "bug", color: "d73a4a" }],
    });
    env.seedIssues([okIssue, failingIssue]);

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <BoardPanel
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            issuesSupported
            visible
            onOpenIssue={vi.fn()}
          />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    await userEvent.click(screen.getByRole("button", { name: "Move to: #21" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Done" }));

    await expect
      .poll(() => cardKeysInColumn(screen.container, "done"))
      .toEqual([boardCardKey(okIssue)]);
    expect(state.setIssueState).toHaveBeenCalledWith({
      environmentId: ENVIRONMENT_ID,
      input: {
        projectId: PROJECT_ID,
        tracker: GITHUB,
        host: "github.com",
        scope: "owner/repo",
        key: "21",
        state: "Completed",
      },
    });
    expect(state.updateIssue).toHaveBeenCalledWith({
      environmentId: ENVIRONMENT_ID,
      input: {
        projectId: PROJECT_ID,
        tracker: GITHUB,
        host: "github.com",
        scope: "owner/repo",
        key: "21",
        labels: ["feature"],
      },
    });
    // Moving to Done closes the issue first, then strips the status label.
    expect(state.setIssueState.mock.invocationCallOrder[0]).toBeLessThan(
      state.updateIssue.mock.invocationCallOrder[0]!,
    );

    // Now fail setState for the second issue: the card must revert to Backlog and show an error.
    state.setIssueState.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("GitHub rejected closing this issue"))),
    );

    await userEvent.click(screen.getByRole("button", { name: "Move to: #22" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Done" }));

    await expect.element(page.getByText("Could not move #22")).toBeVisible();
    await expect.element(page.getByText("GitHub rejected closing this issue")).toBeVisible();
    expect(cardKeysInColumn(screen.container, "backlog")).toEqual([boardCardKey(failingIssue)]);
    expect(cardKeysInColumn(screen.container, "done")).toEqual([boardCardKey(okIssue)]);
  });

  it("keeps a moved card in its new column when the refreshed listing still returns stale data", async () => {
    using env = setup();
    await page.viewport(1280, 800);

    const staleIssue = makeIssue({
      key: "31",
      title: "Lagging GitHub index",
      labels: [{ name: "bug", color: "d73a4a" }],
      updatedAt: "2026-10-01T10:00:00.000Z",
    });
    env.seedIssues([staleIssue]);

    // Every list refresh answers with a fresh payload that still has the OLD unmoved issue.
    state.onRefreshLists = () => {
      env.registry.set(openListAtom, {
        answers: [[ENVIRONMENT_ID, makeListResult({ entries: [{ ...staleIssue }] })]],
        error: null,
        isPending: false,
      });
      env.registry.set(closedListAtom, {
        answers: [[ENVIRONMENT_ID, makeListResult({ entries: [] })]],
        error: null,
        isPending: false,
      });
    };

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <BoardPanel
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            issuesSupported
            visible
            onOpenIssue={vi.fn()}
          />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    await userEvent.click(screen.getByRole("button", { name: "Move to: #31" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Doing" }));

    await expect.poll(() => state.refreshLists.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(cardKeysInColumn(screen.container, "doing")).toEqual([boardCardKey(staleIssue)]);
    expect(cardKeysInColumn(screen.container, "backlog")).toEqual([]);
  });

  it("adds a card in Todo with label status:todo, shows it before the listing includes it, and warns when GitHub drops the label", async () => {
    using env = setup();
    await page.viewport(1280, 800);

    env.seedIssues([]);
    const createdIssue = makeIssue({
      key: "42",
      title: "Wire board keyboard shortcuts",
      labels: [{ name: "status:todo", color: "0075ca" }],
      updatedAt: "2026-10-01T10:05:00.000Z",
    });
    state.details.set(boardCardKey(createdIssue), AsyncResult.success(makeDetail(createdIssue)));
    state.createIssue.mockResolvedValueOnce(
      AsyncResult.success({
        key: "42",
        displayKey: "#42",
        url: "https://github.com/owner/repo/issues/42",
      }),
    );

    const unlabeledCreatedIssue = makeIssue({
      key: "43",
      title: "Label dropped by GitHub",
      labels: [],
      updatedAt: "2026-10-01T10:06:00.000Z",
    });
    state.details.set(
      boardCardKey(unlabeledCreatedIssue),
      AsyncResult.success(makeDetail(unlabeledCreatedIssue)),
    );
    state.createIssue.mockResolvedValueOnce(
      AsyncResult.success({
        key: "43",
        displayKey: "#43",
        url: "https://github.com/owner/repo/issues/43",
      }),
    );

    // Keep the listing lagging behind the creates so the new cards are not in list answers yet.
    state.onRefreshLists = () => {
      env.registry.set(openListAtom, {
        answers: [[ENVIRONMENT_ID, makeListResult({ entries: [] })]],
        error: null,
        isPending: false,
      });
    };

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <BoardPanel
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            issuesSupported
            visible
            onOpenIssue={vi.fn()}
          />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    const todoColumn = page.elementLocator(columnSection(screen.container, "todo"));
    await userEvent.click(todoColumn.getByRole("button", { name: "Add card" }));
    await userEvent.fill(
      todoColumn.getByRole("textbox", { name: "New card title in Todo" }),
      "Wire board keyboard shortcuts",
    );
    await userEvent.click(todoColumn.getByRole("button", { name: "Add", exact: true }));

    expect(state.createIssue).toHaveBeenCalledTimes(1);
    expect(state.createIssue).toHaveBeenCalledWith({
      environmentId: ENVIRONMENT_ID,
      input: {
        projectId: PROJECT_ID,
        tracker: GITHUB,
        host: "github.com",
        scope: "owner/repo",
        title: "Wire board keyboard shortcuts",
        body: "",
        labels: ["status:todo"],
        assignees: [],
      },
    });

    await expect.element(todoColumn.getByText("Wire board keyboard shortcuts")).toBeVisible();
    await expect.element(todoColumn.getByText("#42")).toBeVisible();
    expect(cardKeysInColumn(screen.container, "todo")).toEqual([boardCardKey(createdIssue)]);
    expect(state.addedToastIds).toHaveLength(0);

    // Second create where GitHub drops the status:todo label: falls into Backlog with a warning toast.
    await userEvent.click(todoColumn.getByRole("button", { name: "Add card" }));
    await userEvent.fill(
      todoColumn.getByRole("textbox", { name: "New card title in Todo" }),
      "Label dropped by GitHub",
    );
    await userEvent.click(todoColumn.getByRole("button", { name: "Add", exact: true }));

    await expect.element(page.getByText("Card added to Backlog")).toBeVisible();
    expect(cardKeysInColumn(screen.container, "backlog")).toEqual([
      boardCardKey(unlabeledCreatedIssue),
    ]);
  });

  it("shows only the fork repository when scopes list upstream/repo before me/repo and creates cards in me/repo", async () => {
    using env = setup();
    await page.viewport(1280, 800);

    const upstreamIssue = makeIssue({
      key: "71",
      scope: "upstream/repo",
      title: "Upstream-only issue",
      url: "https://github.com/upstream/repo/issues/71",
    });
    const forkIssue = makeIssue({
      key: "72",
      scope: "me/repo",
      title: "Fork repository issue",
      url: "https://github.com/me/repo/issues/72",
      labels: [{ name: "status:doing", color: "fbca04" }],
    });
    const forkScopes = [
      { projectId: PROJECT_ID, tracker: GITHUB, host: "github.com", scope: "upstream/repo" },
      { projectId: PROJECT_ID, tracker: GITHUB, host: "github.com", scope: "me/repo" },
    ];
    env.seedIssues([upstreamIssue, forkIssue], [], { scopes: forkScopes });

    const createdInFork = makeIssue({
      key: "73",
      scope: "me/repo",
      title: "New fork card",
      url: "https://github.com/me/repo/issues/73",
      labels: [{ name: "status:todo", color: "0075ca" }],
      updatedAt: "2026-10-01T10:10:00.000Z",
    });
    state.details.set(boardCardKey(createdInFork), AsyncResult.success(makeDetail(createdInFork)));
    state.createIssue.mockResolvedValueOnce(
      AsyncResult.success({
        key: "73",
        displayKey: "#73",
        url: "https://github.com/me/repo/issues/73",
      }),
    );
    state.onRefreshLists = () => {
      env.registry.set(openListAtom, {
        answers: [
          [
            ENVIRONMENT_ID,
            makeListResult({ scopes: forkScopes, entries: [upstreamIssue, forkIssue] }),
          ],
        ],
        error: null,
        isPending: false,
      });
    };

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <BoardPanel
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            issuesSupported
            visible
            onOpenIssue={vi.fn()}
          />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    await expect.element(screen.getByText("me/repo", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Fork repository issue")).toBeVisible();
    expect(screen.container.textContent).not.toContain("upstream/repo");
    expect(screen.container.textContent).not.toContain("Upstream-only issue");
    expect(cardKeysInColumn(screen.container, "backlog")).toEqual([]);
    expect(cardKeysInColumn(screen.container, "doing")).toEqual([boardCardKey(forkIssue)]);

    const todoColumn = page.elementLocator(columnSection(screen.container, "todo"));
    await userEvent.click(todoColumn.getByRole("button", { name: "Add card" }));
    await userEvent.fill(
      todoColumn.getByRole("textbox", { name: "New card title in Todo" }),
      "New fork card",
    );
    await userEvent.click(todoColumn.getByRole("button", { name: "Add", exact: true }));

    expect(state.createIssue).toHaveBeenCalledTimes(1);
    expect(state.createIssue).toHaveBeenCalledWith({
      environmentId: ENVIRONMENT_ID,
      input: {
        projectId: PROJECT_ID,
        tracker: GITHUB,
        host: "github.com",
        scope: "me/repo",
        title: "New fork card",
        body: "",
        labels: ["status:todo"],
        assignees: [],
      },
    });
    await expect.element(todoColumn.getByText("New fork card")).toBeVisible();
    expect(cardKeysInColumn(screen.container, "todo")).toEqual([boardCardKey(createdInFork)]);
  });

  it("preserves a moved card's column across BoardPanel unmount and remount while the listing still returns old data", async () => {
    using env = setup();
    await page.viewport(1280, 800);

    const staleIssue = makeIssue({
      key: "81",
      title: "Survives panel remount",
      labels: [{ name: "bug", color: "d73a4a" }],
      updatedAt: "2026-10-01T10:00:00.000Z",
    });
    env.seedIssues([staleIssue]);

    const publishStaleListing = () => {
      env.registry.set(openListAtom, {
        answers: [[ENVIRONMENT_ID, makeListResult({ entries: [{ ...staleIssue }] })]],
        error: null,
        isPending: false,
      });
      env.registry.set(closedListAtom, {
        answers: [[ENVIRONMENT_ID, makeListResult({ entries: [] })]],
        error: null,
        isPending: false,
      });
    };
    state.onRefreshLists = publishStaleListing;

    const firstScreen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <BoardPanel
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            issuesSupported
            visible
            onOpenIssue={vi.fn()}
          />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    try {
      await userEvent.click(firstScreen.getByRole("button", { name: "Move to: #81" }));
      await userEvent.click(page.getByRole("menuitem", { name: "Doing" }));

      await expect.poll(() => state.refreshLists.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(cardKeysInColumn(firstScreen.container, "doing")).toEqual([boardCardKey(staleIssue)]);
    } finally {
      await firstScreen[Symbol.asyncDispose]();
    }

    // Re-publish the old listing and mount a fresh BoardPanel instance.
    publishStaleListing();

    await using secondScreen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <BoardPanel
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            issuesSupported
            visible
            onOpenIssue={vi.fn()}
          />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    await expect.element(secondScreen.getByText("Survives panel remount")).toBeVisible();
    expect(cardKeysInColumn(secondScreen.container, "doing")).toEqual([boardCardKey(staleIssue)]);
    expect(cardKeysInColumn(secondScreen.container, "backlog")).toEqual([]);
  });

  it("calls onOpenIssue on card click and does not call it when dragging a card", async () => {
    using env = setup();
    await page.viewport(1280, 800);

    const issue = makeIssue({
      key: "51",
      title: "Click versus drag",
      labels: [{ name: "bug", color: "d73a4a" }],
    });
    env.seedIssues([issue]);
    const onOpenIssue = vi.fn();

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <BoardPanel
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            issuesSupported
            visible
            onOpenIssue={onOpenIssue}
          />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(1280, 720) },
    );

    await userEvent.click(cardActivator(screen.container, issue));
    expect(onOpenIssue).toHaveBeenCalledTimes(1);
    expect(onOpenIssue).toHaveBeenCalledWith(issue);

    onOpenIssue.mockClear();

    await dragCardToColumn(
      cardActivator(screen.container, issue),
      page.elementLocator(columnSection(screen.container, "doing")),
    );

    await expect
      .poll(() => cardKeysInColumn(screen.container, "doing"))
      .toEqual([boardCardKey(issue)]);
    expect(onOpenIssue).not.toHaveBeenCalled();
  });

  it("shows empty-state messages when a project has no tracker and when loading fails", async () => {
    using env = setup();

    env.registry.set(openListAtom, {
      answers: [[ENVIRONMENT_ID, makeListResult({ trackers: [], scopes: undefined, entries: [] })]],
      error: null,
      isPending: false,
    });
    env.registry.set(closedListAtom, {
      answers: [[ENVIRONMENT_ID, makeListResult({ trackers: [], scopes: undefined, entries: [] })]],
      error: null,
      isPending: false,
    });

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <BoardPanel
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            issuesSupported
            visible
            onOpenIssue={vi.fn()}
          />
        </ToastProvider>
      </RegistryContext>,
      { container: makePanelContainer(900, 600) },
    );

    await expect.element(screen.getByText("No GitHub issue tracker")).toBeVisible();
    await expect.element(screen.getByText("This project has no issue tracker.")).toBeVisible();

    env.registry.set(openListAtom, {
      answers: [],
      error: "GitHub API rate limit exceeded.",
      isPending: false,
    });
    env.registry.set(closedListAtom, {
      answers: [],
      error: null,
      isPending: false,
    });

    await expect.element(screen.getByText("Could not load board")).toBeVisible();
    await expect.element(screen.getByText("GitHub API rate limit exceeded.")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  });

  it("scrolls horizontally without breaking at 420 px and renders cleanly at 1100 px with real styles", async () => {
    using env = setup();

    const issues: IssueListEntry[] = [
      makeIssue({
        key: "101",
        title: "Audit keyboard focus rings across toolbar popovers",
        labels: [
          { name: "ui", color: "1d76db" },
          { name: "a11y", color: "5319e7" },
        ],
        commentCount: 3,
      }),
      makeIssue({
        key: "102",
        title: "Persist column scroll position on panel toggle",
        labels: [{ name: "status:todo", color: "0075ca" }],
        commentCount: 1,
      }),
      makeIssue({
        key: "103",
        title: "Support optimistic moves while GitHub search index settles",
        labels: [
          { name: "status:doing", color: "fbca04" },
          { name: "board", color: "0e8a16" },
        ],
        commentCount: 5,
      }),
      makeIssue({
        key: "104",
        title: "Verify narrow right-panel layout at 420 px",
        labels: [{ name: "status:review", color: "5319e7" }],
      }),
    ];
    const doneIssue = makeIssue({
      key: "105",
      title: "Add unit tests for board status transitions",
      state: COMPLETED_STATE,
      closedAt: "2026-10-01T12:00:00.000Z",
      labels: [{ name: "tests", color: "0e8a16" }],
    });
    env.seedIssues(issues, [doneIssue]);

    await page.viewport(420, 640);
    const container = makePanelContainer(420, 640);

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <ToastProvider>
          <BoardPanel
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            issuesSupported
            visible
            onOpenIssue={vi.fn()}
          />
        </ToastProvider>
      </RegistryContext>,
      { container },
    );

    await expect.element(screen.getByText(issues[0]!.title)).toBeVisible();

    const backlog = columnSection(screen.container, "backlog");
    const scroller = backlog.parentElement;
    expect(scroller).not.toBeNull();

    const scrollerStyle = getComputedStyle(scroller!);
    expect(scrollerStyle.overflowX).toBe("auto");
    expect(scroller!.clientWidth).toBeLessThanOrEqual(420);
    expect(scroller!.scrollWidth).toBeGreaterThan(scroller!.clientWidth);

    const columnRects = (["backlog", "todo", "doing", "review", "done"] as const).map((id) =>
      columnSection(screen.container, id).getBoundingClientRect(),
    );
    for (let index = 0; index < columnRects.length; index++) {
      const rect = columnRects[index]!;
      expect(rect.width).toBeGreaterThanOrEqual(239);
      expect(rect.height).toBeGreaterThan(200);
      if (index > 0) {
        expect(rect.left).toBeGreaterThanOrEqual(columnRects[index - 1]!.right - 1);
      }
    }

    // Scrolling horizontally reaches the rightmost Done column without breaking layout.
    scroller!.scrollLeft = scroller!.scrollWidth;
    expect(scroller!.scrollLeft).toBeGreaterThan(0);
    scroller!.scrollLeft = 0;

    const narrowShot = await page.screenshot({ save: false, base64: true });
    expect(narrowShot.length).toBeGreaterThan(0);

    // Resize to ~1100 px wide and verify wider layout + capture.
    await page.viewport(1100, 680);
    container.style.width = "1100px";
    container.style.height = "680px";

    await expect.poll(() => scroller!.clientWidth).toBeGreaterThanOrEqual(1080);
    const wideShot = await page.screenshot({ save: false, base64: true });
    expect(wideShot.length).toBeGreaterThan(0);
  });
});
