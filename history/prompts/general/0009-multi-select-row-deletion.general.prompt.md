---
id: 0009
title: Multi Select Row Deletion
stage: general
date: 2026-11-29
surface: agent
model: claude-opus-5
feature: none
branch: master
user: Fakhruddins128
command: none
labels: ["items", "customers", "vendors", "bulk-delete", "confirmation", "ux"]
links:
  spec: null
  ticket: null
  adr: null
  pr: null
files:
 - src/hooks/useRowSelection.ts
 - src/hooks/useRowSelection.test.ts
 - src/utils/bulkDelete.ts
 - src/utils/bulkDelete.test.ts
 - src/components/common/ConfirmDialog.tsx
 - src/components/common/SelectionToolbar.tsx
 - src/pages/Items.tsx
 - src/pages/Customers.tsx
 - src/pages/Vendors.tsx
 - src/pages/ScenarioManagement.tsx
tests:
 - src/hooks/useRowSelection.test.ts — 14 passed
 - src/utils/bulkDelete.test.ts — 14 passed
 - full suite — 97 passed; src/App.test.tsx suite fails (pre-existing CRA boilerplate)
 - npx tsc --noEmit — clean
 - npm run build — Compiled successfully
---

## Prompt

Require Multi selection row for deletion. in items, Customers and Vendors. before delete any thing must confirm

## Response snapshot

A checkbox column on all three tables, a toolbar that appears once rows are ticked, and one confirmation dialog that every deletion goes through — the row button included.

**Customers was deleting on a single click with no confirmation at all.** Items and Vendors had `window.confirm`. All three now use a real dialog, which `window.confirm` cannot match: it lists the records by name so the user can check them, states whether the deletion is permanent, and cannot be suppressed by the browser.

The wording differs per page because the endpoints differ, which was worth getting right rather than writing one generic message: `/api/items` issues a real `DELETE` and the dialog says permanent and warns that an item on a purchase cannot be removed and that stock history is derived from items; `/api/customers` and `/api/vendors` set `IsActive = 0`, so those say deactivated, not erased, and that past invoices and purchases are kept.

**Selection is derived from the filtered row set rather than stored on its own** (`useRowSelection`), so a row that leaves the set — the search changed, a filter moved, it was just deleted — drops out of the selection by itself. It is not possible to confirm a count of 5 and delete something no longer on screen. Selection does survive paging, because paging does not change which rows the user is working with. Deriving it on read also avoids writing state back from an effect.

**Partial failure is reported as such.** No endpoint takes more than one id, so a bulk delete is N requests and some can fail while others succeed — an item referenced by a purchase will not go. `runBulkDelete` continues past a failure, collects reasons, and returns the rows that actually went; `describeBulkDelete` produces one sentence and a severity, so "deleted 3, 2 failed" is a warning rather than a success. Customers prunes local state from `deletedRows`, so a row that failed stays visible instead of vanishing from the list while still existing on the server.

Two things fixed in passing: the Items empty-state row spanned 8 columns against 10 (now 11), and Customers had no empty-state row at all — an empty table rendered as a bare header, which the new header checkbox made more obvious.

Also added confirmation to `ScenarioManagement`, which was the only other delete in the app with none. The four remaining `window.confirm` deletions — invoices, purchases, users, companies — do confirm, so they were left alone rather than widened into scope.

## Outcome

- ✅ Impact: multi-row selection and bulk delete on Items, Customers and Vendors; every delete path in those pages plus ScenarioManagement now confirms, naming what will go.
- 🧪 Tests: 28 added. 14 over the selection hook, concentrating on pruning and the indeterminate header checkbox; 14 over bulk deletion, concentrating on partial failure and the message it produces. 97 pass overall; typecheck and build clean.
- 📁 Files: 4 new (hook, util, 2 components) plus their 2 test files, and 4 pages.
- 🔁 Next prompts: exercise in a browser — tick rows across two pages, search to drop one from the set, and confirm the dialog count matches. Offer to convert the remaining four `window.confirm` deletions to the same dialog.
- 🧠 Reflection: the request named multi-select, and the more valuable half was the confirmation. Reading the three delete endpoints before writing any dialog copy is what surfaced that two of them deactivate and one erases — a single "Are you sure?" would have been wrong about two pages out of three. Bulk delete also makes a half-failure much more likely than single delete ever did, which is why the outcome type carries reasons rather than a boolean.

## Evaluation notes (flywheel)

- Failure modes observed: `describeBulkDelete` returns a `'warning'` severity that none of the three pages' `showSnackbar` signatures accepted — caught by tsc, fixed by widening the union in each page rather than by narrowing the message. One self-corrected design error: the first version of the Customers prune matched deleted rows back by name, which breaks when two customers share one, so `runBulkDelete` was changed to return the rows themselves.
- Graders run and results (PASS/FAIL): tsc — PASS. Production build — PASS. Selection hook 14/14 — PASS. Bulk delete 14/14 — PASS. Full suite 97 passed, 1 pre-existing suite failure (`App.test.tsx`).
- Prompt variant (if applicable): none
- Next experiment (smallest change to try): when writing a confirmation, read the endpoint it calls first. Whether a delete is hard or soft is not visible from the page, and it is the single most important thing the dialog has to say.
