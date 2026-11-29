/**
 * Tests for the pure parts of bulkImport: row validation, in-file duplicate
 * detection and error ordering. The transaction itself needs a database.
 *
 * Run with:  node backend/lib/bulkImport.test.js
 */

const assert = require("assert");
const {
  toFileRow,
  validateRowShapes,
  findDuplicatesWithinFile,
  orderErrors,
  runImport
} = require("./bulkImport");

let run = 0;
let failed = 0;

const test = (name, fn) => {
  run += 1;
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL ${name}`);
    console.log(`       ${error.message}`);
  }
};

const ITEM_FIELDS = [
  { field: "hsCode", label: "HSCode", required: true, maxLength: 50 },
  { field: "description", label: "Description", required: true, maxLength: 255 },
  { field: "unitPrice", label: "UnitPrice", required: true, numeric: true, min: 0 },
  { field: "initialStock", label: "InitialStock", numeric: true, min: 0 }
];

const item = (overrides = {}) => ({
  hsCode: "1234.5678",
  description: "Widget",
  unitPrice: "100",
  initialStock: "5",
  ...overrides
});

console.log("toFileRow");

test("counts the header, so row numbers match a spreadsheet", () => {
  assert.strictEqual(toFileRow(0), 2);
  assert.strictEqual(toFileRow(9), 11);
});

console.log("validateRowShapes");

test("passes a sound file", () => {
  assert.deepStrictEqual(validateRowShapes([item(), item({ hsCode: "9" })], ITEM_FIELDS), []);
});

test("names the row and the column for a missing required field", () => {
  const errors = validateRowShapes([item(), item({ description: "" })], ITEM_FIELDS);

  assert.strictEqual(errors.length, 1);
  assert.deepStrictEqual(errors[0], {
    row: 3,
    field: "Description",
    message: "Description is required"
  });
});

test("treats whitespace as missing", () => {
  const errors = validateRowShapes([item({ hsCode: "   " })], ITEM_FIELDS);
  assert.strictEqual(errors[0].field, "HSCode");
});

test("quotes the offending value for a non-numeric number", () => {
  const errors = validateRowShapes([item({ unitPrice: "abc" })], ITEM_FIELDS);

  assert.strictEqual(errors.length, 1);
  assert.strictEqual(errors[0].message, 'UnitPrice must be a number, got "abc"');
});

test("rejects a negative where a minimum is set", () => {
  const errors = validateRowShapes([item({ unitPrice: "-5" })], ITEM_FIELDS);
  assert.strictEqual(errors[0].message, "UnitPrice must be 0 or more, got -5");
});

test("allows an optional numeric field to be blank", () => {
  assert.deepStrictEqual(validateRowShapes([item({ initialStock: "" })], ITEM_FIELDS), []);
});

test("reports only the required error for a blank required field, not a type error too", () => {
  const errors = validateRowShapes([item({ unitPrice: "" })], ITEM_FIELDS);
  assert.strictEqual(errors.length, 1);
  assert.strictEqual(errors[0].message, "UnitPrice is required");
});

test("flags a value longer than the column allows", () => {
  const errors = validateRowShapes([item({ description: "x".repeat(256) })], ITEM_FIELDS);
  assert.strictEqual(errors[0].message, "Description is longer than 255 characters");
});

test("reports every problem in a row, not just the first", () => {
  const errors = validateRowShapes([item({ hsCode: "", unitPrice: "nope" })], ITEM_FIELDS);
  assert.strictEqual(errors.length, 2);
});

test("reports problems across several rows", () => {
  const errors = validateRowShapes(
    [item(), item({ hsCode: "" }), item(), item({ unitPrice: "x" })],
    ITEM_FIELDS
  );

  assert.deepStrictEqual(
    errors.map((e) => e.row),
    [3, 5]
  );
});

test("accepts 0 as a number rather than reading it as missing", () => {
  assert.deepStrictEqual(validateRowShapes([item({ unitPrice: 0 })], ITEM_FIELDS), []);
});

console.log("findDuplicatesWithinFile");

const keyOf = (row) => `${row.hsCode}|${row.description}`.toLowerCase();

test("passes a file with no repeats", () => {
  const rows = [item(), item({ hsCode: "2" }), item({ description: "Other" })];
  assert.deepStrictEqual(findDuplicatesWithinFile(rows, keyOf, "HSCode"), []);
});

test("points the later row back at the first", () => {
  const rows = [item(), item({ unitPrice: "200" })];
  const errors = findDuplicatesWithinFile(rows, keyOf, "HSCode");

  assert.strictEqual(errors.length, 1);
  assert.deepStrictEqual(errors[0], {
    row: 3,
    field: "HSCode",
    message: "Same HSCode as row 2 in this file"
  });
});

test("reports each repeat, not only the second", () => {
  const rows = [item(), item(), item()];
  const errors = findDuplicatesWithinFile(rows, keyOf, "HSCode");

  assert.deepStrictEqual(
    errors.map((e) => e.row),
    [3, 4]
  );
  // Both point at the original, which is the row to keep.
  errors.forEach((e) => assert.ok(e.message.includes("row 2"), e.message));
});

test("ignores rows with no key, which are reported as missing fields instead", () => {
  const rows = [{ hsCode: "", description: "" }, { hsCode: "", description: "" }];
  const blankKey = (row) => (row.hsCode ? keyOf(row) : "");

  assert.deepStrictEqual(findDuplicatesWithinFile(rows, blankKey, "HSCode"), []);
});

console.log("orderErrors");

test("sorts by row, then by field, so the report reads in file order", () => {
  const ordered = orderErrors([
    { row: 5, field: "B", message: "" },
    { row: 2, field: "Z", message: "" },
    { row: 5, field: "A", message: "" }
  ]);

  assert.deepStrictEqual(
    ordered.map((e) => `${e.row}${e.field}`),
    ["2Z", "5A", "5B"]
  );
});

test("does not mutate what it was given", () => {
  const input = [
    { row: 5, field: "B", message: "" },
    { row: 2, field: "A", message: "" }
  ];
  orderErrors(input);

  assert.strictEqual(input[0].row, 5);
});

// ---------------------------------------------------------------------------
// runImport orchestration. The transaction is injected, so the commit and the
// rollback can both be observed -- "revert if an error is found" is the whole
// point of this endpoint and it would otherwise only be testable against a
// live database.
// ---------------------------------------------------------------------------

const fakeDb = () => {
  const log = [];
  const transaction = {
    begin: async () => log.push("begin"),
    commit: async () => log.push("commit"),
    rollback: async () => log.push("rollback")
  };

  return {
    log,
    deps: {
      createTransaction: () => transaction,
      createRequest: () => ({})
    }
  };
};

const SPEC = {
  kind: "item",
  fields: ITEM_FIELDS,
  keyLabel: "HSCode and Description",
  keyOf: (row) =>
    `${String(row.hsCode).trim().toLowerCase()}|${String(row.description).trim().toLowerCase()}`,
  findDuplicate: async () => null,
  describeExisting: (existing) => existing.label,
  insertRow: async () => undefined
};

const asyncTest = async (name, fn) => {
  run += 1;
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL ${name}`);
    console.log(`       ${error.message}`);
  }
};

