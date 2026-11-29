import { useCallback, useMemo, useState } from 'react';

/** Whether the header checkbox should read as off, indeterminate or on. */
export type PageSelectionState = 'none' | 'some' | 'all';

export interface RowSelection<T> {
  /** Ids of selected rows, in the order the table displays them. */
  selectedIds: string[];
  selectedCount: number;
  /** Selected rows, in display order. */
  selectedRows: T[];
  isSelected: (id: string) => boolean;
  toggle: (id: string) => void;
  /** Selects every row on the current page, or clears them if all are already on. */
  togglePage: () => void;
  pageState: PageSelectionState;
  clear: () => void;
}

interface Options<T> {
  /** Every row after searching and filtering. Selection is confined to these. */
  rows: T[];
  /** The current page of rows, which the header checkbox acts on. */
  pageRows: T[];
  /** Stable row identity. Pass a module-level constant, not an inline arrow. */
  getId: (row: T) => string;
}

/**
 * Checkbox selection for a table, for bulk actions.
 *
 * The selection is derived from `rows` rather than stored as a free-standing
 * list, so a row that leaves the filtered set -- because the search changed, a
 * filter moved, or it was just deleted -- drops out of the selection on its own.
 * That matters for deletion: it is not possible to confirm a count of 5 and
 * delete something that is no longer on screen.
 *
 * Selection does survive paging, because paging does not change which rows the
 * user is working with.
 */
export function useRowSelection<T>({ rows, pageRows, getId }: Options<T>): RowSelection<T> {
  const [picked, setPicked] = useState<Set<string>>(() => new Set());

  // Intersected with the visible rows on every read, which is what prunes a
  // stale id without needing an effect to write state back.
  const selectedRows = useMemo(
    () => rows.filter((row) => picked.has(getId(row))),
    [rows, picked, getId]
  );

  const selectedIds = useMemo(() => selectedRows.map(getId), [selectedRows, getId]);

  const isSelected = useCallback((id: string) => picked.has(id), [picked]);

  const toggle = useCallback((id: string) => {
    setPicked((previous) => {
      const next = new Set(previous);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const pageIds = useMemo(() => pageRows.map(getId), [pageRows, getId]);

  const pageState: PageSelectionState = useMemo(() => {
    if (pageIds.length === 0) return 'none';
    const on = pageIds.filter((id) => picked.has(id)).length;
    if (on === 0) return 'none';
    return on === pageIds.length ? 'all' : 'some';
  }, [pageIds, picked]);

  const togglePage = useCallback(() => {
    setPicked((previous) => {
      const next = new Set(previous);
      const everyOne = pageIds.length > 0 && pageIds.every((id) => next.has(id));

      pageIds.forEach((id) => {
        if (everyOne) {
          next.delete(id);
        } else {
          next.add(id);
        }
      });

      return next;
    });
  }, [pageIds]);

  const clear = useCallback(() => setPicked(new Set()), []);

  return {
    selectedIds,
    selectedCount: selectedIds.length,
    selectedRows,
    isSelected,
    toggle,
    togglePage,
    pageState,
    clear
  };
}

export default useRowSelection;
