/**
 * Integrity rules for the three master records: items, customers and vendors.
 *
 * Two questions are asked repeatedly and must be answered the same way whether
 * the caller is a single create, an edit, a CSV import or a delete:
 *
 *   1. Does this record already exist?  -> findDuplicate*
 *   2. Is this record referenced anywhere? -> find*Usage
 *
 * Kept out of server.js so the SQL is readable and the message builders can be
 * tested without a database.
 */

const sql = require("mssql");

/** Comparison form for a natural key: trimmed, case-folded. */
const normaliseKey = (value) =>
  typeof value === "string" ? value.trim().toLowerCase() : "";

/**
 * Natural keys, in words, for error messages. These are the fields that decide
 * whether two rows are the same record -- not the primary key, which is a GUID
 * the user never sees.
 */
const NATURAL_KEYS = {
  item: "HS code and description",
  customer: "NTN/CNIC",
  vendor: "NTN"
};

// ---------------------------------------------------------------------------
// Duplicates
// ---------------------------------------------------------------------------

/**
 * An existing item with the same HS code and description, or null.
 *
 * Deactivated items are included on purpose. Stock is derived by matching
 * InvoiceItems and PurchaseItems on HSCode plus ProductDescription, so a second
 * row sharing that pair corrupts the stock figure for both whether or not it is
 * active. Customers and vendors below behave differently, and for a reason.
 */
const findDuplicateItem = async (db, companyId, { hsCode, description }, excludeId) => {
  const result = await db
    .request()
    .input("companyId", sql.UniqueIdentifier, companyId)
    .input("hsCode", sql.NVarChar(50), normaliseKey(hsCode))
    .input("description", sql.NVarChar(sql.MAX), normaliseKey(description))
    .input("excludeId", sql.UniqueIdentifier, excludeId || null).query(`
      SELECT TOP 1 ItemID, HSCode, CAST(Description AS NVARCHAR(MAX)) AS Description
      FROM Items
      WHERE CompanyID = @companyId
        AND LOWER(LTRIM(RTRIM(HSCode))) = @hsCode
        AND LOWER(LTRIM(RTRIM(CAST(Description AS NVARCHAR(MAX))))) = @description
        AND (@excludeId IS NULL OR ItemID <> @excludeId)
    `);

  return result.recordset[0] || null;
};

/**
 * An existing active customer with the same NTN/CNIC, or null.
 *
 * Only active rows, because deleting a customer deactivates it rather than
 * erasing it; the identifier has to be usable again afterwards.
 */
const findDuplicateCustomer = async (db, companyId, { buyerNTNCNIC }, excludeId) => {
  const result = await db
    .request()
    .input("companyId", sql.UniqueIdentifier, companyId)
    .input("key", sql.NVarChar(50), normaliseKey(buyerNTNCNIC))
    .input("excludeId", sql.UniqueIdentifier, excludeId || null).query(`
      SELECT TOP 1 CustomerID, Buyer_NTNCNIC, Buyer_Business_Name
      FROM Customers
      WHERE CompanyID = @companyId
        AND IsActive = 1
        AND LOWER(LTRIM(RTRIM(Buyer_NTNCNIC))) = @key
        AND (@excludeId IS NULL OR CustomerID <> @excludeId)
    `);

  return result.recordset[0] || null;
};

/** An existing active vendor with the same NTN, or null. See the customer note. */
const findDuplicateVendor = async (db, companyId, { vendorNTN }, excludeId) => {
  const result = await db
    .request()
    .input("companyId", sql.UniqueIdentifier, companyId)
    .input("key", sql.NVarChar(50), normaliseKey(vendorNTN))
    .input("excludeId", sql.UniqueIdentifier, excludeId || null).query(`
      SELECT TOP 1 VendorID, VendorNTN, VendorName
      FROM Vendors
      WHERE CompanyID = @companyId
        AND IsActive = 1
        AND LOWER(LTRIM(RTRIM(VendorNTN))) = @key
        AND (@excludeId IS NULL OR VendorID <> @excludeId)
    `);

  return result.recordset[0] || null;
};

