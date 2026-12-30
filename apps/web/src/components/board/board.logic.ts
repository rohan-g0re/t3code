import { issueTrackerDetailText } from "@t3tools/client-runtime/state/issue-trackers";
import type {
  IssueDetail,
  IssueListEntry,
  IssueListResult,
  IssueScopeRef,
  IssueState,
  IssueSummary,
  IssueTrackerSummary,
  ProjectId,
} from "@t3tools/contracts";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

export const BOARD_COLUMN_IDS = ["backlog", "todo", "doing", "review", "done"] as const;
export type BoardColumnId = (typeof BOARD_COLUMN_IDS)[number];

export const BOARD_STATUS_LABELS: Readonly<Record<BoardColumnId, string | null>> = {
  backlog: null,
  todo: "status:todo",
  doing: "status:doing",
  review: "status:review",
  done: null,
};

const STATUS_LABEL_PRIORITY: ReadonlyArray<
  readonly [string, Exclude<BoardColumnId, "backlog" | "done">]
> = [
  ["status:review", "review"],
  ["status:doing", "doing"],
  ["status:todo", "todo"],
];

/** The board's columns are GitHub labels; other trackers have workflows of their own. */
const BOARD_TRACKER = "github";

const KNOWN_STATUS_LABELS = new Set<string>(STATUS_LABEL_PRIORITY.map(([label]) => label));

/** GitHub lists issues from a search index that can trail a write by a minute or so. */
export const BOARD_OVERRIDE_TTL_MS = 90_000;

export interface BoardCard {
  readonly key: string;
  readonly issue: IssueListEntry;
  readonly column: BoardColumnId;
  readonly moving: boolean;
}

export interface BoardCardOverride {
  readonly column: BoardColumnId;
  readonly moving: boolean;
  /** Epoch ms when a settled override expires; null while the move is still in flight. */
  readonly expiresAt: number | null;
  /** When the issue last changed before the write (epoch ms); rows older than this are stale. */
  readonly listedAfter: number;
  /** The column the tracker had before the write, or null for an issue that was just filed. */
  readonly from: BoardColumnId | null;
  /** Last known issue snapshot so a card does not vanish between open/closed list refreshes. */
  readonly issue: IssueListEntry;
}

function normalizeLabel(label: string): string {
  return label.trim().toLowerCase();
}

export function boardColumnOf(issue: Pick<IssueSummary, "labels" | "state">): BoardColumnId {
  if (issue.state.category === "closed") return "done";
  const present = new Set(issue.labels.map((label) => normalizeLabel(label.name)));
  for (const [label, column] of STATUS_LABEL_PRIORITY) {
    if (present.has(label)) return column;
  }
  return "backlog";
}

/** Whole label set after a move: every non-status label kept, known status labels replaced. */
export function labelsForColumn(labels: ReadonlyArray<string>, column: BoardColumnId): string[] {
  const kept = labels.filter((label) => !KNOWN_STATUS_LABELS.has(normalizeLabel(label)));
  const nextStatus = BOARD_STATUS_LABELS[column];
  return nextStatus === null ? kept : [...kept, nextStatus];
}

export function sameLabelSet(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  const leftSet = new Set(left.map(normalizeLabel));
  const rightSet = new Set(right.map(normalizeLabel));
  if (leftSet.size !== rightSet.size) return false;
  for (const label of leftSet) {
    if (!rightSet.has(label)) return false;
  }
  return true;
}

/** State to set for the move, or null when the open/closed category already matches. */
export function stateNameForColumn(
  current: IssueState,
  states: ReadonlyArray<IssueState>,
  column: BoardColumnId,
): string | null {
  const targetCategory = column === "done" ? "closed" : "open";
  if (current.category === targetCategory) return null;
  if (targetCategory === "closed") {
    const closed = states.filter((state) => state.category === "closed");
    const completed = closed.find(
      (state) => state.closeReason?.trim().toLowerCase() === "completed",
    );
    if (completed !== undefined) return completed.name;
    const plain = closed.find((state) => state.closeReason === undefined);
    return plain?.name ?? closed[0]?.name ?? null;
  }
  return states.find((state) => state.category === "open")?.name ?? null;
}

export function boardCardKey(
  issue: Pick<IssueSummary, "tracker" | "host" | "scope" | "key">,
): string {
  return `${issue.tracker}\u0000${issue.host.trim().toLowerCase()}\u0000${issue.scope.trim().toLowerCase()}\u0000${issue.key.trim().toLowerCase()}`;
}

export type BoardMoveStep =
  | { readonly kind: "labels"; readonly labels: string[] }
  | { readonly kind: "state"; readonly state: string };