const main = async () => {
  console.log("runImport");

  await asyncTest("imports a sound file and commits once", async () => {
    const db = fakeDb();
    const inserted = [];
    const result = await runImport(
      {},
      { ...SPEC, insertRow: async (_r, row) => inserted.push(row.hsCode) },
      [item({ hsCode: "1" }), item({ hsCode: "2" })],
      db.deps
    );

    assert.deepStrictEqual(result, { imported: 2, errors: [] });
    assert.deepStrictEqual(db.log, ["begin", "commit"]);
    assert.deepStrictEqual(inserted, ["1", "2"]);
  });

  await asyncTest("inserts nothing at all when any row is invalid", async () => {
    const db = fakeDb();
    let inserts = 0;
    const result = await runImport(
      {},
      {
        ...SPEC,
        insertRow: async () => {
          inserts += 1;
        }
      },
      [item({ hsCode: "1" }), item({ hsCode: "2", unitPrice: "oops" })],
      db.deps
    );

    assert.strictEqual(result.imported, 0);
    assert.strictEqual(inserts, 0);
    // No transaction was ever opened: there is nothing to roll back.
    assert.deepStrictEqual(db.log, []);
    assert.strictEqual(result.errors[0].row, 3);
  });

  await asyncTest("rolls back and reports it when an insert fails part-way", async () => {
    const db = fakeDb();
    const inserted = [];
    const result = await runImport(
      {},
      {
        ...SPEC,
        insertRow: async (_r, row) => {
          if (row.hsCode === "3") {
            throw new Error("String or binary data would be truncated");
          }
          inserted.push(row.hsCode);
        }
      },
      [item({ hsCode: "1" }), item({ hsCode: "2" }), item({ hsCode: "3" })],
      db.deps
    );

    assert.strictEqual(result.imported, 0);
    assert.deepStrictEqual(db.log, ["begin", "rollback"]);
    assert.strictEqual(result.errors.length, 1);
    assert.ok(result.errors[0].message.includes("rolled back"), result.errors[0].message);
    assert.ok(result.errors[0].message.includes("nothing was saved"), result.errors[0].message);
    // Says what the database said, so the cause is not hidden.
    assert.ok(result.errors[0].message.includes("truncated"), result.errors[0].message);
  });

  await asyncTest("reports a row that already exists, and imports none", async () => {
    const db = fakeDb();
    const result = await runImport(
      {},
      {
        ...SPEC,
        findDuplicate: async (_db, row) =>
          row.hsCode === "2" ? { label: "1234.5678 - Widget" } : null
      },
      [item({ hsCode: "1" }), item({ hsCode: "2" })],
      db.deps
    );

    assert.strictEqual(result.imported, 0);
    assert.deepStrictEqual(db.log, []);
    assert.strictEqual(result.errors[0].row, 3);
    assert.strictEqual(result.errors[0].message, "Already on file as 1234.5678 - Widget");
  });

  await asyncTest("does not check the database for a row already known to be bad", async () => {
    const checked = [];
    await runImport(
      {},
      {
        ...SPEC,
        findDuplicate: async (_db, row) => {
          checked.push(row.hsCode);
          return null;
        }
      },
      [item({ hsCode: "1" }), item({ hsCode: "2", description: "" })],
      fakeDb().deps
    );

    assert.deepStrictEqual(checked, ["1"]);
  });

  await asyncTest("rejects an empty payload with a message, not a silent success", async () => {
    const result = await runImport({}, SPEC, [], fakeDb().deps);

    assert.strictEqual(result.imported, 0);
    assert.strictEqual(result.errors[0].message, "The file contained no data rows");
  });

  await asyncTest("rejects a missing payload rather than throwing", async () => {
    const result = await runImport({}, SPEC, undefined, fakeDb().deps);
    assert.strictEqual(result.errors.length, 1);
  });

  console.log(`\n${run - failed}/${run} passed`);
  process.exit(failed === 0 ? 0 : 1);
};

main();