/**
 * The natural key a record currently holds, in comparison form, or null if the
 * record is gone.
 */
const fetchCurrentKey = async (db, kind, companyId, id) => {
  const queries = {
    item: {
      sql: `
        SELECT HSCode AS a, CAST(Description AS NVARCHAR(MAX)) AS b
        FROM Items WHERE ItemID = @id AND CompanyID = @companyId
      `
    },
    customer: {
      sql: `
        SELECT Buyer_NTNCNIC AS a, '' AS b
        FROM Customers WHERE CustomerID = @id AND CompanyID = @companyId
      `
    },
    vendor: {
      sql: `
        SELECT VendorNTN AS a, '' AS b
        FROM Vendors WHERE VendorID = @id AND CompanyID = @companyId
      `
    }
  };

  const query = queries[kind];
  if (!query) {
    return null;
  }

  const result = await db
    .request()
    .input("id", sql.UniqueIdentifier, id)
    .input("companyId", sql.UniqueIdentifier, companyId)
    .query(query.sql);

  const row = result.recordset[0];
  return row ? `${normaliseKey(row.a)}|${normaliseKey(row.b)}` : null;
};

/** The incoming values, in the same comparison form fetchCurrentKey returns. */
const incomingKey = (kind, values) => {
  if (kind === "item") {
    return `${normaliseKey(values.hsCode)}|${normaliseKey(values.description)}`;
  }
  if (kind === "customer") {
    return `${normaliseKey(values.buyerNTNCNIC)}|`;
  }
  return `${normaliseKey(values.vendorNTN)}|`;
};

const DUPLICATE_FINDERS = {
  item: findDuplicateItem,
  customer: findDuplicateCustomer,
  vendor: findDuplicateVendor
};

/**
 * The duplicate check for an edit.
 *
 * Returns null when the key is not changing, even if another record already
 * shares it. Records that were duplicates before this rule existed have to stay
 * editable -- otherwise a company with two identical items could never correct
 * the price on either, which would be a worse problem than the duplicate.
 *
 * Changing the key into a collision is still refused, so an edit can never
 * create a duplicate that was not already there.
 */
const findDuplicateOnUpdate = async (db, kind, companyId, id, values) => {
  const current = await fetchCurrentKey(db, kind, companyId, id);

  if (current !== null && current === incomingKey(kind, values)) {
    return null;
  }

  const find = DUPLICATE_FINDERS[kind];
  return find ? find(db, companyId, values, id) : null;
};

// ---------------------------------------------------------------------------
// Usage, for deletion
// ---------------------------------------------------------------------------

/**
 * Where an item is referenced.
 *
 * Invoice lines are matched two ways. MasterItemID is the direct link, added
 * later and null on older rows; HSCode plus ProductDescription is how the rest
 * of the app has always matched, and catches those older rows. Either one
 * counts as in use.
 */
const findItemUsage = async (db, companyId, itemId) => {
  const result = await db
    .request()
    .input("companyId", sql.UniqueIdentifier, companyId)
    .input("itemId", sql.UniqueIdentifier, itemId)
    .input("itemIdText", sql.NVarChar(50), String(itemId)).query(`
      DECLARE @hsCode NVARCHAR(50), @description NVARCHAR(MAX);

      SELECT @hsCode = HSCode, @description = CAST(Description AS NVARCHAR(MAX))
      FROM Items
      WHERE ItemID = @itemId AND CompanyID = @companyId;

      SELECT
        (
          SELECT COUNT(*)
          FROM InvoiceItems ii
          JOIN Invoices i ON ii.InvoiceID = i.InvoiceID
          WHERE i.CompanyID = @companyId
            AND (
              ii.MasterItemID = @itemId
              OR (ii.HSCode = @hsCode AND ii.ProductDescription = @description)
            )
        ) AS invoiceLines,
        (
          SELECT COUNT(*)
          FROM PurchaseItems pi
          JOIN Purchases p ON pi.PurchaseID = p.PurchaseID
          WHERE p.CompanyID = @companyId
            AND p.IsActive = 1
            AND pi.ItemID = @itemIdText
        ) AS purchaseLines;
    `);

  const row = result.recordset[0] || {};

  return [
    { label: "sales invoice", labelPlural: "sales invoices", count: row.invoiceLines || 0 },
    { label: "purchase order", labelPlural: "purchase orders", count: row.purchaseLines || 0 }
  ].filter((entry) => entry.count > 0);
};