export type BoardMovePlan =
  | { readonly kind: "noop" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "execute"; readonly steps: ReadonlyArray<BoardMoveStep> };

export function planBoardMove(
  detail: IssueDetail,
  to: BoardColumnId,
  permissions: {
    readonly canWriteLabels: boolean;
    readonly canWriteState: boolean;
  },
  resolve: MessageResolver = mSource,
): BoardMovePlan {
  const currentLabels = detail.labels.map((label) => label.name);
  const nextLabels = labelsForColumn(currentLabels, to);
  const labelsChanged = !sameLabelSet(currentLabels, nextLabels);
  const targetCategory = to === "done" ? "closed" : "open";
  const needsStateChange = detail.state.category !== targetCategory;
  const nextState = stateNameForColumn(detail.state, detail.states, to);

  if (!labelsChanged && !needsStateChange) {
    return { kind: "noop" };
  }

  if (!detail.writable) {
    return {
      kind: "error",
      message: resolve(
        msg("This issue is outside every project's own scope, so it is read-only here."),
      ),
    };
  }

  if (labelsChanged) {
    if (!permissions.canWriteLabels) {
      return {
        kind: "error",
        message: resolve(msg("Writing to this tracker needs the source-control write scope.")),
      };
    }
    if (!detail.capabilities.labels) {
      return {
        kind: "error",
        message: resolve(msg("This tracker does not support changing labels.")),
      };
    }
    if (!detail.viewerPermissions.labels) {
      return {
        kind: "error",
        message: resolve(msg("You do not have permission to change labels on this issue.")),
      };
    }
  }

  if (needsStateChange) {
    if (!permissions.canWriteState) {
      return {
        kind: "error",
        message: resolve(msg("Writing to this tracker needs the source-control write scope.")),
      };
    }
    if (!detail.viewerPermissions.setState) {
      return {
        kind: "error",
        message: resolve(msg("You do not have permission to change this issue's state.")),
      };
    }
    if (nextState === null) {
      return {
        kind: "error",
        message: resolve(msg("This tracker offers no matching state for that column.")),
      };
    }
  }

  const labelStep: BoardMoveStep | null = labelsChanged
    ? { kind: "labels", labels: nextLabels }
    : null;
  const stateStep: BoardMoveStep | null =
    nextState !== null ? { kind: "state", state: nextState } : null;

  // Labels do not place a closed issue, so they change while it is closed: if the second step
  // fails, the card is in the column it left or the one it was meant for, never in a third.
  const steps = (to === "done" ? [stateStep, labelStep] : [labelStep, stateStep]).filter(
    (step): step is BoardMoveStep => step !== null,
  );

  return steps.length === 0 ? { kind: "noop" } : { kind: "execute", steps };
}

export function startBoardCardMove(
  overrides: ReadonlyMap<string, BoardCardOverride>,
  key: string,
  column: BoardColumnId,
  issue: IssueListEntry,
): ReadonlyMap<string, BoardCardOverride> | null {
  if (overrides.get(key)?.moving === true) return null;
  const next = new Map(overrides);
  next.set(key, {
    column,
    moving: true,
    expiresAt: null,
    listedAfter: updatedAtMs(issue),
    from: boardColumnOf(issue),
    issue,
  });
  return next;
}

export function confirmBoardCardMove(
  overrides: ReadonlyMap<string, BoardCardOverride>,
  key: string,
  column: BoardColumnId,
  issue: IssueListEntry,
  now: number,
  /** The issue as read from the tracker just before the write; a listing may be older. */
  before: Pick<IssueSummary, "labels" | "state" | "updatedAt"> = issue,
  ttlMs: number = BOARD_OVERRIDE_TTL_MS,
): ReadonlyMap<string, BoardCardOverride> {
  const next = new Map(overrides);
  next.set(key, {
    column,
    moving: false,
    expiresAt: now + ttlMs,
    listedAfter: updatedAtMs(before),
    from: boardColumnOf(before),
    issue,
  });
  return next;
}

/** Shows an issue that was just filed until a listing has it. */
export function addCreatedBoardCard(
  overrides: ReadonlyMap<string, BoardCardOverride>,
  issue: IssueListEntry,
  now: number,
  ttlMs: number = BOARD_OVERRIDE_TTL_MS,
): ReadonlyMap<string, BoardCardOverride> {
  const next = new Map(overrides);
  next.set(boardCardKey(issue), {
    column: boardColumnOf(issue),
    moving: false,
    expiresAt: now + ttlMs,
    // The snapshot may carry this device's clock, so any listing of the issue counts.
    listedAfter: Number.NEGATIVE_INFINITY,
    from: null,
    issue,
  });
  return next;
}

