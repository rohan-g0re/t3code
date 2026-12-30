import {
  IssueTrackerKind,
  ProjectId,
  type IssueCapabilities,
  type IssueDetail,
  type IssueListEntry,
  type IssueListResult,
  type IssueState,
  type IssueTrackerSummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  BOARD_COLUMN_IDS,
  BOARD_OVERRIDE_TTL_MS,
  addCreatedBoardCard,
  boardAnswerOf,
  boardCardKey,
  boardColumnOf,
  boardCreateScope,
  buildBoardColumns,
  confirmBoardCardMove,
  expireBoardOverrides,
  labelsForColumn,
  mergeBoardEntries,
  nextBoardOverrideExpiry,
  planBoardMove,
  pruneBoardOverrides,
  reconcileBoardOverrides,
  resolveBoardStatus,
  revertBoardCardMove,
  sameLabelSet,
  startBoardCardMove,
  stateNameForColumn,
} from "./board.logic";

const PROJECT_A = ProjectId.make("project-a");
const PROJECT_B = ProjectId.make("project-b");
const GITHUB = IssueTrackerKind.make("github");
const LINEAR = IssueTrackerKind.make("linear");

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
const DUPLICATE_STATE: IssueState = {
  category: "closed",
  name: "Duplicate",
  closeReason: "duplicate",
};
const GITHUB_STATES: ReadonlyArray<IssueState> = [
  OPEN_STATE,
  COMPLETED_STATE,
  NOT_PLANNED_STATE,
  DUPLICATE_STATE,
];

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

function makeEntry(overrides: Partial<IssueListEntry> = {}): IssueListEntry {
  return {
    tracker: GITHUB,
    host: "github.com",
    scope: "owner/repo",
    key: "1",
    displayKey: "#1",
    title: "Test issue",
    url: "https://github.com/owner/repo/issues/1",
    author: null,
    state: OPEN_STATE,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    projectId: PROJECT_A,
    projectTitle: "Project A",
    ...overrides,
  };
}

