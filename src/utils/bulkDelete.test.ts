import { runBulkDelete, describeBulkDelete, FailedDelete } from './bulkDelete';

interface Row {
  id: string;
  name: string;
}

const rows: Row[] = [
  { id: '1', name: 'Alpha' },
  { id: '2', name: 'Beta' },
  { id: '3', name: 'Gamma' }
];

const nameOf = (row: Row) => row.name;

describe('runBulkDelete', () => {
  it('reports every deletion when all succeed', async () => {
    const outcome = await runBulkDelete(rows, async () => ({ success: true }), nameOf);

    expect(outcome).toEqual({ deleted: 3, failed: [], deletedRows: rows });
  });

  it('carries on past a failure instead of stopping at the first', async () => {
    const outcome = await runBulkDelete(
      rows,
      async (row) =>
        row.id === '2'
          ? { success: false, message: 'Referenced by a purchase' }
          : { success: true },
      nameOf
    );

    expect(outcome.deleted).toBe(2);
    expect(outcome.failed).toEqual([
      { name: 'Beta', reason: 'Referenced by a purchase' }
    ]);
    // The rows that went are returned, so a caller pruning local state does not
    // have to match them back by name.
    expect(outcome.deletedRows).toEqual([rows[0], rows[2]]);
  });

  it('treats a thrown error as a failure for that row only', async () => {
    const outcome = await runBulkDelete(
      rows,
      async (row) => {
        if (row.id === '1') throw new Error('Network down');
        return { success: true };
      },
      nameOf
    );

    expect(outcome.deleted).toBe(2);
    expect(outcome.failed).toEqual([{ name: 'Alpha', reason: 'Network down' }]);
    expect(outcome.deletedRows).toEqual([rows[1], rows[2]]);
  });

  it('falls back to error when there is no message', async () => {
    const outcome = await runBulkDelete(
      [rows[0]],
      async () => ({ success: false, error: 'FK constraint' }),
      nameOf
    );

    expect(outcome.failed[0].reason).toBe('FK constraint');
    expect(outcome.deletedRows).toEqual([]);
  });

  it('never leaves a reason blank', async () => {
    const outcome = await runBulkDelete([rows[0]], async () => ({ success: false }), nameOf);

    expect(outcome.failed[0].reason).toBe('Unknown error');
  });

  it('deletes in the order given, one at a time', async () => {
    const seen: string[] = [];
    await runBulkDelete(
      rows,
      async (row) => {
        seen.push(row.id);
        return { success: true };
      },
      nameOf
    );

    expect(seen).toEqual(['1', '2', '3']);
  });

  it('does nothing for an empty selection', async () => {
    const deleteOne = jest.fn();
    const outcome = await runBulkDelete([] as Row[], deleteOne, nameOf);

    expect(deleteOne).not.toHaveBeenCalled();
    expect(outcome).toEqual({ deleted: 0, failed: [], deletedRows: [] });
  });
});

describe('describeBulkDelete', () => {
  const describe_ = (outcome: { deleted: number; failed: FailedDelete[] }) =>
    describeBulkDelete(outcome, 'items', 'item');

  it('reports a clean run as a success', () => {
    expect(describe_({ deleted: 3, failed: [] })).toEqual({
      message: 'Deleted 3 items',
      severity: 'success'
    });
  });

  it('uses the singular for one row', () => {
    expect(describe_({ deleted: 1, failed: [] }).message).toBe('Deleted 1 item');
  });

  it('reports a partial failure as a warning, not a success', () => {
    const result = describe_({
      deleted: 2,
      failed: [{ name: 'Beta', reason: 'Referenced by a purchase' }]
    });

    expect(result.severity).toBe('warning');
    expect(result.message).toBe(
      'Deleted 2 items. 1 failed — Beta: Referenced by a purchase'
    );
  });

  it('reports a total failure as an error', () => {
    const result = describe_({
      deleted: 0,
      failed: [{ name: 'Beta', reason: 'Nope' }]
    });

    expect(result.severity).toBe('error');
    expect(result.message).toBe('Could not delete 1 item — Beta: Nope');
  });

  it('summarises once there are more failures than it will name', () => {
    const failed = ['a', 'b', 'c', 'd', 'e'].map((name) => ({ name, reason: 'busy' }));
    const result = describe_({ deleted: 0, failed });

    expect(result.message).toContain('a: busy; b: busy; c: busy');
    expect(result.message).toContain('and 2 more');
    expect(result.message).not.toContain('d: busy');
  });

  it('names an unnamed row rather than leaving a gap', () => {
    const result = describe_({ deleted: 0, failed: [{ name: '', reason: 'busy' }] });

    expect(result.message).toContain('(no name): busy');
  });

  it('says nothing was there to delete rather than claiming success', () => {
    expect(describe_({ deleted: 0, failed: [] }).message).toBe('Nothing to delete');
  });
});
