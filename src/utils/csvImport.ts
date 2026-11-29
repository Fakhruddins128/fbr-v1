import { parseCSV } from './formatUtils';

/**
 * Turning a CSV file into rows an import endpoint will accept, and saying
 * precisely what is wrong when it will not.
 *
 * The three pages previously each had their own loop: two of them split on
 * commas, which silently mangles any quoted field containing one — and the
 * default UoM, "Numbers, pieces, units", contains two. All three reported
 * failures as a bare count.
 */

export interface ImportError {
  /** 1-based row number in the file, header included, as a spreadsheet shows it. */
  row: number;
  /** The column, or '' for a problem with the whole row or file. */
  field: string;
  message: string;
}

export interface ColumnSpec<T> {
  /** Header name as it appears in the file, matched case-insensitively. */
  header: string;
  /** Key on the object sent to the server. */
  field: keyof T & string;
  required?: boolean;
}

export interface ParseResult<T> {
  rows: T[];
  errors: ImportError[];
}

/** Row numbers count the header, so they match what the user sees in Excel. */
export const toFileRow = (index: number): number => index + 2;

/**
 * Parses and maps a CSV file.
 *
 * Returns rows only when the file is structurally sound. Server-side checks
 * (duplicates, ranges, lengths) run afterwards in one transaction, so the
 * import is still all-or-nothing — this pass exists to catch the problems that
 * do not need a round trip, and to name them by row.
 */
export const parseImportFile = <T extends Record<string, unknown>>(
  text: string,
  columns: ColumnSpec<T>[]
): ParseResult<T> => {
  const errors: ImportError[] = [];

  const table = parseCSV(text).filter((cells) =>
    cells.some((cell) => cell.trim() !== '')
  );

  if (table.length === 0) {
    return { rows: [], errors: [{ row: 0, field: '', message: 'The file is empty' }] };
  }

  if (table.length < 2) {
    return {
      rows: [],
      errors: [
        {
          row: 0,
          field: '',
          message: 'The file has a header row but no data rows'
        }
      ]
    };
  }

  const headers = table[0].map((header) => header.trim().toLowerCase());

  const missing = columns
    .filter((column) => !headers.includes(column.header.toLowerCase()))
    .filter((column) => column.required)
    .map((column) => column.header);

  if (missing.length > 0) {
    return {
      rows: [],
      errors: [
        {
          row: 1,
          field: '',
          message: `Missing required column${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}. Found: ${table[0]
            .map((h) => h.trim())
            .filter(Boolean)
            .join(', ')}`
        }
      ]
    };
  }

  const rows: T[] = [];

  table.slice(1).forEach((cells, index) => {
    const at = toFileRow(index);

    // A row with the wrong number of cells means a quoting problem, and every
    // value after the break is in the wrong column. Mapping it anyway would
    // write plausible-looking rubbish.
    if (cells.length !== table[0].length) {
      errors.push({
        row: at,
        field: '',
        message: `Has ${cells.length} value${cells.length === 1 ? '' : 's'} but the header has ${table[0].length}. Check for an unquoted comma or a stray quote.`
      });
      return;
    }

    const row = {} as Record<string, unknown>;

    columns.forEach((column) => {
      const at_ = headers.indexOf(column.header.toLowerCase());
      const value = at_ === -1 ? '' : (cells[at_] ?? '').trim();
      row[column.field] = value;

      if (column.required && value === '') {
        errors.push({
          row: at,
          field: column.header,
          message: `${column.header} is required`
        });
      }
    });

    rows.push(row as T);
  });

  return { rows, errors };
};

/**
 * One sentence for the snackbar. The detail belongs in a dialog, because a list
 * of row errors does not fit in a toast.
 */
export const summariseImport = (
  imported: number,
  errors: ImportError[],
  noun: string,
  nounSingular: string
): { message: string; severity: 'success' | 'error' } => {
  if (errors.length === 0) {
    return {
      message: `Imported ${imported} ${imported === 1 ? nounSingular : noun}`,
      severity: 'success'
    };
  }

  const rowCount = new Set(errors.map((error) => error.row)).size;

  return {
    message: `Nothing was imported. ${errors.length} problem${
      errors.length === 1 ? '' : 's'
    } found across ${rowCount} row${rowCount === 1 ? '' : 's'}.`,
    severity: 'error'
  };
};