function makeDetail(overrides: Partial<IssueDetail> = {}): IssueDetail {
  return {
    ...makeEntry(),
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

function makeListResult(overrides: Partial<IssueListResult> = {}): IssueListResult {
  return {
    viewers: {},
    trackers: [makeTracker()],
    entries: [],
    errors: [],
    nextCursors: {},
    scopes: [
      {
        projectId: PROJECT_A,
        tracker: GITHUB,
        host: "github.com",
        scope: "owner/repo",
      },
    ],
    ...overrides,
  };
}

describe("boardColumnOf", () => {
  it("maps every column rule accurately", () => {
    expect(BOARD_COLUMN_IDS).toEqual(["backlog", "todo", "doing", "review", "done"]);
    expect(boardColumnOf({ state: OPEN_STATE, labels: [] })).toBe("backlog");
    expect(boardColumnOf({ state: OPEN_STATE, labels: [{ name: "bug", color: null }] })).toBe(
      "backlog",
    );
    expect(
      boardColumnOf({ state: OPEN_STATE, labels: [{ name: "status:todo", color: null }] }),
    ).toBe("todo");
    expect(
      boardColumnOf({ state: OPEN_STATE, labels: [{ name: "status:doing", color: null }] }),
    ).toBe("doing");
    expect(
      boardColumnOf({ state: OPEN_STATE, labels: [{ name: "status:review", color: null }] }),
    ).toBe("review");
    expect(boardColumnOf({ state: COMPLETED_STATE, labels: [] })).toBe("done");
  });

  it("picks the furthest-right column when several status labels are present", () => {
    expect(
      boardColumnOf({
        state: OPEN_STATE,
        labels: [
          { name: "status:todo", color: null },
          { name: "status:doing", color: null },
        ],
      }),
    ).toBe("doing");
    expect(
      boardColumnOf({
        state: OPEN_STATE,
        labels: [
          { name: "status:doing", color: null },
          { name: "status:review", color: null },
          { name: "status:todo", color: null },
        ],
      }),
    ).toBe("review");
  });

  it("compares status labels case-insensitively and ignores unknown status labels", () => {
    expect(
      boardColumnOf({
        state: OPEN_STATE,
        labels: [{ name: "STATUS:TODO", color: null }],
      }),
    ).toBe("todo");
    expect(
      boardColumnOf({
        state: OPEN_STATE,
        labels: [{ name: "Status:Doing", color: null }],
      }),
    ).toBe("doing");
    expect(
      boardColumnOf({
        state: OPEN_STATE,
        labels: [{ name: "Status:REVIEW", color: null }],
      }),
    ).toBe("review");
    expect(
      boardColumnOf({
        state: OPEN_STATE,
        labels: [{ name: "status:blocked", color: null }],
      }),
    ).toBe("backlog");
  });

  it("ignores status labels on closed issues", () => {
    expect(
      boardColumnOf({
        state: NOT_PLANNED_STATE,
        labels: [
          { name: "status:doing", color: null },
          { name: "status:review", color: null },
        ],
      }),
    ).toBe("done");
  });
});

describe("labelsForColumn", () => {
  it("keeps foreign labels and replaces known status labels", () => {
    expect(labelsForColumn(["bug", "status:todo", "priority:high"], "doing")).toEqual([
      "bug",
      "priority:high",
      "status:doing",
    ]);
  });

  it("strips multiple and differently-cased status labels", () => {
    expect(
      labelsForColumn(["STATUS:TODO", "Enhancement", "Status:Review", "status:blocked"], "todo"),
    ).toEqual(["Enhancement", "status:blocked", "status:todo"]);
  });

  it("removes all known status labels when moving to backlog or done", () => {
    expect(labelsForColumn(["bug", "status:doing", "status:review"], "backlog")).toEqual(["bug"]);
    expect(labelsForColumn(["bug", "STATUS:DOING"], "done")).toEqual(["bug"]);
  });

  it("compares label sets order- and case-insensitively", () => {
    expect(sameLabelSet(["status:todo", "Bug"], ["bug", "STATUS:TODO"])).toBe(true);
    expect(sameLabelSet(["status:todo", "status:doing"], ["status:doing"])).toBe(false);
    expect(sameLabelSet(["bug"], ["bug", "status:todo"])).toBe(false);
  });
});

describe("stateNameForColumn", () => {
  it("returns null when the open/closed category already matches", () => {
    expect(stateNameForColumn(OPEN_STATE, GITHUB_STATES, "backlog")).toBeNull();
    expect(stateNameForColumn(OPEN_STATE, GITHUB_STATES, "todo")).toBeNull();
    expect(stateNameForColumn(OPEN_STATE, GITHUB_STATES, "doing")).toBeNull();
    expect(stateNameForColumn(OPEN_STATE, GITHUB_STATES, "review")).toBeNull();
    expect(stateNameForColumn(COMPLETED_STATE, GITHUB_STATES, "done")).toBeNull();
    expect(stateNameForColumn(NOT_PLANNED_STATE, GITHUB_STATES, "done")).toBeNull();
  });

  it("prefers closeReason completed when moving to done", () => {
    expect(stateNameForColumn(OPEN_STATE, GITHUB_STATES, "done")).toBe("Completed");
    const customOrder: ReadonlyArray<IssueState> = [
      { category: "open", name: "Active" },
      { category: "closed", name: "Won't do", closeReason: "not-planned" },
      { category: "closed", name: "Shipped", closeReason: "completed" },
    ];
    expect(stateNameForColumn(OPEN_STATE, customOrder, "done")).toBe("Shipped");
  });

  it("falls back cleanly when no state has closeReason completed", () => {
    const withoutReasons: ReadonlyArray<IssueState> = [
      { category: "open", name: "In Progress" },
      { category: "closed", name: "Resolved" },
      { category: "closed", name: "Archived" },
    ];
    expect(stateNameForColumn(OPEN_STATE, withoutReasons, "done")).toBe("Resolved");

    const plainAfterNotPlanned: ReadonlyArray<IssueState> = [
      { category: "open", name: "Active" },
      { category: "closed", name: "Canceled", closeReason: "not-planned" },
      { category: "closed", name: "Closed" },
    ];
    expect(stateNameForColumn(OPEN_STATE, plainAfterNotPlanned, "done")).toBe("Closed");

    const onlyCustomReason: ReadonlyArray<IssueState> = [
      { category: "open", name: "Active" },
      { category: "closed", name: "Archived", closeReason: "archived" },
    ];
    expect(stateNameForColumn(OPEN_STATE, onlyCustomReason, "done")).toBe("Archived");
  });

  it("picks the first open state from custom states when reopening from done", () => {
    const customStates: ReadonlyArray<IssueState> = [
      { category: "closed", name: "Finished", closeReason: "completed" },
      { category: "open", name: "Triage" },
      { category: "open", name: "Ready" },
    ];
    expect(stateNameForColumn(COMPLETED_STATE, customStates, "backlog")).toBe("Triage");
    expect(stateNameForColumn(COMPLETED_STATE, customStates, "doing")).toBe("Triage");
  });

  it("returns null when no state of the target category exists", () => {
    expect(stateNameForColumn(OPEN_STATE, [OPEN_STATE], "done")).toBeNull();
    expect(stateNameForColumn(COMPLETED_STATE, [COMPLETED_STATE], "todo")).toBeNull();
    expect(stateNameForColumn(OPEN_STATE, [], "done")).toBeNull();
  });
});

describe("boardCardKey", () => {
  it("normalizes host, scope, and key case-insensitively", () => {
    const a = boardCardKey({
      tracker: GITHUB,
      host: "GitHub.com",
      scope: "Owner/Repo",
      key: "42",
    });
    const b = boardCardKey({
      tracker: GITHUB,
      host: "github.com",
      scope: "owner/repo",
      key: "42",
    });
    expect(a).toBe(b);
    expect(boardCardKey({ tracker: LINEAR, host: "linear.app", scope: "ENG", key: "ENG-7" })).toBe(
      boardCardKey({ tracker: LINEAR, host: "linear.app", scope: "eng", key: "eng-7" }),
    );
  });
});

describe("planBoardMove", () => {
  const allowAll = { canWriteLabels: true, canWriteState: true };

  it("plans label-only writes for moves between open columns", () => {
    const detail = makeDetail({
      labels: [
        { name: "bug", color: null },
        { name: "status:todo", color: null },
      ],
    });
    expect(planBoardMove(detail, "doing", allowAll)).toEqual({
      kind: "execute",
      steps: [{ kind: "labels", labels: ["bug", "status:doing"] }],
    });
  });

  it("plans closing then removing status labels when moving to done", () => {
    const detail = makeDetail({
      labels: [
        { name: "bug", color: null },
        { name: "status:review", color: null },
      ],
    });
    expect(planBoardMove(detail, "done", allowAll)).toEqual({
      kind: "execute",
      steps: [
        { kind: "state", state: "Completed" },
        { kind: "labels", labels: ["bug"] },
      ],
    });
  });

  it("skips writing labels when moving backlog to done with no status labels", () => {
    const detail = makeDetail({
      labels: [{ name: "bug", color: null }],
      viewerPermissions: {
        setState: true,
        comment: true,
        edit: true,
        labels: false,
        assignees: false,
      },
    });
    expect(planBoardMove(detail, "done", { canWriteLabels: false, canWriteState: true })).toEqual({
      kind: "execute",
      steps: [{ kind: "state", state: "Completed" }],
    });
  });

  it("labels while still closed, then reopens, when moving out of done", () => {
    const detail = makeDetail({
      state: COMPLETED_STATE,
      labels: [{ name: "bug", color: null }],
    });
    expect(planBoardMove(detail, "doing", allowAll)).toEqual({
      kind: "execute",
      steps: [
        { kind: "labels", labels: ["bug", "status:doing"] },
        { kind: "state", state: "Open" },
      ],
    });
  });

  it("plans only reopening when moving from done to backlog with no status labels", () => {
    const detail = makeDetail({
      state: COMPLETED_STATE,
      labels: [{ name: "bug", color: null }],
    });
    expect(planBoardMove(detail, "backlog", allowAll)).toEqual({
      kind: "execute",
      steps: [{ kind: "state", state: "Open" }],
    });
  });

  it("reopens and strips stale status labels when moving from done to backlog", () => {
    const detail = makeDetail({
      state: COMPLETED_STATE,
      labels: [
        { name: "bug", color: null },
        { name: "status:doing", color: null },
      ],
    });
    expect(planBoardMove(detail, "backlog", allowAll)).toEqual({
      kind: "execute",
      steps: [
        { kind: "labels", labels: ["bug"] },
        { kind: "state", state: "Open" },
      ],
    });
  });

  it("returns noop when fresh detail already matches the target column", () => {
    const detail = makeDetail({
      labels: [{ name: "status:doing", color: null }],
    });
    expect(planBoardMove(detail, "doing", allowAll)).toEqual({ kind: "noop" });
  });

  it("refuses writes when detail is not writable or permissions/capabilities are missing", () => {
    const readOnly = makeDetail({ writable: false });
    expect(planBoardMove(readOnly, "doing", allowAll).kind).toBe("error");

    const noLabelPerm = makeDetail({
      viewerPermissions: {
        setState: true,
        comment: true,
        edit: true,
        labels: false,
        assignees: true,
      },
    });
    expect(planBoardMove(noLabelPerm, "doing", allowAll).kind).toBe("error");

    const noStatePerm = makeDetail({
      viewerPermissions: {
        setState: false,
        comment: true,
        edit: true,
        labels: true,
        assignees: true,
      },
    });
    expect(planBoardMove(noStatePerm, "done", allowAll).kind).toBe("error");
    expect(planBoardMove(noStatePerm, "doing", allowAll).kind).toBe("execute");

    const noStates = makeDetail({ states: [] });
    expect(planBoardMove(noStates, "done", allowAll).kind).toBe("error");

    const noWriteScope = makeDetail();
    expect(
      planBoardMove(noWriteScope, "doing", { canWriteLabels: false, canWriteState: true }).kind,
    ).toBe("error");
  });
});

describe("mergeBoardEntries, overrides, and buildBoardColumns", () => {
  it("merges open and closed entries for one project with newer updatedAt winning", () => {
    const olderOpen = makeEntry({
      key: "10",
      state: OPEN_STATE,
      updatedAt: "2026-01-02T10:00:00Z",
    });
    const newerClosed = makeEntry({
      key: "10",
      state: COMPLETED_STATE,
      updatedAt: "2026-01-02T10:05:00Z",
    });
    const otherProject = makeEntry({ key: "99", projectId: PROJECT_B });
    const merged = mergeBoardEntries([olderOpen, otherProject], [newerClosed], PROJECT_A);
    expect(merged.size).toBe(1);
    expect(merged.get(boardCardKey(olderOpen))?.state).toEqual(COMPLETED_STATE);
  });

  it("places moved cards optimistically, refuses concurrent moves, and reverts on failure", () => {
    const issue = makeEntry({ key: "7", state: OPEN_STATE, labels: [] });
    const key = boardCardKey(issue);
    const entries = mergeBoardEntries([issue], [], PROJECT_A);

    const started = startBoardCardMove(new Map(), key, "doing", issue);
    expect(started).not.toBeNull();
    expect(startBoardCardMove(started!, key, "review", issue)).toBeNull();

    const duringMove = buildBoardColumns(entries, started!);
    expect(duringMove.columns.backlog).toHaveLength(0);
    expect(duringMove.columns.doing).toHaveLength(1);
    expect(duringMove.columns.doing[0]?.moving).toBe(true);

    const reverted = revertBoardCardMove(started!, key);
    const afterFailure = buildBoardColumns(entries, reverted);
    expect(afterFailure.columns.backlog).toHaveLength(1);
    expect(afterFailure.columns.doing).toHaveLength(0);
  });

  it("holds confirmed overrides while listings lag, drops them when listings agree or TTL expires", () => {
    const issue = makeEntry({ key: "8", state: OPEN_STATE, labels: [] });
    const key = boardCardKey(issue);
    const staleEntries = mergeBoardEntries([issue], [], PROJECT_A);

    const started = startBoardCardMove(new Map(), key, "review", issue)!;
    const confirmed = confirmBoardCardMove(started, key, "review", issue, 1_000);
    expect(nextBoardOverrideExpiry(confirmed)).toBe(1_000 + BOARD_OVERRIDE_TTL_MS);

    // Lagging listing still puts the issue in backlog -> override holds.
    const stillHeld = pruneBoardOverrides(confirmed, staleEntries, 5_000);
    expect(stillHeld.size).toBe(1);
    expect(buildBoardColumns(staleEntries, stillHeld).columns.review[0]?.moving).toBe(false);

    // Listing now agrees -> override is removed so later remote changes are not masked.
    const agreeingIssue = makeEntry({
      key: "8",
      state: OPEN_STATE,
      labels: [{ name: "status:review", color: null }],
      updatedAt: "2026-01-02T00:00:05Z",
    });
    const agreeingEntries = mergeBoardEntries([agreeingIssue], [], PROJECT_A);
    const reconciled = reconcileBoardOverrides(confirmed, agreeingEntries);
    expect(reconciled.size).toBe(0);

    // Bounded lifetime expires even if the listing never agrees.
    const expired = expireBoardOverrides(confirmed, 1_000 + BOARD_OVERRIDE_TTL_MS);
    expect(expired.size).toBe(0);
    expect(nextBoardOverrideExpiry(expired)).toBeNull();
  });

  it("keeps an override when an agreeing listing is older than the write", () => {
    // A -> B -> A: the lagging listing still says A from before either move.
    const issue = makeEntry({ key: "9", labels: [{ name: "status:doing", color: null }] });
    const key = boardCardKey(issue);
    const confirmed = confirmBoardCardMove(new Map(), key, "doing", issue, 1_000);
    const stale = mergeBoardEntries([issue], [], PROJECT_A);
    expect(reconcileBoardOverrides(confirmed, stale).size).toBe(1);
  });

  it("drops an override when the issue was moved on elsewhere, or written within the same second", () => {
    const issue = makeEntry({ key: "11" });
    const key = boardCardKey(issue);
    const confirmed = confirmBoardCardMove(new Map(), key, "todo", issue, 1_000);
    const listing = (label: string | null, updatedAt: string) =>
      mergeBoardEntries(
        [
          makeEntry({
            key: "11",
            updatedAt,
            labels: label === null ? [] : [{ name: label, color: null }],
          }),
        ],
        [],
        PROJECT_A,
      );
    const later = "2026-01-02T00:00:30Z";
    expect(reconcileBoardOverrides(confirmed, listing("status:doing", later)).size).toBe(0);
    expect(reconcileBoardOverrides(confirmed, listing("status:todo", issue.updatedAt)).size).toBe(
      0,
    );
    // Only the old column listed: stale or moved back, which cannot be told apart.
    expect(reconcileBoardOverrides(confirmed, listing(null, later)).size).toBe(1);
  });

  it("measures staleness from the issue as read before the write, not from the card", () => {
    const card = makeEntry({ key: "13" });
    const key = boardCardKey(card);
    const before = makeEntry({
      key: "13",
      labels: [{ name: "status:doing", color: null }],
      updatedAt: "2026-01-02T00:01:00Z",
    });
    // Back to Backlog while the listing still has the row from before the first move.
    const confirmed = confirmBoardCardMove(new Map(), key, "backlog", card, 1_000, before);
    const stale = mergeBoardEntries([card], [], PROJECT_A);
    expect(reconcileBoardOverrides(confirmed, stale).size).toBe(1);
  });

  it("shows a created card until any listing of it arrives, whatever the server clock says", () => {
    const created = makeEntry({
      key: "10",
      labels: [{ name: "status:todo", color: null }],
      updatedAt: "2026-01-02T00:10:00Z",
    });
    const overrides = addCreatedBoardCard(new Map(), created, 1_000);
    const { columns } = buildBoardColumns(new Map(), overrides);
    expect(columns.todo.map((card) => card.issue.key)).toEqual(["10"]);
    expect(columns.todo[0]?.moving).toBe(false);

    const listed = makeEntry({ ...created, updatedAt: "2026-01-02T00:00:00Z" });
    const entries = mergeBoardEntries([listed], [], PROJECT_A);
    expect(reconcileBoardOverrides(overrides, entries).size).toBe(0);
  });

  it("keeps a card visible via its override snapshot if it temporarily disappears between list refreshes", () => {
    const issue = makeEntry({ key: "12", state: OPEN_STATE });
    const key = boardCardKey(issue);
    const confirmed = confirmBoardCardMove(new Map(), key, "done", issue, 1_000);

    // Open listing already dropped #12, closed listing has not arrived yet.
    const { columns, totalCards } = buildBoardColumns(new Map(), confirmed);
    expect(totalCards).toBe(1);
    expect(columns.done).toHaveLength(1);
    expect(columns.done[0]?.issue.key).toBe("12");
  });
});

describe("boardAnswerOf", () => {
  it("shows a fork's own issues and files there, never in the upstream or another tracker", () => {
    const scope = (tracker: IssueTrackerKind, host: string, name: string) => ({
      projectId: PROJECT_A,
      tracker,
      host,
      scope: name,
    });
    const answer = makeListResult({
      trackers: [makeTracker({ tracker: LINEAR, host: "linear.app" }), makeTracker()],
      scopes: [
        scope(LINEAR, "linear.app", "ENG"),
        scope(GITHUB, "github.com", "upstream/repo"),
        scope(GITHUB, "github.com", "me/repo"),
      ],
      entries: [
        makeEntry({ tracker: LINEAR, host: "linear.app", scope: "ENG", key: "ENG-1" }),
        makeEntry({ scope: "upstream/repo", key: "1" }),
        makeEntry({ scope: "Me/Repo", key: "2" }),
      ],
      nextCursors: { "github.com upstream/repo": "more" },
    });
    const board = boardAnswerOf(answer, PROJECT_A);
    expect(board.entries.map((entry) => entry.key)).toEqual(["2"]);
    expect(board.trackers.map((tracker) => tracker.tracker)).toEqual([GITHUB]);
    expect(board.nextCursors).toEqual({});
    expect(boardCreateScope([board], PROJECT_A)?.scope).toBe("me/repo");
  });

  it("has no repository when the project's only tracker is not GitHub", () => {
    const answer = makeListResult({
      trackers: [makeTracker({ tracker: LINEAR, host: "linear.app" })],
      scopes: [{ projectId: PROJECT_A, tracker: LINEAR, host: "linear.app", scope: "ENG" }],
    });
    const board = boardAnswerOf(answer, PROJECT_A);
    expect(board.trackers).toEqual([]);
    expect(boardCreateScope([board], PROJECT_A)).toBeNull();
  });
});

describe("boardCreateScope and resolveBoardStatus", () => {
  it("picks the first configured creatable scope for the project", () => {
    const answer = makeListResult({
      trackers: [
        makeTracker({
          configured: false,
          host: "gitlab.com",
          tracker: IssueTrackerKind.make("gitlab"),
        }),
        makeTracker({ configured: true, host: "github.com", tracker: GITHUB }),
      ],
      scopes: [
        {
          projectId: PROJECT_A,
          tracker: IssueTrackerKind.make("gitlab"),
          host: "gitlab.com",
          scope: "group/repo",
        },
        {
          projectId: PROJECT_A,
          tracker: GITHUB,
          host: "github.com",
          scope: "owner/repo",
        },
      ],
    });
    expect(boardCreateScope([answer], PROJECT_A)).toEqual({
      projectId: PROJECT_A,
      tracker: GITHUB,
      host: "github.com",
      scope: "owner/repo",
    });
    expect(boardCreateScope([answer], PROJECT_B)).toBeNull();
  });

  it("reports no-repository when both listings confirm no GitHub tracker or scope, and no-tracker when unconfigured", () => {
    expect(
      resolveBoardStatus({
        active: true,
        projectId: PROJECT_A,
        openAnswer: makeListResult({ trackers: [], scopes: [] }),
        closedAnswer: makeListResult({ trackers: [], scopes: [] }),
        openError: null,
        closedError: null,
        openPending: false,
        closedPending: false,
        totalCards: 0,
      }).status,
    ).toBe("no-repository");

    const unconfigured = resolveBoardStatus({
      active: true,
      projectId: PROJECT_A,
      openAnswer: makeListResult({
        trackers: [
          makeTracker({
            configured: false,
            detail: "GitHub authentication is unavailable. Sign in and retry.",
          }),
        ],
        errors: [
          {
            projectId: PROJECT_A,
            projectTitle: "Project A",
            message: "GitHub authentication is unavailable. Sign in and retry.",
          },
        ],
      }),
      closedAnswer: null,
      openError: null,
      closedError: null,
      openPending: false,
      closedPending: false,
      totalCards: 0,
    });
    expect(unconfigured).toEqual({
      status: "no-tracker",
      message: "GitHub authentication is unavailable. Sign in and retry.",
      truncated: false,
    });
  });

  it("never reports no-repository unless both listings answered with scopes and no GitHub repository", () => {
    const emptyAnswered = makeListResult({ trackers: [], scopes: [] });
    const withoutScopes = makeListResult({ trackers: [], scopes: undefined });

    // Still waiting for the closed listing.
    expect(
      resolveBoardStatus({
        active: true,
        projectId: PROJECT_A,
        openAnswer: emptyAnswered,
        closedAnswer: null,
        openError: null,
        closedError: null,
        openPending: false,
        closedPending: true,
        totalCards: 0,
      }).status,
    ).toBe("loading");

    // One listing failed.
    expect(
      resolveBoardStatus({
        active: true,
        projectId: PROJECT_A,
        openAnswer: emptyAnswered,
        closedAnswer: null,
        openError: null,
        closedError: "Network timeout",
        openPending: false,
        closedPending: false,
        totalCards: 0,
      }).status,
    ).toBe("error");

    // Older server omitted scopes.
    expect(
      resolveBoardStatus({
        active: true,
        projectId: PROJECT_A,
        openAnswer: withoutScopes,
        closedAnswer: withoutScopes,
        openError: null,
        closedError: null,
        openPending: false,
        closedPending: false,
        totalCards: 0,
      }).status,
    ).toBe("no-tracker");

    // A GitHub tracker is still present even with empty scopes.
    expect(
      resolveBoardStatus({
        active: true,
        projectId: PROJECT_A,
        openAnswer: makeListResult({ scopes: [] }),
        closedAnswer: makeListResult({ scopes: [] }),
        openError: null,
        closedError: null,
        openPending: false,
        closedPending: false,
        totalCards: 0,
      }).status,
    ).toBe("no-tracker");

    // Another tracker's failure, or a later request's, does not take the file board away.
    expect(
      resolveBoardStatus({
        active: true,
        projectId: PROJECT_A,
        openAnswer: makeListResult({
          trackers: [],
          scopes: [],
          errors: [
            { projectId: PROJECT_A, projectTitle: "Project A", message: "Linear is unavailable." },
          ],
        }),
        closedAnswer: emptyAnswered,
        openError: null,
        closedError: "Network timeout",
        openPending: false,
        closedPending: false,
        totalCards: 0,
      }).status,
    ).toBe("no-repository");
  });

  it("reports error when project errors occur with no cards, and ready with message when cards exist", () => {
    const failedEmpty = resolveBoardStatus({
      active: true,
      projectId: PROJECT_A,
      openAnswer: makeListResult({
        errors: [
          {
            projectId: PROJECT_A,
            projectTitle: "Project A",
            message: "GitHub API rate limit exceeded.",
          },
        ],
      }),
      closedAnswer: makeListResult(),
      openError: null,
      closedError: null,
      openPending: false,
      closedPending: false,
      totalCards: 0,
    });
    expect(failedEmpty).toEqual({
      status: "error",
      message: "GitHub API rate limit exceeded.",
      truncated: false,
    });

    const staleWithCards = resolveBoardStatus({
      active: true,
      projectId: PROJECT_A,
      openAnswer: makeListResult({
        nextCursors: { "github.com owner/repo": "cursor-1" },
      }),
      closedAnswer: makeListResult({
        errors: [
          {
            projectId: PROJECT_A,
            projectTitle: "Project A",
            message: "GitHub API rate limit exceeded.",
          },
        ],
      }),
      openError: null,
      closedError: null,
      openPending: false,
      closedPending: false,
      totalCards: 3,
    });
    expect(staleWithCards).toEqual({
      status: "ready",
      message: "GitHub API rate limit exceeded.",
      truncated: true,
    });
  });

  it("sets truncated only from open listing nextCursors", () => {
    expect(
      resolveBoardStatus({
        active: true,
        projectId: PROJECT_A,
        openAnswer: makeListResult({ nextCursors: {} }),
        closedAnswer: makeListResult({ nextCursors: { "github.com owner/repo": "closed-cursor" } }),
        openError: null,
        closedError: null,
        openPending: false,
        closedPending: false,
        totalCards: 1,
      }).truncated,
    ).toBe(false);
  });
});
