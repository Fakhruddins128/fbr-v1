/**
 * Tests for the parts of entityRules that do not need a database: key
 * normalisation and the two message builders.
 *
 * Run with:  node backend/lib/entityRules.test.js
 *
 * A plain node script for the same reason as invoiceLineSql.test.js -- this
 * project's jest comes from react-scripts, whose `roots` is pinned to src/.
 */

const assert = require("assert");
const {
  normaliseKey,
  describeDuplicate,
  describeUsage,
  incomingKey,
  findDuplicateOnUpdate
} = require("./entityRules");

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

console.log("normaliseKey");

test("folds case so Widget and WIDGET are the same record", () => {
  assert.strictEqual(normaliseKey("WIDGET"), normaliseKey("widget"));
});

test("trims, so a stray space does not create a second record", () => {
  assert.strictEqual(normaliseKey("  1234.5678  "), "1234.5678");
});

test("treats a missing or non-string key as empty rather than throwing", () => {
  assert.strictEqual(normaliseKey(undefined), "");
  assert.strictEqual(normaliseKey(null), "");
  assert.strictEqual(normaliseKey(42), "");
});

console.log("describeDuplicate");

test("names the fields that clashed for each kind", () => {
  assert.ok(describeDuplicate("item").includes("HS code and description"));
  assert.ok(describeDuplicate("customer").includes("NTN/CNIC"));
  assert.ok(describeDuplicate("vendor").includes("NTN"));
});

test("names the existing record so the user can go and look at it", () => {
  const message = describeDuplicate("vendor", "Acme Supplies");
  assert.ok(message.includes('"Acme Supplies"'), message);
});

test("reads correctly with no existing label to show", () => {
  const message = describeDuplicate("item");
  assert.ok(!message.includes("undefined"), message);
  assert.ok(message.endsWith("already on file."), message);
});

test("falls back rather than printing nothing for an unknown kind", () => {
  assert.ok(describeDuplicate("widget").includes("key fields"));
});

console.log("describeUsage");

test("is empty when nothing references the record", () => {
  assert.strictEqual(describeUsage("item", []), "");
  assert.strictEqual(describeUsage("item", undefined), "");
});

test("gives the count and the place, not just 'in use'", () => {
  const message = describeUsage("item", [
    { label: "sales invoice", labelPlural: "sales invoices", count: 3 }
  ]);
  assert.strictEqual(message, "This item is used by 3 sales invoices, so it cannot be deleted.");
});

test("uses the singular for a single reference", () => {
  const message = describeUsage("vendor", [
    { label: "purchase order", labelPlural: "purchase orders", count: 1 }
  ]);
  assert.ok(message.includes("1 purchase order,"), message);
  assert.ok(!message.includes("purchase orders"), message);
});

test("joins two places readably", () => {
  const message = describeUsage("item", [
    { label: "sales invoice", labelPlural: "sales invoices", count: 2 },
    { label: "purchase order", labelPlural: "purchase orders", count: 5 }
  ]);
  assert.strictEqual(
    message,
    "This item is used by 2 sales invoices and 5 purchase orders, so it cannot be deleted."
  );
});

test("joins three or more with commas and a final and", () => {
  const message = describeUsage("item", [
    { label: "a", labelPlural: "as", count: 1 },
    { label: "b", labelPlural: "bs", count: 2 },
    { label: "c", labelPlural: "cs", count: 3 }
  ]);
  assert.ok(message.includes("1 a, 2 bs and 3 cs"), message);
});

// ---------------------------------------------------------------------------
// findDuplicateOnUpdate. The database is faked: the only thing under test is
// whether the duplicate search is reached, which is what decides if a record
// that was already a duplicate before these rules existed can still be edited.
// ---------------------------------------------------------------------------

/**
 * Stands in for a pool whose record currently holds `storedKey`.
 *
 * The first query is the key fetch; anything after it is the duplicate search,
 * so `queries` reaching 2 is what proves the search was reached. Asserting on
 * the call count rather than on a returned row keeps the test about the branch
 * instead of about what the fake happens to hand back.
 */
const dbHolding = (storedKey) => {
  const state = { queries: 0 };

  state.pool = {
    request: () => ({
      input() {
        return this;
      },
      query: async () => {
        state.queries += 1;
        if (state.queries === 1) {
          return {
            recordset: storedKey === null ? [] : [{ a: storedKey.a, b: storedKey.b ?? "" }]
          };
        }
        // The duplicate search finds nothing; whether it ran is the point.
        return { recordset: [] };
      }
    })
  };

  return state;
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
  console.log("incomingKey");

  test("combines both parts of an item key", () => {
    assert.strictEqual(
      incomingKey("item", { hsCode: " 1234 ", description: "Widget" }),
      "1234|widget"
    );
  });

  test("uses the single identifier for a customer and a vendor", () => {
    assert.strictEqual(incomingKey("customer", { buyerNTNCNIC: " A1 " }), "a1|");
    assert.strictEqual(incomingKey("vendor", { vendorNTN: "B2" }), "b2|");
  });

  console.log("findDuplicateOnUpdate");

  await asyncTest("lets a record keep its own key, even when another shares it", async () => {
    // Two items were already identical before these rules existed. Editing the
    // price on either must still work, so the search is never reached.
    const db = dbHolding({ a: "1234", b: "Widget" });
    const clash = await findDuplicateOnUpdate(db.pool, "item", "company", "id", {
      hsCode: "1234",
      description: "Widget"
    });

    assert.strictEqual(clash, null);
    assert.strictEqual(db.queries, 1, "the duplicate search should not have run");
  });

  await asyncTest("ignores case and padding when deciding the key is unchanged", async () => {
    const db = dbHolding({ a: "1234", b: "Widget" });
    const clash = await findDuplicateOnUpdate(db.pool, "item", "company", "id", {
      hsCode: "  1234 ",
      description: "  WIDGET "
    });

    assert.strictEqual(clash, null);
    assert.strictEqual(db.queries, 1);
  });

  await asyncTest("searches once the key is actually being changed", async () => {
    const db = dbHolding({ a: "1234", b: "Widget" });
    await findDuplicateOnUpdate(db.pool, "item", "company", "id", {
      hsCode: "9999",
      description: "Other"
    });

    assert.strictEqual(db.queries, 2, "the duplicate search should have run");
  });

  await asyncTest("searches when the record cannot be found", async () => {
    const db = dbHolding(null);
    await findDuplicateOnUpdate(db.pool, "vendor", "company", "id", { vendorNTN: "B2" });

    assert.strictEqual(db.queries, 2);
  });

  await asyncTest("treats a customer whose NTN is unchanged as no clash", async () => {
    const db = dbHolding({ a: "A1" });
    const clash = await findDuplicateOnUpdate(db.pool, "customer", "company", "id", {
      buyerNTNCNIC: "a1"
    });

    assert.strictEqual(clash, null);
    assert.strictEqual(db.queries, 1);
  });

  console.log(`\n${run - failed}/${run} passed`);
  process.exit(failed === 0 ? 0 : 1);
};

main();
