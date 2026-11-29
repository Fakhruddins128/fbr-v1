# Master record integrity: duplicates, imports and deletion

Written for: whoever maintains items, customers and vendors, and anyone who has
to explain to a user why the system refused something.

Date: 2026-11-29.

---

## The request

> 1. Block Duplicate entries in Items, customer and vendors.
> 2. Proper Error messages while import data. if find error revert at previous stage.
> 3. when user delete items, customers, vendor system must check is not in used. show error if found

---

## 1. Duplicates

### What counts as the same record

| Record | Natural key | Scope |
|---|---|---|
| Item | HS code **+** description | All rows, active or not |
| Customer | NTN/CNIC | Active rows only |
| Vendor | NTN | Active rows only |

Both compared trimmed and case-folded, so `WIDGET` and ` widget ` are the same
record.

**The asymmetry is deliberate.** Deleting a customer or vendor deactivates it
(`IsActive = 0`) rather than erasing it, so the identifier has to be usable
again afterwards — otherwise a mistyped NTN would be burned forever. Items are
hard-deleted, and more importantly stock is derived by matching invoice and
purchase lines on HS code plus description *regardless of `IsActive`*, so a
second row sharing that pair corrupts the stock figure for both whether or not
one is deactivated.

### Where it is enforced

Three layers, because the first two are not sufficient on their own:

1. **The API**, on create and on update, for all six endpoints
   ([`backend/lib/entityRules.js`](../backend/lib/entityRules.js)). Returns
   **409** with a message naming the field that clashed *and the existing
   record*, so the user can go and look at it: `A vendor with the same NTN is
   already on file. It already exists as "Acme Supplies (1234567)".`
2. **Unique indexes**
   ([`add_unique_keys_to_master_records.sql`](../backend/database/add_unique_keys_to_master_records.sql)).
   A check followed by an insert is not atomic — two requests arriving together
   can both pass the check. The indexes close that window and also protect
   against an `INSERT` run outside the application. A violation that gets
   through is translated back into the same 409, not a bare 500.
3. **Within an import file**, before anything is sent: two rows carrying the
   same key are reported against the later one, pointing back at the first.

### Running the index migration

It **will not create an index if duplicates already exist**. Instead it lists
the offending rows and tells you to resolve them. Nothing is merged or deleted
automatically — which of two near-identical customers is the real one is not a
decision a migration should make.

`Items.Description` is `NTEXT`, which SQL Server cannot index, so the migration
adds a persisted computed column `DescriptionKey` holding the comparison form.
Its index key is capped at 450 characters; the application caps a description at
255, so that is headroom rather than a real limit.

---

## 2. Imports are now all or nothing

### What it did before

One HTTP request per row, in a loop, counting successes:

```js
if (response.success) { successCount++ } else { errorCount++ }
...
showSnackbar(`Import completed: ${successCount} items added, ${errorCount} errors`)
```

If row 40 of 50 was bad, 39 rows were already saved and the user was told
"11 errors" — with no indication of which rows, what was wrong, or that the
file had been half-applied.

Worse, **Customers and Vendors split the file on commas**:

```js
const values = lines[i].split(',').map(v => v.trim());
```

Any quoted field containing a comma shifted every later column by one. The
application's own default UoM is `"Numbers, pieces, units"` — two commas.
Items had already been moved to a real parser; the other two had not.

### What it does now

New endpoints `POST /api/items/bulk`, `/api/customers/bulk`,
`/api/vendors/bulk`. Every row is checked **before anything is written**:

1. Required fields present
2. Numbers parse, and are within range
3. Values fit their column
4. No two rows in the file share a key
5. No row matches an existing record

If anything fails, **the response is a 400 and nothing was inserted** — so there
is no "revert" to perform, because no transaction was ever opened. If the checks
pass, the inserts run inside a single SQL transaction, so a failure part-way
through rolls the whole file back and says so:

> Import failed and was rolled back; nothing was saved. String or binary data
> would be truncated

### The error report

Errors are per row and per column, and the row numbers **count the header**, so
they match what the user sees in Excel:

| Row | Column | Problem |
|---|---|---|
| 3 | UnitPrice | UnitPrice must be a number, got "abc" |
| 5 | Description | Description is required |
| 7 | BuyerNTNCNIC | Same BuyerNTNCNIC as row 4 in this file |
| 9 | VendorNTN | Already on file as Acme Supplies (1234567) |

Shown in a dialog ([`ImportResultDialog`](../src/components/common/ImportResultDialog.tsx)),
not a snackbar, because a list of row errors does not fit in a toast.

A row whose cell count does not match the header is **refused rather than
mapped**, with a message pointing at quoting — mapping it anyway would write
plausible-looking rubbish into the wrong columns.

### Export files import back

All three export headers already match the import column names, and unknown
columns are ignored, so an exported file can be edited and imported straight
back.

---

## 3. Deletion checks for use

| Record | Blocked by | Matched on |
|---|---|---|
| Item | Sales invoice lines, purchase order lines | `MasterItemID`, **or** HS code + product description |
| Customer | Sales invoices | Buyer NTN/CNIC |
| Vendor | Purchase orders | `VendorID` |

Returns **409** naming the count and the place, because "in use" on its own
gives the user nothing to act on:

> This item is used by 2 sales invoices and 5 purchase orders, so it cannot be
> deleted.

Invoice lines are matched two ways on purpose. `MasterItemID` is the direct
link, added in a later migration and null on older rows; HS code plus
description is how the rest of the app has always matched and catches those
older rows. Either counts as in use.

For items this guard is the only protection there is — invoice lines have no
foreign key to `Items` at all, so the database would happily delete an item
three invoices depend on.

