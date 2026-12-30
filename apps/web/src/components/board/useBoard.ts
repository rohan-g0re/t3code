import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, IssueListEntry, IssueRef, ProjectId } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import { useContext, useEffect, useEffectEvent, useState } from "react";

import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import {
  issueEnvironment,
  refreshIssueLists,
  useIssueList,
  type IssueListTarget,
} from "~/state/issues";
import { useAtomCommand } from "~/state/use-atom-command";

import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import {
  BOARD_STATUS_LABELS,
  addCreatedBoardCard,
  boardAnswerOf,
  boardColumnOf,
  boardCreateScope,
  buildBoardColumns,
  confirmBoardCardMove,
  expireBoardOverrides,
  mergeBoardEntries,
  nextBoardOverrideExpiry,
  planBoardMove,
  reconcileBoardOverrides,
  resolveBoardStatus,
  revertBoardCardMove,
  startBoardCardMove,
  type BoardCard,
  type BoardColumnId,
} from "./board.logic";
import {
  EMPTY_BOARD_OVERRIDES,
  readBoardOverrides,
  updateBoardOverrides,
  useBoardOverridesStore,
} from "./boardOverrides";

export type { BoardCard };

export interface Board {
  readonly columns: Readonly<Record<BoardColumnId, ReadonlyArray<BoardCard>>>;
  readonly status: "loading" | "ready" | "no-tracker" | "no-repository" | "error";
  readonly message: string | null;
  readonly truncated: boolean;
  readonly refreshing: boolean;
  readonly canCreate: boolean;
  /** `owner/repo` the board reads and files cards in, once known. */
  readonly repository: string | null;
  readonly refresh: () => void;
  readonly move: (card: BoardCard, to: BoardColumnId) => Promise<string | null>;
  readonly create: (
    title: string,
    column: Exclude<BoardColumnId, "done">,
  ) => Promise<BoardCreateOutcome>;
}

export interface BoardCreateOutcome {
  /** Nothing was filed. */
  readonly error: string | null;
  /** The issue was filed, but not into the column asked for. */
  readonly warning: string | null;
}

const OPEN_ISSUES_LIMIT = 200;
const CLOSED_ISSUES_LIMIT = 30;
/** How often the lists are read again while GitHub's index has yet to show a write. */
const SETTLE_REFRESH_MS = 8_000;

