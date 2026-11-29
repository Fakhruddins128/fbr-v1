/**
 * Running several deletions and saying honestly what happened.
 *
 * None of the delete endpoints takes more than one id, so a bulk delete is N
 * requests. Some of them can fail while others succeed -- an item referenced by
 * a purchase cannot be removed, for instance -- so the result has to distinguish
 * "deleted 5" from "deleted 3, and here are the 2 that would not go".
 */

export interface DeleteResponse {
  success: boolean;
  message?: string;
  error?: string;
}

export interface FailedDelete {
  name: string;
  reason: string;
}

export interface BulkDeleteOutcome<T = unknown> {
  deleted: number;
  failed: FailedDelete[];
  /**
   * The rows that actually went. Returned as rows, not names, so a caller
   * pruning local state does not have to match them back by name -- two records
   * can share one.
   */
  deletedRows: T[];
}

/** How many failure reasons to name before summarising. */
const REASONS_SHOWN = 3;

const reasonFrom = (response: DeleteResponse | undefined, thrown?: unknown): string => {
  if (thrown instanceof Error && thrown.message) return thrown.message;
  if (thrown) return String(thrown);
  return response?.message || response?.error || 'Unknown error';
};

/**
 * Deletes each row in turn, carrying on past a failure.
 *
 * Sequential on purpose: N parallel requests would race the list refresh, and a
 * single rejected promise would hide the outcome of the rest.
 */
export const runBulkDelete = async <T>(
  rows: T[],
  deleteOne: (row: T) => Promise<DeleteResponse>,
  nameOf: (row: T) => string
): Promise<BulkDeleteOutcome<T>> => {
  const outcome: BulkDeleteOutcome<T> = { deleted: 0, failed: [], deletedRows: [] };

  for (const row of rows) {
    try {
      const response = await deleteOne(row);
      if (response && response.success) {
        outcome.deleted += 1;
        outcome.deletedRows.push(row);
      } else {
        outcome.failed.push({ name: nameOf(row), reason: reasonFrom(response) });
      }
    } catch (error) {
      outcome.failed.push({ name: nameOf(row), reason: reasonFrom(undefined, error) });
    }
  }

  return outcome;
};

/**
 * One sentence covering every case, including the partial one. Returns the
 * severity too, so a partial failure is not reported as a success.
 */
export const describeBulkDelete = (
  outcome: Pick<BulkDeleteOutcome, 'deleted' | 'failed'>,
  noun: string,
  nounSingular: string
): { message: string; severity: 'success' | 'warning' | 'error' } => {
  const { deleted, failed } = outcome;
  const count = (n: number) => `${n} ${n === 1 ? nounSingular : noun}`;

  if (failed.length === 0) {
    return {
      message: deleted === 0 ? 'Nothing to delete' : `Deleted ${count(deleted)}`,
      severity: 'success'
    };
  }

  const shown = failed.slice(0, REASONS_SHOWN);
  const detail = shown.map((f) => `${f.name || '(no name)'}: ${f.reason}`).join('; ');
  const more = failed.length - shown.length;
  const tail = more > 0 ? `; and ${more} more` : '';

  if (deleted === 0) {
    return {
      message: `Could not delete ${count(failed.length)} — ${detail}${tail}`,
      severity: 'error'
    };
  }

  return {
    message: `Deleted ${count(deleted)}. ${failed.length} failed — ${detail}${tail}`,
    severity: 'warning'
  };
};
