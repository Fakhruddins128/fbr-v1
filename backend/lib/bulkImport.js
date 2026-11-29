/**
 * All-or-nothing CSV import.
 *
 * The old import sent one request per row and counted successes, which left the
 * database half-populated whenever row 40 of 50 was bad and told the user only
 * "10 errors". This runs every check first and inserts nothing unless all of
 * them pass, then does the inserts inside a transaction so a failure part-way
 * through rolls the whole file back.
 *
 * Errors are per row and per field, so the user can fix the file rather than
 * guess what was wrong with it.
 */

const sql = require("mssql");

/** Row numbers reported to the user count the header, as a spreadsheet does. */
const toFileRow = (index) => index + 2;

/**
 * @typedef {Object} ImportError
 * @property {number} row    1-based row number in the file, header included
 * @property {string} field  which column, or '' for a whole-row problem
 * @property {string} message
 */

/**
 * Validates the shape of every row. Pure: no database, so it can be tested and
 * also run on the client to catch the obvious problems before uploading.
 *
 * @param {Array<Object>} rows
 * @param {Array<{field: string, label: string, required?: boolean, numeric?: boolean, min?: number, maxLength?: number}>} fields
 * @returns {ImportError[]}
 */
const validateRowShapes = (rows, fields) => {
  const errors = [];

  rows.forEach((row, index) => {
    const at = toFileRow(index);

    fields.forEach((spec) => {
      const raw = row[spec.field];
      const value = typeof raw === "string" ? raw.trim() : raw;
      const missing = value === undefined || value === null || value === "";

      if (spec.required && missing) {
        errors.push({ row: at, field: spec.label, message: `${spec.label} is required` });
        return;
      }

      if (missing) {
        return;
      }

      if (spec.numeric) {
        const parsed = Number(value);
        if (!Number.isFinite(parsed)) {
          errors.push({
            row: at,
            field: spec.label,
            message: `${spec.label} must be a number, got "${value}"`
          });
          return;
        }
        if (spec.min !== undefined && parsed < spec.min) {
          errors.push({
            row: at,
            field: spec.label,
            message: `${spec.label} must be ${spec.min} or more, got ${parsed}`
          });
        }
        return;
      }

      if (spec.maxLength && String(value).length > spec.maxLength) {
        errors.push({
          row: at,
          field: spec.label,
          message: `${spec.label} is longer than ${spec.maxLength} characters`
        });
      }
    });
  });

  return errors;
};

/**
 * Rows in the file that duplicate each other. Reported against the later row,
 * pointing back at the first, because that is the one to remove.
 */
const findDuplicatesWithinFile = (rows, keyOf, keyLabel) => {
  const errors = [];
  const firstSeen = new Map();

  rows.forEach((row, index) => {
    const key = keyOf(row);
    if (!key) {
      return;
    }

    if (firstSeen.has(key)) {
      errors.push({
        row: toFileRow(index),
        field: keyLabel,
        message: `Same ${keyLabel} as row ${firstSeen.get(key)} in this file`
      });
      return;
    }

    firstSeen.set(key, toFileRow(index));
  });

  return errors;
};

/** Sorts by row then field, so the report reads in file order. */
const orderErrors = (errors) =>
  [...errors].sort((a, b) => a.row - b.row || a.field.localeCompare(b.field));

/**
 * Runs an import.
 *
 * @param {Object} pool connected mssql pool
 * @param {Object} spec
 * @param {string} spec.kind              'item' | 'customer' | 'vendor'
 * @param {Array} spec.fields             field specs for validateRowShapes
 * @param {Function} spec.keyOf           row -> natural key string
 * @param {string} spec.keyLabel          what to call that key in a message
 * @param {Function} spec.findDuplicate   (pool, row) -> existing row or null
 * @param {Function} spec.describeExisting (existing) -> label for the message
 * @param {Function} spec.insertRow       (request, row) -> Promise
 * @param {Array<Object>} rows
 * @param {Object} [deps] seam for tests; defaults to mssql
 * @param {Function} [deps.createTransaction] pool -> transaction
 * @param {Function} [deps.createRequest] transaction -> request
 * @returns {Promise<{imported: number, errors: ImportError[]}>}
 */
const runImport = async (pool, spec, rows, deps = {}) => {
  const createTransaction = deps.createTransaction || ((p) => new sql.Transaction(p));
  const createRequest = deps.createRequest || ((t) => new sql.Request(t));

  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      imported: 0,
      errors: [{ row: 0, field: "", message: "The file contained no data rows" }]
    };
  }

  const errors = [
    ...validateRowShapes(rows, spec.fields),
    ...findDuplicatesWithinFile(rows, spec.keyOf, spec.keyLabel)
  ];

  // Existing records are only checked for rows that are otherwise sound, so a
  // row with a missing field is not also reported as a non-duplicate.
  const rowsWithShapeErrors = new Set(errors.map((e) => e.row));

  for (let index = 0; index < rows.length; index += 1) {
    const at = toFileRow(index);
    if (rowsWithShapeErrors.has(at)) {
      continue;
    }

    const existing = await spec.findDuplicate(pool, rows[index]);
    if (existing) {
      errors.push({
        row: at,
        field: spec.keyLabel,
        message: `Already on file as ${spec.describeExisting(existing)}`
      });
    }
  }

  if (errors.length > 0) {
    // Nothing was written, so there is nothing to undo.
    return { imported: 0, errors: orderErrors(errors) };
  }

  const transaction = createTransaction(pool);
  await transaction.begin();

  try {
    for (const row of rows) {
      // A fresh request per row: mssql rejects reusing one for a second query
      // with the same parameter names.
      await spec.insertRow(createRequest(transaction), row);
    }

    await transaction.commit();
    return { imported: rows.length, errors: [] };
  } catch (error) {
    await transaction.rollback();

    // The file is back to its pre-import state, which the message says plainly
    // so the user knows to retry the whole file rather than hunt for partials.
    return {
      imported: 0,
      errors: [
        {
          row: 0,
          field: "",
          message: `Import failed and was rolled back; nothing was saved. ${error.message}`
        }
      ]
    };
  }
};

module.exports = {
  toFileRow,
  validateRowShapes,
  findDuplicatesWithinFile,
  orderErrors,
  runImport
};