export function useBoard(input: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  visible: boolean;
}): Board {
  const { environmentId, projectId, visible } = input;
  const registry = useContext(RegistryContext);
  const messages = useMessages();
  const scopeKey = `${environmentId}\u0000${projectId}`;

  const [openedScope, setOpenedScope] = useState<string | null>(() => (visible ? scopeKey : null));
  if (visible && openedScope !== scopeKey) {
    setOpenedScope(scopeKey);
  }
  const active = visible || openedScope === scopeKey;

  const openTargets: ReadonlyArray<IssueListTarget> = active
    ? [{ environmentId, input: { state: "open", projectId, limit: OPEN_ISSUES_LIMIT } }]
    : [];
  const closedTargets: ReadonlyArray<IssueListTarget> = active
    ? [{ environmentId, input: { state: "closed", projectId, limit: CLOSED_ISSUES_LIMIT } }]
    : [];

  // Two separate calls: answers in one call are keyed per environment and would collide.
  const openList = useIssueList(openTargets);
  const closedList = useIssueList(closedTargets);

  useLiveRefresh(
    () => {
      if (openList.isPending || closedList.isPending) return false;
      openList.reload();
      closedList.reload();
    },
    {
      enabled: visible,
      key: `board:${scopeKey}`,
      refreshOnShow: true,
    },
  );

  const canWriteCreate = useAtomValue(issueEnvironment.create.permissionAtom(environmentId));
  const createIssue = useAtomCommand(issueEnvironment.create, { reportFailure: false });
  const updateIssue = useAtomCommand(issueEnvironment.update, { reportFailure: false });
  const setIssueState = useAtomCommand(issueEnvironment.setState, { reportFailure: false });

  const rawOpenAnswer = openList.answers[0]?.[1] ?? null;
  const rawClosedAnswer = closedList.answers[0]?.[1] ?? null;
  const openAnswer = rawOpenAnswer === null ? null : boardAnswerOf(rawOpenAnswer, projectId);
  const closedAnswer = rawClosedAnswer === null ? null : boardAnswerOf(rawClosedAnswer, projectId);
  const answers = [openAnswer, closedAnswer].filter((answer) => answer !== null);

  const mergedEntries = mergeBoardEntries(
    openAnswer?.entries ?? [],
    closedAnswer?.entries ?? [],
    projectId,
  );

  const storedOverrides = useBoardOverridesStore(
    (state) => state.byScope[scopeKey] ?? EMPTY_BOARD_OVERRIDES,
  );
  const activeOverrides = reconcileBoardOverrides(storedOverrides, mergedEntries);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a listing that caught up settles the card for good, so a later remote change is not masked again
  useEffect(() => {
    if (activeOverrides === storedOverrides) return;
    updateBoardOverrides(scopeKey, (current) =>
      current === storedOverrides ? activeOverrides : current,
    );
  }, [activeOverrides, storedOverrides, scopeKey]);

  const nextExpiry = nextBoardOverrideExpiry(activeOverrides);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears settled optimistic overrides once their bounded lifetime expires
  useEffect(() => {
    if (nextExpiry === null) return;
    const timer = setTimeout(
      () => updateBoardOverrides(scopeKey, (current) => expireBoardOverrides(current, Date.now())),
      Math.max(0, nextExpiry - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [nextExpiry, scopeKey]);

  const reloadToSettle = useEffectEvent(() => {
    if (document.visibilityState !== "visible") return;
    // Reading again would cancel the read in flight.
    if (openList.isPending || closedList.isPending) return;
    openList.reload();
    closedList.reload();
  });
  const awaitingListing = visible && nextExpiry !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-reads this board's lists until GitHub's search index shows the last write; stops when it does or when the override expires
  useEffect(() => {
    if (!awaitingListing) return;
    const timer = setInterval(() => reloadToSettle(), SETTLE_REFRESH_MS);
    return () => clearInterval(timer);
  }, [awaitingListing]);

  const { columns, totalCards } = buildBoardColumns(mergedEntries, activeOverrides);
  const { status, message, truncated } = resolveBoardStatus(
    {
      active,
      projectId,
      openAnswer,
      closedAnswer,
      openError: openList.error,
      closedError: closedList.error,
      openPending: openList.isPending,
      closedPending: closedList.isPending,
      totalCards,
    },
    messages,
  );

  const createScope = boardCreateScope(answers, projectId);
  const canCreate = status === "ready" && canWriteCreate && createScope !== null;
  const repository = (openAnswer ?? closedAnswer)?.scopes?.[0]?.scope ?? null;
  const refreshing = active && (openList.isPending || closedList.isPending);

  const refresh = () => {
    if (!active) return;
    openList.refresh();
    closedList.refresh();
  };

  const readDetail = (targetEnvironmentId: EnvironmentId, reference: IssueRef) => {
    const detailAtom = issueEnvironment.detail({
      environmentId: targetEnvironmentId,
      input: reference,
    });
    issueEnvironment.oweDetailRefresh(registry, detailAtom);
    return executeAtomQuery(registry, detailAtom, { refresh: true, reportFailure: false });
  };

  const move = async (card: BoardCard, to: BoardColumnId): Promise<string | null> => {
    if (readBoardOverrides(scopeKey).get(card.key)?.moving === true) {
      return messages(msg("This issue is already being moved."));
    }
    if (card.column === to) return null;

    updateBoardOverrides(
      scopeKey,
      (current) => startBoardCardMove(current, card.key, to, card.issue) ?? current,
    );
    const revert = () =>
      updateBoardOverrides(scopeKey, (current) => revertBoardCardMove(current, card.key));

    const reference: IssueRef = {
      projectId: card.issue.projectId,
      tracker: card.issue.tracker,
      host: card.issue.host,
      scope: card.issue.scope,
      key: card.issue.key,
    };
    const detailResult = await readDetail(environmentId, reference);
    if (detailResult._tag === "Failure") {
      revert();
      return readableFailure(
        squashAtomCommandFailure(detailResult),
        messages(msg("Could not read the latest issue details.")),
      );
    }
    const detail = detailResult.value;

    const plan = planBoardMove(
      detail,
      to,
      {
        canWriteLabels: registry.get(issueEnvironment.update.permissionAtom(environmentId)),
        canWriteState: registry.get(issueEnvironment.setState.permissionAtom(environmentId)),
      },
      messages,
    );
    if (plan.kind === "error") {
      revert();
      return plan.message;
    }

    const settle = () => {
      updateBoardOverrides(scopeKey, (current) =>
        confirmBoardCardMove(current, card.key, to, card.issue, Date.now(), detail),
      );
      refreshIssueLists(environmentId);
    };

    let closed = false;
    for (const step of plan.kind === "execute" ? plan.steps : []) {
      const result =
        step.kind === "labels"
          ? await updateIssue({ environmentId, input: { ...reference, labels: step.labels } })
          : await setIssueState({ environmentId, input: { ...reference, state: step.state } });
      if (result._tag === "Failure") {
        // The issue is closed, so it is in Done although its old status label stayed on.
        if (closed) settle();
        else {
          revert();
          refreshIssueLists(environmentId);
        }
        return readableFailure(
          squashAtomCommandFailure(result),
          messages(msg("Could not move this issue.")),
        );
      }
      if (step.kind === "state" && to === "done") closed = true;
    }

    settle();
    return null;
  };

  const create = async (
    title: string,
    column: Exclude<BoardColumnId, "done">,
  ): Promise<BoardCreateOutcome> => {
    const failed = (error: string): BoardCreateOutcome => ({ error, warning: null });
    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0) {
      return failed(messages(msg("Enter a title for the issue.")));
    }
    if (!canWriteCreate) {
      return failed(messages(msg("Writing to this tracker needs the source-control write scope.")));
    }
    if (createScope === null) {
      return failed(
        messages(msg("This project has no issue tracker that supports creating issues.")),
      );
    }

    const statusLabel = BOARD_STATUS_LABELS[column];
    const target = {
      projectId: createScope.projectId,
      tracker: createScope.tracker,
      ...(createScope.host === undefined ? {} : { host: createScope.host }),
      scope: createScope.scope,
    };
    const result = await createIssue({
      environmentId,
      input: {
        ...target,
        title: trimmedTitle,
        body: "",
        labels: statusLabel === null ? [] : [statusLabel],
        assignees: [],
      },
    });
    if (result._tag === "Failure") {
      return failed(
        readableFailure(
          squashAtomCommandFailure(result),
          messages(msg("Could not create the issue.")),
        ),
      );
    }

    // GitHub drops a label it will not let this account set, without failing the create.
    const detailResult = await readDetail(environmentId, { ...target, key: result.value.key });
    const timestamp = new Date().toISOString();
    const issue: IssueListEntry | null =
      detailResult._tag === "Success"
        ? detailResult.value
        : createScope.host === undefined
          ? null
          : {
              ...target,
              host: createScope.host,
              projectTitle: createScope.scope,
              key: result.value.key,
              displayKey: result.value.displayKey,
              url: result.value.url,
              title: trimmedTitle,
              author: null,
              state: { category: "open", name: "open" },
              createdAt: timestamp,
              updatedAt: timestamp,
              closedAt: null,
              assignees: [],
              labels: statusLabel === null ? [] : [{ name: statusLabel, color: null }],
              commentCount: 0,
            };
    if (issue !== null) {
      updateBoardOverrides(scopeKey, (current) => addCreatedBoardCard(current, issue, Date.now()));
    }
    refreshIssueLists(environmentId);
    return {
      error: null,
      warning:
        issue !== null && boardColumnOf(issue) !== column
          ? messages(
              msg(
                "GitHub did not set the status label, so the card is in Backlog. Your account needs write access to add labels to this repository.",
              ),
            )
          : null,
    };
  };

  return {
    columns,
    status,
    message,
    truncated,
    refreshing,
    canCreate,
    repository,
    refresh,
    move,
    create,
  };
}
