---
id: 0010
title: Master Record Integrity
stage: general
date: 2026-11-29
surface: agent
model: claude-opus-5
feature: none
branch: master
user: Fakhruddins128
command: none
labels: ["items", "customers", "vendors", "duplicates", "csv-import", "transactions", "referential-integrity"]
links:
  spec: docs/MASTER_RECORD_INTEGRITY.md
  ticket: null
  adr: null
  pr: null
files:
 - backend/lib/entityRules.js
 - backend/lib/entityRules.test.js
 - backend/lib/bulkImport.js
 - backend/lib/bulkImport.test.js
 - backend/database/add_unique_keys_to_master_records.sql
 - backend/server.js
 - src/utils/csvImport.ts
 - src/utils/csvImport.test.ts
 - src/utils/apiError.ts
 - src/api/bulkImportApi.ts
 - src/api/itemsApi.ts
 - src/api/customerApi.ts
 - src/components/common/DuplicatesBanner.tsx
 - src/components/common/ImportResultDialog.tsx
 - src/pages/Items.tsx
 - src/pages/Customers.tsx
 - src/pages/Vendors.tsx
 - docs/MASTER_RECORD_INTEGRITY.md
tests:
 - backend/lib/entityRules.test.js — 19 passed
 - backend/lib/bulkImport.test.js — 25 passed
 - src/utils/csvImport.test.ts — 19 passed
 - full frontend suite — 116 passed; src/App.test.tsx suite fails (pre-existing CRA boilerplate)
 - npx tsc --noEmit — clean
 - npm run build — Compiled successfully
 - node --check backend/server.js — OK
---

## Prompt

1) Block Duplicate entries in Items, customer and vendors.
2) Proper Error messages while import data. if fine error revert at privoice stage.
3) when user delete items, customers, vendor system must check is not in used. show error if found

## Response snapshot

**Duplicates.** Natural keys defined per record: items on HS code plus description, customers on NTN/CNIC, vendors on NTN, all trimmed and case-folded. Enforced in three layers, because the first is not sufficient: the API on all six create/update endpoints; unique indexes, because check-then-insert is not atomic and two concurrent requests can both pass; and within an import file before anything is sent. A 409 names the field that clashed *and the existing record*, so the user can go and look at it.

The item key ignores `IsActive` while customers and vendors consider active rows only — a deliberate asymmetry. Deleting a customer or vendor deactivates it, so the identifier must be reusable or a mistyped NTN is burned forever; whereas stock is derived by matching invoice and purchase lines on HS code plus description regardless of `IsActive`, so a second row sharing that pair corrupts stock either way.

The index migration **will not create an index if duplicates already exist** — it lists the offending rows instead. Nothing is merged automatically: which of two near-identical customers is the real one is not a migration's decision. `Items.Description` is `NTEXT`, which SQL Server cannot index, so a persisted computed column holds the comparison form.

**Imports are now all or nothing.** The old loop sent one request per row and counted successes, so row 40 of 50 failing left 39 rows saved and reported "11 errors". New bulk endpoints validate every row first — required fields, number parsing, ranges, lengths, in-file duplicates, existing records — and return 400 with nothing inserted, so there is no revert to perform because no transaction was opened. If the checks pass, the inserts run in one transaction and a mid-flight failure rolls the file back and says so. Errors are per row and per column, with row numbers that count the header so they match Excel, shown in a dialog rather than a snackbar.

Found while doing this: **Customers and Vendors imports split the file on commas**, so any quoted field containing one shifted every later column — and the app's own default UoM is `"Numbers, pieces, units"`. Both now use the real parser, and a row whose cell count does not match the header is refused rather than mapped.

**Deletion checks for use.** Items against invoice lines and purchase lines, customers against invoices by NTN, vendors against purchases by `VendorID`. Invoice lines are matched both by `MasterItemID` and by HS code plus description, because the former is null on rows predating that migration. The 409 gives counts and places: "used by 2 sales invoices and 5 purchase orders". For items this guard is the only protection that exists — invoice lines have no foreign key to `Items`.

**A defect that would have hidden all of the above.** Every API client threw `HTTP error! status: ${response.status}` on a non-OK response, discarding the body. Since all the new messages are 409s, the user would have seen `HTTP error! status: 409` and nothing else. Eight throws replaced with a helper that reads the server's message.

