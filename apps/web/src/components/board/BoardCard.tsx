import { useDraggable } from "@dnd-kit/core";
import type { IssueListEntry } from "@t3tools/contracts";
import { formatCount } from "@t3tools/shared/usageFormat";
import { msg, part, plural, T, useGT, useMessages, type Msg } from "gt-react";
import { MessageSquareIcon, MoreHorizontalIcon } from "lucide-react";
import { memo } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import {
  PullRequestActorAvatar,
  PullRequestLabelChip,
} from "../pullRequest/pullRequestPresentation";
import { Button } from "../ui/button";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import {
  BOARD_COLUMN_IDS,
  type BoardCard as IssueBoardCard,
  type BoardColumnId,
} from "./board.logic";
import type { FileBoardCard, FileCard } from "./fileBoard.logic";

export const BOARD_COLUMN_LABELS: Record<BoardColumnId, string | Msg> = {
  backlog: msg({ context: "kanban board column" })`Backlog`,
  todo: msg({ context: "kanban board column" })`Todo`,
  doing: msg({ context: "kanban board column" })`Doing`,
  review: msg({ context: "kanban board column" })`Review`,
  done: msg({ context: "kanban board column" })`Done`,
};

export type BoardViewCard =
  | {
      readonly kind: "issue";
      readonly key: string;
      readonly column: BoardColumnId;
      readonly moving: boolean;
      readonly displayKey: string;
      readonly card: IssueBoardCard;
    }
  | {
      readonly kind: "file";
      readonly key: string;
      readonly column: BoardColumnId;
      readonly moving: boolean;
      readonly displayKey: string;
      readonly card: FileBoardCard;
    };

function isStatusLabel(name: string): boolean {
  return name.trim().toLowerCase().startsWith("status:");
}