export function revertBoardCardMove(
  overrides: ReadonlyMap<string, BoardCardOverride>,
  key: string,
): ReadonlyMap<string, BoardCardOverride> {
  if (!overrides.has(key)) return overrides;
  const next = new Map(overrides);
  next.delete(key);
  return next;
}

/**
 * Drops settled overrides once a listing has caught up: it shows the new column, or the issue was
 * moved on since, by another device or in the issue's own panel. A listing that still shows the old
 * column cannot be told from a stale one, so the override stays until it expires.
 */
export function reconcileBoardOverrides(
  overrides: ReadonlyMap<string, BoardCardOverride>,
  entriesByKey: ReadonlyMap<string, IssueListEntry>,
): ReadonlyMap<string, BoardCardOverride> {
  if (overrides.size === 0) return overrides;
  let next: Map<string, BoardCardOverride> | null = null;
  for (const [key, override] of overrides) {
    if (override.moving) continue;
    const listed = entriesByKey.get(key);
    if (listed === undefined) continue;
    const listedAt = updatedAtMs(listed);
    const listedColumn = boardColumnOf(listed);
    const caughtUp =
      listedColumn === override.column
        ? // Trackers keep whole seconds, so a write can leave the time as it was.
          listedAt > override.listedAfter ||
          (listedAt === override.listedAfter && override.from !== override.column)
        : listedAt > override.listedAfter && listedColumn !== override.from;
    if (caughtUp) {
      next ??= new Map(overrides);
      next.delete(key);
    }
  }
  return next ?? overrides;
}

/** Drops settled overrides whose bounded lifetime has elapsed. */
export function expireBoardOverrides(
  overrides: ReadonlyMap<string, BoardCardOverride>,
  now: number,
): ReadonlyMap<string, BoardCardOverride> {
  if (overrides.size === 0) return overrides;
  let next: Map<string, BoardCardOverride> | null = null;
  for (const [key, override] of overrides) {
    if (!override.moving && override.expiresAt !== null && now >= override.expiresAt) {
      next ??= new Map(overrides);
      next.delete(key);
    }
  }
  return next ?? overrides;
}

export function pruneBoardOverrides(
  overrides: ReadonlyMap<string, BoardCardOverride>,
  entriesByKey: ReadonlyMap<string, IssueListEntry>,
  now: number,
): ReadonlyMap<string, BoardCardOverride> {
  return expireBoardOverrides(reconcileBoardOverrides(overrides, entriesByKey), now);
}

export function nextBoardOverrideExpiry(
  overrides: ReadonlyMap<string, BoardCardOverride>,
): number | null {
  let earliest: number | null = null;
  for (const override of overrides.values()) {
    if (override.moving || override.expiresAt === null) continue;
    if (earliest === null || override.expiresAt < earliest) {
      earliest = override.expiresAt;
    }
  }
  return earliest;
}

