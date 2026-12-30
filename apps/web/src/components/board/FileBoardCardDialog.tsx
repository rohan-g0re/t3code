import { T, useGT } from "gt-react";
import { Trash2Icon, TriangleAlertIcon } from "lucide-react";
import { useId, useState } from "react";

import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";
import type { FileCard } from "./fileBoard.logic";

export interface FileBoardCardDialogProps {
  readonly card: FileCard;
  readonly canWrite: boolean;
  readonly onSave: (
    id: number,
    changes: { title?: string; notes?: string },
  ) => Promise<string | null>;
  readonly onDelete: (id: number) => Promise<string | null>;
  readonly onClose: () => void;
}

export function FileBoardCardDialog({
  card,
  canWrite,
  onSave,
  onDelete,
  onClose,
}: FileBoardCardDialogProps) {
  const gt = useGT();
  const titleId = useId();
  const notesId = useId();
  const [title, setTitle] = useState(card.title);
  const [notes, setNotes] = useState(card.notes);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const handleSave = async () => {
    if (!canWrite || busy || confirmingDelete) return;
    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0) return;

    const changes: { title?: string; notes?: string } = {};
    if (trimmedTitle !== card.title) {
      changes.title = trimmedTitle;
    }
    if (notes !== card.notes) {
      changes.notes = notes;
    }
    if (changes.title === undefined && changes.notes === undefined) {
      onClose();
      return;
    }

    setBusy(true);
    setError(null);
    const saveError = await onSave(card.id, changes);
    setBusy(false);
    if (saveError !== null) {
      setError(saveError);
      return;
    }
    onClose();
  };

  const handleDelete = async () => {
    if (!canWrite || busy) return;
    setBusy(true);
    setError(null);
    const deleteError = await onDelete(card.id);
    setBusy(false);
    if (deleteError !== null) {
      setError(deleteError);
      setConfirmingDelete(false);
      return;
    }
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-lg">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSave();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <span className="flex items-center gap-2">
                <span className="font-mono text-muted-foreground">{`#${card.id}`}</span>
                <span>{canWrite ? <T>Edit card</T> : <T>Card details</T>}</span>
              </span>
            </DialogTitle>
            {!canWrite ? (
              <DialogDescription>
                <T>This board is read-only.</T>
              </DialogDescription>
            ) : null}
          </DialogHeader>

          <DialogPanel>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={titleId}>
                <T>Title</T>
              </Label>
              <Input
                id={titleId}
                dir="auto"
                autoFocus={canWrite}
                readOnly={!canWrite}
                disabled={busy || confirmingDelete}
                value={title}
                placeholder={gt`Card title`}
                onChange={(event) => {
                  setTitle(event.target.value);
                  if (error !== null) setError(null);
                }}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor={notesId}>
                <T>Notes</T>
              </Label>
              <Textarea
                id={notesId}
                dir="auto"
                rows={5}
                readOnly={!canWrite}
                disabled={busy || confirmingDelete}
                value={notes}
                placeholder={canWrite ? gt`Add notes` : gt`No notes`}
                onChange={(event) => {
                  setNotes(event.target.value);
                  if (error !== null) setError(null);
                }}
              />
            </div>

            {error !== null ? (
              <Alert variant="error" size="compact">
                <TriangleAlertIcon aria-hidden />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}

            {confirmingDelete ? (
              <Alert variant="warning" size="compact">
                <TriangleAlertIcon aria-hidden />
                <AlertDescription>
                  <T>Delete this card? This cannot be undone.</T>
                </AlertDescription>
              </Alert>
            ) : null}
          </DialogPanel>

          <DialogFooter>
            {!canWrite ? (
              <Button type="button" variant="outline" onClick={onClose}>
                <T>Close</T>
              </Button>
            ) : confirmingDelete ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setConfirmingDelete(false);
                    setError(null);
                  }}
                >
                  <T>Keep card</T>
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  disabled={busy}
                  aria-busy={busy}
                  onClick={() => void handleDelete()}
                >
                  <Trash2Icon aria-hidden />
                  <T>Confirm delete</T>
                </Button>
              </>
            ) : (
              <div className="flex w-full flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
                <Button
                  type="button"
                  variant="destructive-outline"
                  disabled={busy}
                  onClick={() => {
                    setError(null);
                    setConfirmingDelete(true);
                  }}
                >
                  <Trash2Icon aria-hidden />
                  <T>Delete</T>
                </Button>
                <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
                  <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
                    <T>Cancel</T>
                  </Button>
                  <Button
                    type="submit"
                    disabled={busy || title.trim().length === 0}
                    aria-busy={busy}
                  >
                    <T>Save</T>
                  </Button>
                </div>
              </div>
            )}
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