/**
 * Where a customer is referenced.
 *
 * Invoices carry the buyer's NTN/CNIC rather than a CustomerID -- there is no
 * foreign key to follow -- so the identifier is what has to be matched.
 */
const findCustomerUsage = async (db, companyId, customerId) => {
  const result = await db
    .request()
    .input("companyId", sql.UniqueIdentifier, companyId)
    .input("customerId", sql.UniqueIdentifier, customerId).query(`
      DECLARE @ntn NVARCHAR(20);

      SELECT @ntn = Buyer_NTNCNIC
      FROM Customers
      WHERE CustomerID = @customerId AND CompanyID = @companyId;

      SELECT COUNT(*) AS invoices
      FROM Invoices
      WHERE CompanyID = @companyId
        AND @ntn IS NOT NULL
        AND BuyerNTNCNIC = @ntn;
    `);

  const row = result.recordset[0] || {};

  return [
    { label: "sales invoice", labelPlural: "sales invoices", count: row.invoices || 0 }
  ].filter((entry) => entry.count > 0);
};

/** Where a vendor is referenced. Purchases hold a real VendorID. */
const findVendorUsage = async (db, companyId, vendorId) => {
  const result = await db
    .request()
    .input("companyId", sql.UniqueIdentifier, companyId)
    .input("vendorId", sql.UniqueIdentifier, vendorId).query(`
      SELECT COUNT(*) AS purchases
      FROM Purchases
      WHERE CompanyID = @companyId
        AND IsActive = 1
        AND VendorID = @vendorId
    `);

  const row = result.recordset[0] || {};

  return [
    { label: "purchase order", labelPlural: "purchase orders", count: row.purchases || 0 }
  ].filter((entry) => entry.count > 0);
};

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/**
 * Why a record cannot be saved. Names the field that clashed and the record it
 * clashed with, so the user can go and look at it.
 */
const describeDuplicate = (kind, existingLabel) => {
  const key = NATURAL_KEYS[kind] || "key fields";
  const which = existingLabel ? ` It already exists as "${existingLabel}".` : "";

  return `A ${kind} with the same ${key} is already on file.${which}`;
};

/**
 * Why a record cannot be deleted, listing each place it is referenced and how
 * many times. "In use" on its own gives the user nothing to act on.
 */
const describeUsage = (kind, usage) => {
  if (!usage || usage.length === 0) {
    return "";
  }

  const parts = usage.map(
    ({ label, labelPlural, count }) => `${count} ${count === 1 ? label : labelPlural}`
  );

  const list =
    parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;

  return `This ${kind} is used by ${list}, so it cannot be deleted.`;
};

/**
 * True for a unique index or constraint violation from SQL Server.
 *
 * The API checks for a duplicate before inserting, but check-then-insert is not
 * atomic, so two requests arriving together can both pass. The unique indexes
 * in add_unique_keys_to_master_records.sql catch that, and this turns the
 * resulting error into the same 409 the pre-check would have produced rather
 * than a bare 500.
 */
const isUniqueViolation = (error) =>
  Boolean(error) && (error.number === 2601 || error.number === 2627);

module.exports = {
  normaliseKey,
  isUniqueViolation,
  incomingKey,
  fetchCurrentKey,
  findDuplicateOnUpdate,
  NATURAL_KEYS,
  findDuplicateItem,
  findDuplicateCustomer,
  findDuplicateVendor,
  findItemUsage,
  findCustomerUsage,
  findVendorUsage,
  describeDuplicate,
  describeUsage
};