function updatedAtMs(entry: Pick<IssueSummary, "updatedAt">): number {
  const parsed = Date.parse(entry.updatedAt);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

/** Merges open and closed listings for one project; when both include an issue, newer `updatedAt` wins. */
export function mergeBoardEntries(
  openEntries: ReadonlyArray<IssueListEntry>,
  closedEntries: ReadonlyArray<IssueListEntry>,
  projectId: ProjectId,
): ReadonlyMap<string, IssueListEntry> {
  const byKey = new Map<string, IssueListEntry>();
  const add = (entry: IssueListEntry) => {
    if (entry.projectId !== projectId) return;
    const key = boardCardKey(entry);
    const existing = byKey.get(key);
    if (existing === undefined || updatedAtMs(entry) > updatedAtMs(existing)) {
      byKey.set(key, entry);
    }
  };
  for (const entry of openEntries) add(entry);
  for (const entry of closedEntries) add(entry);
  return byKey;
}

export function buildBoardColumns(
  entriesByKey: ReadonlyMap<string, IssueListEntry>,
  overrides: ReadonlyMap<string, BoardCardOverride>,
): {
  readonly columns: Readonly<Record<BoardColumnId, ReadonlyArray<BoardCard>>>;
  readonly totalCards: number;
} {
  const columns: Record<BoardColumnId, BoardCard[]> = {
    backlog: [],
    todo: [],
    doing: [],
    review: [],
    done: [],
  };

  const combined = new Map<string, IssueListEntry>(entriesByKey);
  for (const [key, override] of overrides) {
    if (!combined.has(key)) {
      combined.set(key, override.issue);
    }
  }

  const ordered = [...combined.entries()].toSorted((left, right) => {
    const diff = updatedAtMs(right[1]) - updatedAtMs(left[1]);
    if (diff !== 0) return diff;
    return right[1].updatedAt.localeCompare(left[1].updatedAt);
  });

  for (const [key, issue] of ordered) {
    const override = overrides.get(key);
    const column = override ? override.column : boardColumnOf(issue);
    const moving = override ? override.moving : false;
    columns[column].push({ key, issue, column, moving });
  }

  return { columns, totalCards: ordered.length };
}

function sameText(left: string | undefined, right: string | undefined): boolean {
  return left?.trim().toLowerCase() === right?.trim().toLowerCase();
}

/**
 * The one repository a project's board shows. A fork's listing covers the repository it was forked
 * from as well, named first; cards must be read from and filed in the fork itself, never upstream.
 */
export function boardRepositoryOf(
  answer: IssueListResult,
  projectId: ProjectId,
): IssueScopeRef | null {
  const candidates: ReadonlyArray<IssueScopeRef> = answer.scopes ?? answer.entries;
  const own = candidates.filter(
    (scope) => scope.projectId === projectId && scope.tracker === BOARD_TRACKER,
  );
  const last = own.at(-1);
  if (last === undefined) return null;
  // Without named scopes a mixed listing does not say which repository is the project's own.
  if (answer.scopes === undefined && own.some((scope) => !sameText(scope.scope, last.scope))) {
    return null;
  }
  return { projectId, tracker: last.tracker, host: last.host, scope: last.scope };
}

/** Narrows a project's listing to the board's repository, leaving out any other tracker. */
export function boardAnswerOf(answer: IssueListResult, projectId: ProjectId): IssueListResult {
  const repository = boardRepositoryOf(answer, projectId);
  const inRepository = (scope: IssueScopeRef) =>
    repository !== null &&
    scope.projectId === projectId &&
    scope.tracker === repository.tracker &&
    sameText(scope.scope, repository.scope) &&
    (repository.host === undefined || sameText(scope.host, repository.host));
  return {
    ...answer,
    trackers: answer.trackers.filter((tracker) => tracker.tracker === BOARD_TRACKER),
    entries: answer.entries.filter(inRepository),
    nextCursors: Object.fromEntries(
      Object.entries(answer.nextCursors).filter(
        ([key]) =>
          repository !== null && sameText(key, `${repository.host ?? ""} ${repository.scope}`),
      ),
    ),
    ...(answer.scopes === undefined ? {} : { scopes: repository === null ? [] : [repository] }),
  };
}

function mergeTrackers(
  answers: ReadonlyArray<IssueListResult>,
): ReadonlyArray<IssueTrackerSummary> {
  const byKey = new Map<string, IssueTrackerSummary>();
  for (const answer of answers) {
    for (const tracker of answer.trackers) {
      const key = `${tracker.tracker}\u0000${tracker.host.toLowerCase()}`;
      const existing = byKey.get(key);
      if (existing === undefined || (!existing.configured && tracker.configured)) {
        byKey.set(key, tracker);
      }
    }
  }
  return [...byKey.values()];
}

function findMatchingTracker(
  trackers: ReadonlyArray<IssueTrackerSummary>,
  scope: Pick<IssueScopeRef, "tracker" | "host">,
): IssueTrackerSummary | undefined {
  const host = scope.host?.trim().toLowerCase();
  return trackers.find(
    (tracker) =>
      tracker.tracker === scope.tracker &&
      (host === undefined || tracker.host.toLowerCase() === host),
  );
}

/** First configured, creatable scope for `projectId` from the listing's scopes or entries. */
export function boardCreateScope(
  answers: ReadonlyArray<IssueListResult>,
  projectId: ProjectId,
): IssueScopeRef | null {
  if (answers.length === 0) return null;
  const trackers = mergeTrackers(answers);
  const candidates: IssueScopeRef[] = [];
  const seen = new Set<string>();

  const pushCandidate = (candidate: IssueScopeRef) => {
    if (candidate.projectId !== projectId) return;
    const key = `${candidate.tracker}\u0000${candidate.host?.trim().toLowerCase() ?? ""}\u0000${candidate.scope.trim().toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };

  for (const answer of answers) {
    if (answer.scopes !== undefined) {
      for (const scope of answer.scopes) pushCandidate(scope);
    }
  }
  if (candidates.length === 0) {
    for (const answer of answers) {
      if (answer.scopes !== undefined) continue;
      for (const entry of answer.entries) {
        pushCandidate({
          projectId: entry.projectId,
          tracker: entry.tracker,
          host: entry.host,
          scope: entry.scope,
        });
      }
    }
  }

  for (const candidate of candidates) {
    const tracker = findMatchingTracker(trackers, candidate);
    if (tracker?.configured && tracker.capabilities?.create === true) {
      return candidate.host === undefined ? { ...candidate, host: tracker.host } : candidate;
    }
  }
  return null;
}

export function resolveBoardStatus(
  input: {
    readonly active: boolean;
    readonly projectId: ProjectId;
    readonly openAnswer: IssueListResult | null;
    readonly closedAnswer: IssueListResult | null;
    readonly openError: string | null;
    readonly closedError: string | null;
    readonly openPending: boolean;
    readonly closedPending: boolean;
    readonly totalCards: number;
  },
  resolve: MessageResolver = mSource,
): {
  readonly status: "loading" | "ready" | "no-tracker" | "no-repository" | "error";
  readonly message: string | null;
  readonly truncated: boolean;
} {
  const truncated =
    input.openAnswer !== null && Object.keys(input.openAnswer.nextCursors).length > 0;

  if (!input.active) {
    return { status: "loading", message: null, truncated: false };
  }

  const answers = [input.openAnswer, input.closedAnswer].filter(
    (answer): answer is IssueListResult => answer !== null,
  );
  const rpcError = input.openError ?? input.closedError;

  if (answers.length === 0) {
    if (input.openPending || input.closedPending) {
      return { status: "loading", message: null, truncated: false };
    }
    if (rpcError !== null) {
      return { status: "error", message: rpcError, truncated: false };
    }
    return { status: "loading", message: null, truncated: false };
  }

  const trackers = mergeTrackers(answers);
  const configuredTrackers = trackers.filter((tracker) => tracker.configured);
  const bothAnswered = input.openAnswer !== null && input.closedAnswer !== null;
  const scopesKnown = answers.every((answer) => answer.scopes !== undefined);
  const projectScopes = answers.flatMap((answer) =>
    (answer.scopes ?? []).filter((scope) => scope.projectId === input.projectId),
  );
  const projectErrors = [
    ...answers.flatMap((answer) =>
      answer.errors
        .filter((error) => error.projectId === input.projectId)
        .map((error) => error.message),
    ),
    ...(input.openError === null ? [] : [input.openError]),
    ...(input.closedError === null ? [] : [input.closedError]),
  ];
  const uniqueErrors = [...new Set(projectErrors)];
  const errorMessage = uniqueErrors.length > 0 ? uniqueErrors.join(" · ") : null;

  const waitingForOtherInitialAnswer =
    (input.openAnswer === null && input.openPending) ||
    (input.closedAnswer === null && input.closedPending);

  if (trackers.length === 0 && input.totalCards === 0) {
    if (waitingForOtherInitialAnswer) {
      return { status: "loading", message: null, truncated: false };
    }
    // The server names a project's repositories even when reading them fails, so an error here is
    // another tracker's, or a later request's, and does not make a GitHub repository possible.
    if (bothAnswered && scopesKnown && projectScopes.length === 0) {
      return {
        status: "no-repository",
        message: resolve(msg("This project has no issue tracker.")),
        truncated: false,
      };
    }
    if (errorMessage !== null) {
      return { status: "error", message: errorMessage, truncated: false };
    }
    return {
      status: "no-tracker",
      message: resolve(msg("This project has no issue tracker.")),
      truncated: false,
    };
  }

  if (trackers.length > 0 && configuredTrackers.length === 0 && input.totalCards === 0) {
    const detail = trackers.find((tracker) => tracker.detail !== null)?.detail ?? null;
    return {
      status: "no-tracker",
      message:
        detail !== null
          ? issueTrackerDetailText(detail, resolve)
          : resolve(msg("This tracker cannot be read right now.")),
      truncated: false,
    };
  }

  if (
    scopesKnown &&
    projectScopes.length === 0 &&
    input.totalCards === 0 &&
    errorMessage === null
  ) {
    return {
      status: "no-tracker",
      message: resolve(msg("This project has no issue tracker.")),
      truncated: false,
    };
  }

  if (input.totalCards === 0 && waitingForOtherInitialAnswer) {
    return { status: "loading", message: null, truncated };
  }

  if (errorMessage !== null) {
    return input.totalCards === 0
      ? { status: "error", message: errorMessage, truncated }
      : { status: "ready", message: errorMessage, truncated };
  }

  return { status: "ready", message: null, truncated };
}