**Pushed back on one thing.** Blocking deletion of a *customer or vendor* with history is probably wrong: that delete is a deactivation, destroying nothing, and it is precisely the most-invoiced customers you most want off the selection list. As asked, a customer who has ever been invoiced can never be removed, and the list only grows. Implemented as requested, documented in §4 of the doc with the one-line reversal.

## Follow-up: "what about old entries?"

The rules above stop new duplicates and say nothing about rows that were there
first — which are the ones that matter, since two items sharing an HS code and
description have been splitting the derived stock figure for as long as both
existed. The question surfaced a regression in the work above and led to two
additions.

**A regression I had introduced.** The update check refused any save where
another record shared the key, including the record's own unchanged key. A
company with two identical items could no longer correct the price on *either*
of them — worse than the duplicate. `findDuplicateOnUpdate` now compares the
incoming key against the stored one and only searches when the key is actually
changing, so an edit can never create a duplicate that was not already there
while leaving pre-existing ones editable. Five tests cover the branch, asserting
on whether the search query ran rather than on what the fake returned.

**Finding them.** `GET /api/duplicates/:target` groups records sharing a key,
oldest first so the original is distinguishable from the copies, and each page
shows a warning banner with a Review dialog when the count is non-zero. Mounted
at `/api/duplicates/:target` rather than `/api/items/duplicates` because
`/api/vendors/:id` was already registered and would have captured "duplicates"
as a vendor id.

It reports only. Merging is a judgement about which record is real and what to
do with anything pointing at the other, so the cleanup path is review, tick the
surplus rows, Delete selected — and the in-use check refuses anything still
referenced, which is also how the user discovers which copy is the live one.

## Outcome

- ✅ Impact: duplicates blocked at three layers across all three records; imports atomic with per-row error reports; deletion blocked with named references.
- 🧪 Tests: 63 added — 12 over key normalisation and messages, 25 over import validation including commit and rollback through an injected transaction, 19 over CSV parsing and mapping. 116 frontend tests pass; typecheck, build and `node --check` clean.
- 📁 Files: 8 new (3 backend modules with 2 test files, 1 migration, 3 frontend modules, 1 component), plus `server.js`, 2 API clients and the 3 pages.
- 🔁 Next prompts: open each page and see what the duplicates banner reports, then run `add_unique_keys_to_master_records.sql` and compare — live data very likely contains duplicates already. Then re-import an exported file for each of the three. Decide on §4.
- 🧠 Reflection: the three requests were one problem — nothing had a notion of record identity, so duplicates were possible, imports could not detect them, and deletion could not tell whether anything depended on a row. Defining the natural key once and putting it in a module all four call sites share is what made the rest fall out. The API clients discarding error bodies was the sharpest lesson: every message written here would have been invisible, and no test would have caught it because the tests exercise the functions, not the fetch wrappers.

## Evaluation notes (flywheel)

- Failure modes observed: a Bash heredoc failed to parse a JavaScript payload containing backticks and template literals, so the bulk routes were written with the Write tool and spliced in with node instead. A Python heredoc then failed to match a replacement target containing a backtick-and-backslash template literal — switched to the Edit tool for that one, which worked first time. Both are the same lesson as previous sessions: shell heredocs and code containing backticks or escapes do not mix.
- Graders run and results (PASS/FAIL): `node --check backend/server.js` — PASS. entityRules 12/12 — PASS. bulkImport 25/25 — PASS. invoiceLineSql 13/13 — PASS. csvImport 19/19 — PASS. tsc — PASS. Production build — PASS (one unused-import warning found and removed). Frontend suite 116 passed, 1 pre-existing suite failure (`App.test.tsx`).
- Prompt variant (if applicable): none
- Later failure: the first `findDuplicateOnUpdate` test faked the database with a single canned response for every query, so "searches when the record cannot be found" passed or failed for the wrong reason. Rewritten to count queries, which tests the branch rather than the fake.
- Next experiment (smallest change to try): when adding a new error path, check the client that will carry it before writing the message. A carefully worded 409 is worth nothing if the fetch wrapper throws away the body — which was true of every client in this project.
