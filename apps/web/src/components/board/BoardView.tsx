import {
  DndContext,
  DragOverlay,
  PointerSensor,
  TouchSensor,
  pointerWithin,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
  type PointerSensorOptions,
} from "@dnd-kit/core";
import { T, useGT, useMessages } from "gt-react";
import { KanbanIcon, TriangleAlertIcon } from "lucide-react";
import {
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { cn } from "~/lib/utils";

import { GhostBar } from "../pullRequest/PullRequestGhosts";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { usePortalContainer } from "../ui/portal-container";
import { RefreshIcon } from "../ui/refresh-icon";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { BOARD_COLUMN_IDS, type BoardColumnId } from "./board.logic";
import { BOARD_COLUMN_LABELS, BoardCardOverlay, type BoardViewCard } from "./BoardCard";
import { BoardColumn } from "./BoardColumn";

// Delegate touch pointers to TouchSensor so touch scrolling is not hijacked by distance-based drags.
class BoardPointerSensor extends PointerSensor {
  static override activators = [
    {
      eventName: "onPointerDown" as const,
      handler: (
        { nativeEvent: event }: ReactPointerEvent,
        { onActivation }: PointerSensorOptions,
      ) => {
        if (!event.isPrimary || event.button !== 0 || event.pointerType === "touch") {
          return false;
        }
        onActivation?.({ event });
        return true;
      },
    },
  ];
}

// Keep sensor options referentially stable so DndContext does not rebuild on every render.
const POINTER_SENSOR_OPTIONS = { activationConstraint: { distance: 6 } } as const;
const TOUCH_SENSOR_OPTIONS = { activationConstraint: { delay: 200, tolerance: 5 } } as const;

const GHOST_CARDS_PER_COLUMN = [3, 2, 2, 1, 2] as const;

const EMPTY_VIEW_COLUMNS: Readonly<Record<BoardColumnId, ReadonlyArray<BoardViewCard>>> = {
  backlog: [],
  todo: [],
  doing: [],
  review: [],
  done: [],
};

function isBoardColumnId(value: unknown): value is BoardColumnId {
  return typeof value === "string" && (BOARD_COLUMN_IDS as ReadonlyArray<string>).includes(value);
}

function findCardByKey(
  columns: Readonly<Record<BoardColumnId, ReadonlyArray<BoardViewCard>>>,
  key: string,
): BoardViewCard | null {
  for (const columnId of BOARD_COLUMN_IDS) {
    const match = columns[columnId].find((card) => card.key === key);
    if (match !== undefined) return match;
  }
  return null;
}

export function BoardEmptyState({
  title,
  description,
  detail,
  action,
}: {
  readonly title: ReactNode;
  readonly description: ReactNode;
  readonly detail?: ReactNode;
  readonly action?: ReactNode;
}) {
  return (
    <Empty
      size="compact"
      className="scrollbar-gutter-both min-h-0 justify-center-safe overflow-y-auto [&>*]:shrink-0"
    >
      <EmptyMedia variant="icon">
        <KanbanIcon aria-hidden />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
        {detail ? <EmptyDescription>{detail}</EmptyDescription> : null}
      </EmptyHeader>
      {action ? <div className="flex flex-wrap justify-center gap-2">{action}</div> : null}
    </Empty>
  );
}

export function BoardLoadingGhost() {
  const gt = useGT();
  return (
    <div
      role="status"
      aria-label={gt`Loading board`}
      className="motion-safe:animate-skeleton flex min-h-0 flex-1 gap-2.5 overflow-x-auto overflow-y-hidden overscroll-x-contain p-2.5"
    >
      {BOARD_COLUMN_IDS.map((columnId, columnIndex) => {
        const count = GHOST_CARDS_PER_COLUMN[columnIndex] ?? 2;
        return (
          <div
            key={columnId}
            className="flex h-full min-h-0 min-w-60 basis-60 flex-1 flex-col gap-2 rounded-lg border border-border/60 bg-muted/30 p-2.5"
          >
            <div className="flex items-center gap-2 pb-1">
              <GhostBar className="h-3.5 w-16" />
              <GhostBar className="h-3 w-5" />
            </div>
            {Array.from({ length: count }, (_, cardIndex) => (
              <div
                key={cardIndex}
                className="flex flex-col gap-2 rounded-md border border-border/60 bg-card p-2.5"
              >
                <GhostBar className="h-2.5 w-10" />
                <GhostBar className="h-3.5 w-11/12" />
                <GhostBar className="h-3.5 w-2/3" />
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

export interface BoardViewCreateOutcome {
  readonly error: string | null;
  readonly warning?: string | null;
}

export interface BoardViewProps {
  readonly subtitle: string | null;
  readonly subtitleTooltip?: string;
  readonly subtitleMono?: boolean;
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
  readonly fallback?: ReactNode;
  readonly columns?: Readonly<Record<BoardColumnId, ReadonlyArray<BoardViewCard>>>;
  readonly warning?: string | null;
  readonly banner?: ReactNode;
  readonly canCreate?: boolean;
  readonly canMove?: boolean;
  readonly onOpenCard?: (card: BoardViewCard) => void;
  readonly onMove?: (card: BoardViewCard, to: BoardColumnId) => Promise<string | null>;
  readonly onCreate?: (
    title: string,
    column: Exclude<BoardColumnId, "done">,
  ) => Promise<BoardViewCreateOutcome>;
}

export function BoardView({
  subtitle,
  subtitleTooltip,
  subtitleMono = false,
  refreshing,
  onRefresh,
  fallback,
  columns = EMPTY_VIEW_COLUMNS,
  warning = null,
  banner,
  canCreate = false,
  canMove = true,
  onOpenCard,
  onMove,
  onCreate,
}: BoardViewProps) {
  const gt = useGT();
  const resolve = useMessages();
  const portalContainer = usePortalContainer();
  const [draggedCard, setDraggedCard] = useState<BoardViewCard | null>(null);
  const sensors = useSensors(
    useSensor(BoardPointerSensor, POINTER_SENSOR_OPTIONS),
    useSensor(TouchSensor, TOUCH_SENSOR_OPTIONS),
  );

  const activeCard =
    draggedCard === null ? null : (findCardByKey(columns, draggedCard.key) ?? draggedCard);

  const mountedRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a create that fails after the panel closed has no form left to show its error in
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleMove = async (card: BoardViewCard, to: BoardColumnId) => {
    if (!canMove || card.column === to || card.moving || onMove === undefined) return;
    const error = await onMove(card, to);
    if (error !== null) {
      toastManager.add({
        type: "error",
        title: gt`Could not move ${{ key: card.displayKey }}`,
        description: error,
      });
    }
  };

  const handleCreate = async (title: string, column: Exclude<BoardColumnId, "done">) => {
    if (onCreate === undefined) return null;
    const { error, warning: createWarning = null } = await onCreate(title, column);
    if (createWarning !== null) {
      toastManager.add({
        type: "warning",
        title: gt`Card added to Backlog`,
        description: createWarning,
      });
    }
    if (error !== null && !mountedRef.current) {
      toastManager.add({
        type: "error",
        title: gt`Could not add ${{ title }}`,
        description: error,
      });
    }
    return error;
  };

  const handleDragStart = (event: DragStartEvent) => {
    if (!canMove) return;
    const key = String(event.active.id);
    const card =
      findCardByKey(columns, key) ??
      (event.active.data.current as { card?: BoardViewCard } | undefined)?.card ??
      null;
    if (card !== null && !card.moving) {
      setDraggedCard(card);
    }
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const fallbackCard = draggedCard;
    setDraggedCard(null);
    if (!canMove || event.over === null || !isBoardColumnId(event.over.id)) return;
    const targetColumn = event.over.id;
    const key = String(event.active.id);
    const card = findCardByKey(columns, key) ?? fallbackCard;
    if (card === null || card.moving || card.column === targetColumn) return;
    void handleMove(card, targetColumn);
  };

  const columnTitle = (id: unknown) =>
    isBoardColumnId(id) ? resolve(BOARD_COLUMN_LABELS[id]) : String(id);

  const cardLabel = (id: unknown) => {
    const key = String(id);
    const card = findCardByKey(columns, key) ?? (draggedCard?.key === key ? draggedCard : null);
    return card ? card.displayKey : key;
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3">
        <div className="flex min-w-0 items-baseline gap-2">
          <h2 className="shrink-0 text-xs font-medium text-foreground">
            <T context="kanban board panel title">Board</T>
          </h2>
          {subtitle !== null ? (
            subtitleTooltip !== undefined ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      className={cn(
                        "truncate text-2xs text-muted-foreground",
                        subtitleMono && "font-mono",
                      )}
                    />
                  }
                >
                  {subtitle}
                </TooltipTrigger>
                <TooltipPopup side="bottom">{subtitleTooltip}</TooltipPopup>
              </Tooltip>
            ) : (
              <span
                className={cn(
                  "truncate text-2xs text-muted-foreground",
                  subtitleMono && "font-mono",
                )}
              >
                {subtitle}
              </span>
            )
          ) : null}
        </div>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          onClick={onRefresh}
          disabled={refreshing}
          aria-busy={refreshing}
          aria-label={gt`Refresh board`}
        >
          <RefreshIcon size="sm" refreshing={refreshing} />
        </Button>
      </header>

      {fallback !== undefined ? (
        fallback
      ) : (
        <>
          {warning !== null ? (
            <div className="shrink-0 px-2.5 pt-2">
              <Alert variant="warning" size="compact">
                <TriangleAlertIcon aria-hidden />
                <AlertDescription>{warning}</AlertDescription>
                <AlertAction>
                  <Button size="xs" variant="outline" onClick={onRefresh} disabled={refreshing}>
                    <T>Retry</T>
                  </Button>
                </AlertAction>
              </Alert>
            </div>
          ) : null}

          {banner}

          <DndContext
            sensors={sensors}
            collisionDetection={pointerWithin}
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
            onDragCancel={() => setDraggedCard(null)}
            accessibility={{
              announcements: {
                onDragStart: ({ active }) => gt`Picked up ${{ card: cardLabel(active.id) }}.`,
                onDragOver: ({ active, over }) =>
                  over === null
                    ? undefined
                    : gt`${{ card: cardLabel(active.id) }} is over ${{ column: columnTitle(over.id) }}.`,
                onDragMove: () => undefined,
                onDragEnd: ({ active, over }) =>
                  over === null
                    ? gt`Put ${{ card: cardLabel(active.id) }} back.`
                    : gt`Dropped ${{ card: cardLabel(active.id) }} in ${{ column: columnTitle(over.id) }}.`,
                onDragCancel: ({ active }) => gt`Put ${{ card: cardLabel(active.id) }} back.`,
              },
            }}
          >
            <div className="flex min-h-0 flex-1 gap-2.5 overflow-x-auto overflow-y-hidden overscroll-x-contain p-2.5">
              {BOARD_COLUMN_IDS.map((columnId) => (
                <BoardColumn
                  key={columnId}
                  column={columnId}
                  cards={columns[columnId]}
                  canCreate={canCreate}
                  canMove={canMove}
                  canDrop={canMove && activeCard !== null && activeCard.column !== columnId}
                  onOpenCard={(card) => onOpenCard?.(card)}
                  onMove={(card, to) => void handleMove(card, to)}
                  onCreate={handleCreate}
                />
              ))}
            </div>
            {createPortal(
              <DragOverlay dropAnimation={null} zIndex={100}>
                {activeCard ? <BoardCardOverlay card={activeCard} /> : null}
              </DragOverlay>,
              portalContainer ?? document.body,
            )}
          </DndContext>
        </>
      )}
    </div>
  );
}