function IssueCardContent({
  issue,
  reserveMenuSpace,
}: {
  readonly issue: IssueListEntry;
  readonly reserveMenuSpace: boolean;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const labels = issue.labels.filter((label) => !isStatusLabel(label.name));
  const hasFooter = issue.commentCount > 0 || issue.assignees.length > 0;

  return (
    <>
      <div className={cn("flex min-w-0 items-center gap-1.5", reserveMenuSpace && "pr-6")}>
        <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
          {issue.displayKey}
        </span>
      </div>
      <p
        className="line-clamp-3 min-w-0 wrap-anywhere text-xs font-medium leading-snug text-foreground"
        dir={textDirection(issue.title)}
      >
        {issue.title}
      </p>
      {labels.length > 0 ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {labels.map((label) => (
            <PullRequestLabelChip key={label.name} label={label} size="sm" />
          ))}
        </div>
      ) : null}
      {hasFooter ? (
        <div className="flex items-center justify-between gap-2 pt-0.5 text-2xs text-muted-foreground">
          {issue.commentCount > 0 ? (
            <span
              className="inline-flex items-center gap-0.5 tabular-nums"
              aria-label={gt`${plural(
                { count: issue.commentCount },
                {
                  one: part`${{ count: issue.commentCount }} comment`,
                  other: part`${{ count: issue.commentCount }} comments`,
                },
              )}`}
            >
              <MessageSquareIcon aria-hidden className="size-3" />
              {formatCount(issue.commentCount, locale)}
            </span>
          ) : (
            <span />
          )}
          {issue.assignees.length > 0 ? (
            <span className="flex items-center -space-x-1">
              {issue.assignees.slice(0, 3).map((assignee) => (
                <PullRequestActorAvatar
                  key={assignee.login}
                  actor={assignee}
                  className="ring-1 ring-card"
                />
              ))}
            </span>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function FileCardContent({
  card,
  reserveMenuSpace,
}: {
  readonly card: FileCard;
  readonly reserveMenuSpace: boolean;
}) {
  const notes = card.notes.trim();

  return (
    <>
      <div className={cn("flex min-w-0 items-center gap-1.5", reserveMenuSpace && "pr-6")}>
        <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
          {`#${card.id}`}
        </span>
      </div>
      <p
        className="line-clamp-3 min-w-0 wrap-anywhere text-xs font-medium leading-snug text-foreground"
        dir={textDirection(card.title)}
      >
        {card.title}
      </p>
      {notes.length > 0 ? (
        <p
          className="line-clamp-2 min-w-0 whitespace-pre-line wrap-anywhere text-2xs leading-snug text-muted-foreground"
          dir={textDirection(notes)}
        >
          {notes}
        </p>
      ) : null}
    </>
  );
}

function BoardCardContent({
  card,
  reserveMenuSpace,
}: {
  readonly card: BoardViewCard;
  readonly reserveMenuSpace: boolean;
}) {
  return card.kind === "issue" ? (
    <IssueCardContent issue={card.card.issue} reserveMenuSpace={reserveMenuSpace} />
  ) : (
    <FileCardContent card={card.card.card} reserveMenuSpace={reserveMenuSpace} />
  );
}

export interface BoardCardProps {
  readonly card: BoardViewCard;
  readonly canMove: boolean;
  readonly onOpen: (card: BoardViewCard) => void;
  readonly onMove: (card: BoardViewCard, to: BoardColumnId) => void;
}

function BoardCardImpl({ card, canMove, onOpen, onMove }: BoardCardProps) {
  const gt = useGT();
  const resolve = useMessages();
  const draggable = canMove && !card.moving;
  const { listeners, setNodeRef, setActivatorNodeRef, isDragging } = useDraggable({
    id: card.key,
    disabled: !draggable,
    data: { card },
  });
  const otherColumns = BOARD_COLUMN_IDS.filter((column) => column !== card.column);

  return (
    <div
      ref={setNodeRef}
      data-board-card-key={card.key}
      data-dragging={isDragging || undefined}
      data-moving={card.moving || undefined}
      className={cn(
        "group/board-card relative rounded-md border border-border/70 bg-card text-card-foreground shadow-2xs transition-colors",
        !card.moving && "hover:border-border hover:bg-accent/35",
        isDragging && "opacity-40",
        card.moving && "opacity-55",
      )}
    >
      {/* Keep the card activator a sibling of the menu trigger so interactive controls never nest. */}
      <div
        ref={setActivatorNodeRef}
        role="button"
        tabIndex={0}
        onClick={() => onOpen(card)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onOpen(card);
          }
        }}
        {...listeners}
        className={cn(
          "flex w-full select-none flex-col gap-1.5 rounded-md p-2.5 text-left outline-none",
          "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          draggable ? "cursor-grab active:cursor-grabbing" : "cursor-pointer",
        )}
      >
        <BoardCardContent card={card} reserveMenuSpace={canMove} />
      </div>
      {canMove ? (
        <div
          className={cn(
            "absolute top-1.5 right-1.5 opacity-70 transition-opacity",
            "group-hover/board-card:opacity-100 group-focus-within/board-card:opacity-100",
            "has-[[data-popup-open]]:opacity-100 pointer-coarse:opacity-100",
          )}
        >
          <Menu>
            <MenuTrigger
              render={
                <Button
                  variant="ghost-muted"
                  size="icon-micro"
                  disabled={card.moving}
                  aria-label={gt`Move to: ${{ key: card.displayKey }}`}
                >
                  <MoreHorizontalIcon aria-hidden />
                </Button>
              }
            />
            <MenuPopup align="end" side="bottom">
              <MenuGroup>
                <MenuGroupLabel>
                  <T>Move to</T>
                </MenuGroupLabel>
                {otherColumns.map((targetColumn) => (
                  <MenuItem
                    key={targetColumn}
                    disabled={card.moving}
                    onClick={() => onMove(card, targetColumn)}
                  >
                    {resolve(BOARD_COLUMN_LABELS[targetColumn])}
                  </MenuItem>
                ))}
              </MenuGroup>
            </MenuPopup>
          </Menu>
        </div>
      ) : null}
    </div>
  );
}

export const BoardCard = memo(BoardCardImpl);

export function BoardCardOverlay({ card }: { readonly card: BoardViewCard }) {
  return (
    <div className="pointer-events-none flex w-full flex-col gap-1.5 rounded-md border border-border bg-card p-2.5 text-left text-card-foreground shadow-lg ring-1 ring-inset ring-ring/25">
      <BoardCardContent card={card} reserveMenuSpace={false} />
    </div>
  );
}
