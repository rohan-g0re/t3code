import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import type { BoardColumnId } from "./board.logic";
import type { BoardViewCard } from "./BoardCard";
import { BoardEmptyState, BoardLoadingGhost, BoardView } from "./BoardView";
import { FILE_BOARD_PATH, type FileBoardCard, type FileCard } from "./fileBoard.logic";
import { FileBoardCardDialog } from "./FileBoardCardDialog";
import { useFileBoard } from "./useFileBoard";

export interface FileBoardPanelProps {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly visible: boolean;
}

function toFileViewCards(cards: ReadonlyArray<FileBoardCard>): ReadonlyArray<BoardViewCard> {
  return cards.map((card) => ({
    kind: "file" as const,
    key: card.key,
    column: card.column,
    moving: card.moving,
    displayKey: `#${card.card.id}`,
    card,
  }));
}

function toFileViewColumns(
  columns: Readonly<Record<BoardColumnId, ReadonlyArray<FileBoardCard>>>,
): Readonly<Record<BoardColumnId, ReadonlyArray<BoardViewCard>>> {
  return {
    backlog: toFileViewCards(columns.backlog),
    todo: toFileViewCards(columns.todo),
    doing: toFileViewCards(columns.doing),
    review: toFileViewCards(columns.review),
    done: toFileViewCards(columns.done),
  };
}

export function FileBoardPanel({ environmentId, workspaceRoot, visible }: FileBoardPanelProps) {
  const gt = useGT();
  const board = useFileBoard({ environmentId, workspaceRoot, visible });
  const scopeKey = `${environmentId}\u0000${workspaceRoot}`;
  const [opened, setOpened] = useState<{
    readonly scopeKey: string;
    readonly card: FileCard;
  } | null>(null);
  if (opened !== null && opened.scopeKey !== scopeKey) setOpened(null);
  const openCard = opened !== null && opened.scopeKey === scopeKey ? opened.card : null;

  const subtitleTooltip = gt`Cards are kept in ${{ path: FILE_BOARD_PATH }} in the project folder.`;

  const renderBoard = () => {
    if (board.status === "loading") {
      return (
        <BoardView
          subtitle={FILE_BOARD_PATH}
          subtitleTooltip={subtitleTooltip}
          subtitleMono
          refreshing={board.refreshing}
          onRefresh={board.refresh}
          fallback={<BoardLoadingGhost />}
        />
      );
    }

    if (board.status === "error") {
      return (
        <BoardView
          subtitle={FILE_BOARD_PATH}
          subtitleTooltip={subtitleTooltip}
          subtitleMono
          refreshing={board.refreshing}
          onRefresh={board.refresh}
          fallback={
            <BoardEmptyState
              title={gt`Could not load board`}
              description={board.message ?? gt`Something went wrong while loading the board.`}
              detail={<span className="font-mono">{FILE_BOARD_PATH}</span>}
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
        subtitle={FILE_BOARD_PATH}
        subtitleTooltip={subtitleTooltip}
        subtitleMono
        refreshing={board.refreshing}
        onRefresh={board.refresh}
        columns={toFileViewColumns(board.columns)}
        warning={board.message}
        canCreate={board.canWrite}
        canMove={board.canWrite}
        onOpenCard={(card) => {
          if (card.kind === "file") {
            setOpened({ scopeKey, card: card.card.card });
          }
        }}
        onMove={async (card, to) => {
          if (card.kind !== "file") return null;
          return await board.move(card.card, to);
        }}
        onCreate={async (title, column) => {
          const error = await board.create(title, column);
          return { error };
        }}
      />
    );
  };

  return (
    <>
      {renderBoard()}
      {/* Stays open over a board that stopped loading, or a failed save would lose what was typed. */}
      {openCard !== null ? (
        <FileBoardCardDialog
          key={`${scopeKey}:${openCard.id}`}
          card={openCard}
          canWrite={board.canWrite}
          onSave={board.edit}
          onDelete={board.remove}
          onClose={() =>
            setOpened((current) =>
              current?.scopeKey === scopeKey && current.card.id === openCard.id ? null : current,
            )
          }
        />
      ) : null}
    </>
  );
}
