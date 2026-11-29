import { renderHook, act } from '@testing-library/react';
import useRowSelection from './useRowSelection';

interface Row {
  id: string;
  name: string;
}

const getId = (row: Row) => row.id;

const row = (id: string): Row => ({ id, name: `Row ${id}` });
const all = ['1', '2', '3', '4', '5'].map(row);

/** Two rows per page, like a table showing page 1 of a 5-row set. */
const render = (rows: Row[] = all, pageRows: Row[] = all.slice(0, 2)) =>
  renderHook(
    ({ rows: r, pageRows: p }: { rows: Row[]; pageRows: Row[] }) =>
      useRowSelection<Row>({ rows: r, pageRows: p, getId }),
    { initialProps: { rows, pageRows } }
  );

describe('useRowSelection', () => {
  it('starts with nothing selected', () => {
    const { result } = render();

    expect(result.current.selectedCount).toBe(0);
    expect(result.current.selectedIds).toEqual([]);
    expect(result.current.pageState).toBe('none');
  });

  it('toggles a row on and off', () => {
    const { result } = render();

    act(() => result.current.toggle('3'));
    expect(result.current.selectedIds).toEqual(['3']);
    expect(result.current.isSelected('3')).toBe(true);

    act(() => result.current.toggle('3'));
    expect(result.current.selectedIds).toEqual([]);
  });

  it('returns ids in display order, not the order they were ticked', () => {
    const { result } = render();

    act(() => result.current.toggle('4'));
    act(() => result.current.toggle('1'));
    act(() => result.current.toggle('3'));

    expect(result.current.selectedIds).toEqual(['1', '3', '4']);
  });

  it('returns the rows themselves, for a confirmation that names them', () => {
    const { result } = render();

    act(() => result.current.toggle('2'));

    expect(result.current.selectedRows).toEqual([row('2')]);
  });

  describe('header checkbox', () => {
    it('reads as indeterminate when only part of the page is on', () => {
      const { result } = render();

      act(() => result.current.toggle('1'));

      expect(result.current.pageState).toBe('some');
    });

    it('selects the whole page, and only the page', () => {
      const { result } = render();

      act(() => result.current.togglePage());

      expect(result.current.selectedIds).toEqual(['1', '2']);
      expect(result.current.pageState).toBe('all');
    });

    it('clears the page when every row on it is already on', () => {
      const { result } = render();

      act(() => result.current.togglePage());
      act(() => result.current.togglePage());

      expect(result.current.selectedCount).toBe(0);
    });

    it('completes a partly selected page rather than clearing it', () => {
      const { result } = render();

      act(() => result.current.toggle('1'));
      act(() => result.current.togglePage());

      expect(result.current.selectedIds).toEqual(['1', '2']);
    });

    it('is reported as off for an empty page', () => {
      const { result } = render(all, []);

      expect(result.current.pageState).toBe('none');
    });
  });

  describe('pruning', () => {
    it('keeps a selection made on another page', () => {
      const { result, rerender } = render();

      act(() => result.current.toggle('1'));
      // Page 2 of the same filtered set.
      rerender({ rows: all, pageRows: all.slice(2, 4) });

      expect(result.current.selectedIds).toEqual(['1']);
    });

    it('drops a row that the filter has removed', () => {
      const { result, rerender } = render();

      act(() => result.current.toggle('1'));
      act(() => result.current.toggle('4'));
      expect(result.current.selectedCount).toBe(2);

      // A search that leaves only rows 4 and 5.
      const narrowed = [row('4'), row('5')];
      rerender({ rows: narrowed, pageRows: narrowed });

      // Row 1 is no longer on screen, so it cannot be deleted by mistake.
      expect(result.current.selectedIds).toEqual(['4']);
    });

    it('drops a row that was deleted from the underlying set', () => {
      const { result, rerender } = render();

      act(() => result.current.togglePage());
      expect(result.current.selectedCount).toBe(2);

      const remaining = all.filter((r) => r.id !== '1');
      rerender({ rows: remaining, pageRows: remaining.slice(0, 2) });

      expect(result.current.selectedIds).toEqual(['2']);
    });

    it('restores a selection if the filter widens again', () => {
      const { result, rerender } = render();

      act(() => result.current.toggle('1'));

      const narrowed = [row('4'), row('5')];
      rerender({ rows: narrowed, pageRows: narrowed });
      expect(result.current.selectedCount).toBe(0);

      rerender({ rows: all, pageRows: all.slice(0, 2) });
      expect(result.current.selectedIds).toEqual(['1']);
    });
  });

  it('clears everything', () => {
    const { result } = render();

    act(() => result.current.togglePage());
    act(() => result.current.clear());

    expect(result.current.selectedCount).toBe(0);
    expect(result.current.pageState).toBe('none');
  });
});