---

## 4. Records that were already duplicated

Everything above stops *new* duplicates. It says nothing about rows that were
there first, and those are the ones that matter most — two items sharing an HS
code and description have been splitting the derived stock figure between them
for as long as both have existed.

Nothing is deleted or merged automatically. Three things were added instead.

### Editing an existing duplicate still works

The first version of the update check refused any save where another record
shared the key — which would have meant that a company with two identical items
could not correct the price on **either** of them. That is a worse problem than
the duplicate.

The check now compares the incoming key against the one the record already
holds, and only searches when the key is actually changing:

- Editing anything else on a duplicated record: **allowed**.
- Changing a key so it collides with another record: **refused**.

So an edit can never create a duplicate that was not already there, and the
rows that were there first stay editable.

### A banner that finds them

`GET /api/duplicates/:target` groups the records that share a key, oldest first
so the original is distinguishable from the copies. Each of the three pages
shows a warning when the count is non-zero, with a **Review** dialog listing the
groups.

It is mounted at `/api/duplicates/:target` rather than `/api/items/duplicates`
because `/api/vendors/:id` is already registered and would have captured
"duplicates" as a vendor id.

The banner only reports. Merging two records is a judgement about which one is
real and about what to do with anything already pointing at the other, so the
cleanup path is: review the list, tick the surplus rows, Delete selected. The
in-use check refuses anything still referenced and says what is referencing it —
which is also how you discover which of the two copies is the one in use.

### The index migration refuses rather than failing

`add_unique_keys_to_master_records.sql` will not create an index while
duplicates exist. It lists the offending rows instead and tells you to run it
again afterwards. Expect this on first run against live data.

---

## 5. One thing worth reconsidering

**Blocking deletion of a customer or vendor that has history may be wrong.**

For items it is clearly right: the delete is permanent and would silently change
past stock figures.

For customers and vendors the delete is a **deactivation**. Deactivating a
customer you no longer trade with is the normal thing to do, and it is precisely
the customers with the most invoices that you most want off the selection list.
As built — exactly as asked — a customer who has ever been invoiced can never be
removed from the list, and the list only grows.

The usual resolution is to let deactivation proceed (it destroys nothing) and
reserve the block for hard deletes. If you want that, it is a one-line change in
each of the two delete handlers: drop the `findCustomerUsage` /
`findVendorUsage` guard and keep the confirmation dialog, which already explains
that past invoices are kept.

Left as requested. Flagging it because it will be noticed as a limitation later
rather than sooner.

---

## 6. Changed files

| File | Change |
|---|---|
| `backend/lib/entityRules.js` | **New.** Duplicate and usage queries, message builders, unique-violation detection, and the update-aware check that keeps pre-existing duplicates editable. |
| `backend/lib/entityRules.test.js` | **New.** 12 tests over normalisation and the messages. |
| `backend/lib/bulkImport.js` | **New.** Row validation, in-file duplicate detection, the transaction. |
| `backend/lib/bulkImport.test.js` | **New.** 25 tests, including commit and rollback via an injected transaction. |
| `backend/database/add_unique_keys_to_master_records.sql` | **New.** Unique indexes, guarded on existing duplicates. |
| `backend/server.js` | Duplicate checks on 6 create/update endpoints, usage checks on 3 deletes, unique-violation translation on 6 catches, 3 bulk import endpoints. |
| `src/utils/csvImport.ts` | **New.** Parsing and mapping with per-row errors. |
| `src/utils/csvImport.test.ts` | **New.** 19 tests. |
| `src/utils/apiError.ts` | **New.** Reads the server's message off a failed response. |
| `src/api/bulkImportApi.ts` | **New.** One client for all three import endpoints. |
| `src/components/common/ImportResultDialog.tsx` | **New.** The per-row error report. |
| `src/components/common/DuplicatesBanner.tsx` | **New.** Finds and lists duplicates that were already on file. |
| `src/api/itemsApi.ts`, `src/api/customerApi.ts` | Eight `HTTP error! status: 409` throws replaced — they were discarding the explanation. |
| `src/pages/Items.tsx`, `Customers.tsx`, `Vendors.tsx` | Import handlers rewritten; error dialog wired in. |

### A related defect fixed

Every API client threw `HTTP error! status: ${response.status}` on a non-OK
response, **discarding the body**. The duplicate and in-use messages above are
returned as 409s, so without this fix none of them would have reached the user —
they would have seen `HTTP error! status: 409`.

---

## 7. Not verified

**No database was available, so nothing here has been run against SQL Server.**

Checked: 50 backend tests, 116 frontend tests, `node --check`, typecheck, build.
The rollback path is tested through an injected transaction, so the
begin/commit and begin/rollback sequences are observed rather than assumed.

Not checked, and worth doing before trusting it:

- that the queries execute — particularly `findItemUsage`, which declares
  variables and casts `Items.Description` from `NTEXT`, and the `ItemCost`-style
  `NVARCHAR(50)` join between `PurchaseItems.ItemID` and `Items.ItemID`;
- that `add_unique_keys_to_master_records.sql` runs, and what it reports if the
  live data already contains duplicates (it very well may);
- that a real transaction rolls back — the test proves the code calls
  `rollback()`, not that SQL Server undid the inserts;
- that importing an exported file still works for all three, now that Customers
  and Vendors use a real CSV parser instead of `split(',')`;
- what the duplicates banner actually reports against live data — the `NTEXT`
  cast and the string concatenation in its grouping query are the parts most
  likely to behave differently than expected, and a `NULL` in any concatenated
  column would blank the whole label.
