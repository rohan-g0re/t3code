import { useDroppable } from "@dnd-kit/core";
import { formatCount } from "@t3tools/shared/usageFormat";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import type { BoardColumnId } from "./board.logic";
import { BOARD_COLUMN_LABELS, BoardCard, type BoardViewCard } from "./BoardCard";

export interface BoardColumnProps {
  readonly column: BoardColumnId;
  readonly cards: ReadonlyArray<BoardViewCard>;
  readonly canCreate: boolean;
  readonly canMove: boolean;
  readonly canDrop: boolean;
  readonly onOpenCard: (card: BoardViewCard) => void;
  readonly onMove: (card: BoardViewCard, to: BoardColumnId) => void;
  readonly onCreate: (
    title: string,
    column: Exclude<BoardColumnId, "done">,
  ) => Promise<string | null>;
}

export function BoardColumn({
  column,
  cards,
  canCreate,
  canMove,
  canDrop,
  onOpenCard,
  onMove,
  onCreate,
}: BoardColumnProps) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useFormattingLocale();
  const { isOver, setNodeRef } = useDroppable({ id: column });
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const submittingRef = useRef(false);

  const title = resolve(BOARD_COLUMN_LABELS[column]);
  const highlighted = isOver && canDrop;
  const canAdd = canCreate && column !== "done";

  const cancel = () => {
    if (submittingRef.current) return;
    setAdding(false);
    setDraft("");
    setCreateError(null);
  };

  const submit = async () => {
    if (column === "done" || submittingRef.current) return;
    const trimmed = draft.trim();
    if (trimmed.length === 0) return;
    submittingRef.current = true;
    setSubmitting(true);
    setCreateError(null);
    const error = await onCreate(trimmed, column);
    submittingRef.current = false;
    setSubmitting(false);
    if (error !== null) {
      setCreateError(error);
      return;
    }
    setDraft("");
    setAdding(false);
  };

  return (
    <section
      ref={setNodeRef}
      aria-label={title}
      data-board-column={column}
      data-drop-target={highlighted || undefined}
      className={cn(
        "flex h-full min-h-0 min-w-60 basis-60 flex-1 flex-col rounded-lg border bg-muted/30 transition-colors",
        highlighted
          ? "border-primary/60 bg-accent/40 ring-1 ring-inset ring-primary/30"
          : "border-border/60",
      )}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 px-2.5 pt-2.5 pb-1.5">
        <h3 className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
          <span className="truncate">{title}</span>
          <span
            className="shrink-0 font-mono text-2xs font-normal tabular-nums text-muted-foreground"
            aria-label={gt`${plural(
              { count: cards.length },
              {
                one: part`${{ count: cards.length }} card`,
                other: part`${{ count: cards.length }} cards`,
              },
            )}`}
          >
            {formatCount(cards.length, locale)}
          </span>
        </h3>
      </header>

      {canAdd ? (
        <div className="shrink-0 px-2 pb-1.5">
          {adding ? (
            <form
              className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-card p-2"
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <Input
                size="compact"
                autoFocus
                value={draft}
                disabled={submitting}
                aria-invalid={createError !== null || undefined}
                aria-label={gt`New card title in ${{ column: title }}`}
                placeholder={gt`Card title`}
                onChange={(event) => {
                  setDraft(event.target.value);
                  if (createError !== null) setCreateError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    cancel();
                    return;
                  }
                  if (event.key === "Enter" && event.nativeEvent.isComposing) {
                    event.preventDefault();
                  }
                }}
              />
              {createError !== null ? (
                <p role="alert" className="wrap-break-word text-2xs text-destructive">
                  {createError}
                </p>
              ) : null}
              <div className="flex items-center justify-end gap-1">
                <Button
                  size="xs"
                  variant="ghost-muted"
                  type="button"
                  disabled={submitting}
                  onClick={cancel}
                >
                  <T>Cancel</T>
                </Button>
                <Button
                  size="xs"
                  variant="default"
                  type="submit"
                  disabled={submitting || draft.trim().length === 0}
                  aria-busy={submitting}
                >
                  <T context="verb, add a card to a kanban column">Add</T>
                </Button>
              </div>
            </form>
          ) : (
            <Button
              size="xs"
              variant="ghost-muted"
              className="w-full justify-start"
              onClick={() => {
                setCreateError(null);
                setAdding(true);
              }}
            >
              <PlusIcon aria-hidden />
              <T>Add card</T>
            </Button>
          )}
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-y-contain px-2 pb-2">
        {cards.length === 0 ? (
          <p className="px-2 py-4 text-center text-2xs text-muted-foreground/60">
            <T context="empty kanban column">No cards</T>
          </p>
        ) : (
          cards.map((card) => (
            <BoardCard
              key={card.key}
              card={card}
              canMove={canMove}
              onOpen={onOpenCard}
              onMove={onMove}
            />
          ))
        )}
      </div>
    </section>
  );
}
