import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type {
  EnvironmentId,
  IssueListEntry,
  ProjectId,
  RepositoryIdentity,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { useProject } from "~/state/entities";

import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import type { BoardColumnId } from "./board.logic";
import type { BoardViewCard } from "./BoardCard";
import { BoardEmptyState, BoardLoadingGhost, BoardView } from "./BoardView";
import { FileBoardPanel } from "./FileBoardPanel";
import { useBoard, type BoardCard as IssueBoardCard } from "./useBoard";

function isGitHubRepositoryIdentity(identity: RepositoryIdentity | null | undefined): boolean {
  if (identity == null) return false;
  if (identity.provider?.trim().toLowerCase() === "github") return true;
  if (
    sourceControlClients
      .issueBindings(identity)
      .some((binding) => binding.tracker.trim().toLowerCase() === "github")
  ) {
    return true;
  }
  if (identity.canonicalKey.trim().toLowerCase().startsWith("github.com/")) return true;
  return identity.origin?.canonicalKey.trim().toLowerCase().startsWith("github.com/") === true;
}

function toIssueViewCards(cards: ReadonlyArray<IssueBoardCard>): ReadonlyArray<BoardViewCard> {
  return cards.map((card) => ({
    kind: "issue" as const,
    key: card.key,
    column: card.column,
    moving: card.moving,
    displayKey: card.issue.displayKey,
    card,
  }));
}

function toIssueViewColumns(
  columns: Readonly<Record<BoardColumnId, ReadonlyArray<IssueBoardCard>>>,
): Readonly<Record<BoardColumnId, ReadonlyArray<BoardViewCard>>> {
  return {
    backlog: toIssueViewCards(columns.backlog),
    todo: toIssueViewCards(columns.todo),
    doing: toIssueViewCards(columns.doing),
    review: toIssueViewCards(columns.review),
    done: toIssueViewCards(columns.done),
  };
}

function ProjectBoardPanel({
  environmentId,
  projectId,
  visible,
  onOpenIssue,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly visible: boolean;
  readonly onOpenIssue: (issue: IssueListEntry) => void;
}) {
  const gt = useGT();
  const board = useBoard({ environmentId, projectId, visible });
  const project = useProject(
    board.status === "no-repository" ? { environmentId, projectId } : null,
  );

  if (board.status === "no-repository") {
    if (project === null) {
      return (
        <BoardView
          subtitle={null}
          refreshing={board.refreshing}
          onRefresh={board.refresh}
          fallback={<BoardLoadingGhost />}
        />
      );
    }

    if (!isGitHubRepositoryIdentity(project.repositoryIdentity)) {
      return (
        <FileBoardPanel
          environmentId={environmentId}
          workspaceRoot={project.workspaceRoot}
          visible={visible}
        />
      );
    }

    return (
      <BoardView
        subtitle={board.repository}
        refreshing={board.refreshing}
        onRefresh={board.refresh}
        fallback={
          <BoardEmptyState
            title={gt`No GitHub issue tracker`}
            description={gt`The board needs a project with a GitHub repository.`}
            detail={board.message}
            action={
              <Button
                size="sm"
                variant="outline"
                onClick={board.refresh}
                disabled={board.refreshing}
                aria-busy={board.refreshing}
              >
                <RefreshIcon size="sm" refreshing={board.refreshing} />
                <T>Retry</T>
              </Button>
            }
          />
        }
      />
    );
  }

  if (board.status === "loading") {
    return (
      <BoardView
        subtitle={board.repository}
        refreshing={board.refreshing}
        onRefresh={board.refresh}
        fallback={<BoardLoadingGhost />}
      />
    );
  }

  if (board.status === "no-tracker") {
    return (
      <BoardView
        subtitle={board.repository}
        refreshing={board.refreshing}
        onRefresh={board.refresh}
        fallback={
          <BoardEmptyState
            title={gt`No GitHub issue tracker`}
            description={gt`The board needs a project with a GitHub repository.`}
            detail={board.message}
          />
        }
      />
    );
  }

  if (board.status === "error") {
    return (
      <BoardView
        subtitle={board.repository}
        refreshing={board.refreshing}
        onRefresh={board.refresh}
        fallback={
          <BoardEmptyState
            title={gt`Could not load board`}
            description={board.message ?? gt`Something went wrong while loading issues.`}
            action={
              <Button
                size="sm"
                variant="outline"
                onClick={board.refresh}
                disabled={board.refreshing}
                aria-busy={board.refreshing}
              >
                <RefreshIcon size="sm" refreshing={board.refreshing} />
                <T>Retry</T>
              </Button>
            }
          />
        }
      />
    );
  }

  return (
    <BoardView
      subtitle={board.repository}
      refreshing={board.refreshing}
      onRefresh={board.refresh}
      columns={toIssueViewColumns(board.columns)}
      warning={board.message}
      banner={
        board.truncated ? (
          <div className="shrink-0 border-b border-border/60 bg-muted/30 px-3 py-1 text-2xs text-muted-foreground">
            <T>Showing the latest open issues. Some older issues may not appear on the board.</T>
          </div>
        ) : null
      }
      canCreate={board.canCreate}
      canMove
      onOpenCard={(card) => {
        if (card.kind === "issue") {
          onOpenIssue(card.card.issue);
        }
      }}
      onMove={async (card, to) => {
        if (card.kind !== "issue") return null;
        return await board.move(card.card, to);
      }}
      onCreate={board.create}
    />
  );
}

export function BoardPanel(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  /** False until the environment has said what it supports, as when it is still connecting. */
  capabilityKnown?: boolean;
  issuesSupported: boolean;
  visible: boolean;
  onOpenIssue: (issue: IssueListEntry) => void;
}): ReactNode {
  const gt = useGT();

  if (props.capabilityKnown === false) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-background">
        <BoardLoadingGhost />
      </div>
    );
  }

  if (!props.issuesSupported) {
    return (
      <BoardEmptyState
        title={gt`Board unavailable`}
        description={gt`Update this environment's T3 Code server to use the board.`}
      />
    );
  }

  if (props.projectId === null) {
    return (
      <BoardEmptyState
        title={gt`This thread has no project.`}
        description={gt`Open a thread in a project to view its board.`}
      />
    );
  }

  return (
    <ProjectBoardPanel
      environmentId={props.environmentId}
      projectId={props.projectId}
      visible={props.visible}
      onOpenIssue={props.onOpenIssue}
    />
  );
}
