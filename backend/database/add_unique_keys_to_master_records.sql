-- Migration: unique keys on items, customers and vendors
--
-- The API now rejects a duplicate before inserting (backend/lib/entityRules.js),
-- but a check followed by an insert is not atomic: two requests arriving
-- together can both pass the check. These indexes close that window, and they
-- are also the only thing that protects against a direct INSERT run outside the
-- application.
--
-- Natural keys, matching the application:
--   Items      HSCode + Description   (the pair stock is derived from)
--   Customers  Buyer_NTNCNIC          (active rows only)
--   Vendors    VendorNTN              (active rows only)
--
-- Customers and vendors are filtered on IsActive because deleting one
-- deactivates it rather than erasing it, so the identifier has to be usable
-- again afterwards. Items are not filtered: invoice and purchase lines match
-- items on HSCode plus ProductDescription regardless of IsActive, so a second
-- row sharing that pair corrupts the derived stock either way.
--
-- IF A COMPANY ALREADY HAS DUPLICATES, the index is not created and the rows
-- are listed instead. Resolve them and run this again. Nothing is deleted or
-- merged automatically: which of two near-identical customers is the real one
-- is not a decision a migration should make.
--
-- Safe to run more than once.

USE FBR_SaaS;
GO

-- ---------------------------------------------------------------------------
-- Items
-- ---------------------------------------------------------------------------
-- Description is NTEXT, which SQL Server cannot index. A persisted computed
-- column holds the comparison form of the key instead. 450 characters is the
-- index key limit here; the application caps a description at 255, so the
-- truncation is headroom rather than a real constraint.

IF NOT EXISTS (
    SELECT * FROM sys.columns
    WHERE object_id = OBJECT_ID('Items') AND name = 'DescriptionKey'
)
BEGIN
    ALTER TABLE Items
    ADD DescriptionKey AS CAST(
        LOWER(LTRIM(RTRIM(CAST(Description AS NVARCHAR(450))))) AS NVARCHAR(450)
    ) PERSISTED;

    PRINT 'Column Items.DescriptionKey added (computed, for the unique index).';
END
ELSE
BEGIN
    PRINT 'Column Items.DescriptionKey already exists.';
END
GO

IF EXISTS (
    SELECT * FROM sys.indexes
    WHERE name = 'UX_Items_Company_HSCode_Description'
      AND object_id = OBJECT_ID('Items')
)
BEGIN
    PRINT 'Index UX_Items_Company_HSCode_Description already exists.';
END
ELSE IF EXISTS (
    SELECT CompanyID, LOWER(LTRIM(RTRIM(HSCode))) AS HSCodeKey, DescriptionKey
    FROM Items
    GROUP BY CompanyID, LOWER(LTRIM(RTRIM(HSCode))), DescriptionKey
    HAVING COUNT(*) > 1
)
BEGIN
    PRINT '';
    PRINT '*** Items: duplicates found. Index NOT created. Rows listed below. ***';
    PRINT 'Merge or remove them, then run this script again.';

    SELECT
        i.CompanyID,
        i.HSCode,
        CAST(i.Description AS NVARCHAR(450)) AS Description,
        COUNT(*) OVER (PARTITION BY i.CompanyID, LOWER(LTRIM(RTRIM(i.HSCode))), i.DescriptionKey) AS CopiesOfThisKey,
        i.ItemID,
        i.ItemCreateDate
    FROM Items i
    WHERE EXISTS (
        SELECT 1
        FROM Items d
        WHERE d.CompanyID = i.CompanyID
          AND LOWER(LTRIM(RTRIM(d.HSCode))) = LOWER(LTRIM(RTRIM(i.HSCode)))
          AND d.DescriptionKey = i.DescriptionKey
          AND d.ItemID <> i.ItemID
    )
    ORDER BY i.CompanyID, i.HSCode, i.DescriptionKey, i.ItemCreateDate;
END
ELSE
BEGIN
    CREATE UNIQUE INDEX UX_Items_Company_HSCode_Description
        ON Items (CompanyID, HSCode, DescriptionKey);

    PRINT 'Index UX_Items_Company_HSCode_Description created.';
END
GO

-- ---------------------------------------------------------------------------
-- Customers
-- ---------------------------------------------------------------------------

IF EXISTS (
    SELECT * FROM sys.indexes
    WHERE name = 'UX_Customers_Company_NTNCNIC'
      AND object_id = OBJECT_ID('Customers')
)
BEGIN
    PRINT 'Index UX_Customers_Company_NTNCNIC already exists.';
END
ELSE IF EXISTS (
    SELECT CompanyID, LOWER(LTRIM(RTRIM(Buyer_NTNCNIC))) AS KeyValue
    FROM Customers
    WHERE IsActive = 1
    GROUP BY CompanyID, LOWER(LTRIM(RTRIM(Buyer_NTNCNIC)))
    HAVING COUNT(*) > 1
)
BEGIN
    PRINT '';
    PRINT '*** Customers: duplicate NTN/CNIC found among active rows. Index NOT created. ***';
    PRINT 'Deactivate or correct the extras, then run this script again.';

    SELECT c.CompanyID, c.Buyer_NTNCNIC, c.Buyer_Business_Name, c.CustomerID, c.CreatedAt
    FROM Customers c
    WHERE c.IsActive = 1
      AND EXISTS (
        SELECT 1
        FROM Customers d
        WHERE d.CompanyID = c.CompanyID
          AND d.IsActive = 1
          AND LOWER(LTRIM(RTRIM(d.Buyer_NTNCNIC))) = LOWER(LTRIM(RTRIM(c.Buyer_NTNCNIC)))
          AND d.CustomerID <> c.CustomerID
      )
    ORDER BY c.CompanyID, c.Buyer_NTNCNIC, c.CreatedAt;
END
ELSE
BEGIN
    CREATE UNIQUE INDEX UX_Customers_Company_NTNCNIC
        ON Customers (CompanyID, Buyer_NTNCNIC)
        WHERE IsActive = 1;

    PRINT 'Index UX_Customers_Company_NTNCNIC created (active rows only).';
END
GO

-- ---------------------------------------------------------------------------
-- Vendors
-- ---------------------------------------------------------------------------

IF EXISTS (
    SELECT * FROM sys.indexes
    WHERE name = 'UX_Vendors_Company_NTN'
      AND object_id = OBJECT_ID('Vendors')
)
BEGIN
    PRINT 'Index UX_Vendors_Company_NTN already exists.';
END
ELSE IF EXISTS (
    SELECT CompanyID, LOWER(LTRIM(RTRIM(VendorNTN))) AS KeyValue
    FROM Vendors
    WHERE IsActive = 1
    GROUP BY CompanyID, LOWER(LTRIM(RTRIM(VendorNTN)))
    HAVING COUNT(*) > 1
)
BEGIN
    PRINT '';
    PRINT '*** Vendors: duplicate NTN found among active rows. Index NOT created. ***';
    PRINT 'Deactivate or correct the extras, then run this script again.';

    SELECT v.CompanyID, v.VendorNTN, v.VendorName, v.VendorID, v.CreatedAt
    FROM Vendors v
    WHERE v.IsActive = 1
      AND EXISTS (
        SELECT 1
        FROM Vendors d
        WHERE d.CompanyID = v.CompanyID
          AND d.IsActive = 1
          AND LOWER(LTRIM(RTRIM(d.VendorNTN))) = LOWER(LTRIM(RTRIM(v.VendorNTN)))
          AND d.VendorID <> v.VendorID
      )
    ORDER BY v.CompanyID, v.VendorNTN, v.CreatedAt;
END
ELSE
BEGIN
    CREATE UNIQUE INDEX UX_Vendors_Company_NTN
        ON Vendors (CompanyID, VendorNTN)
        WHERE IsActive = 1;

    PRINT 'Index UX_Vendors_Company_NTN created (active rows only).';
END
GO

-- Rollback:
--   DROP INDEX UX_Items_Company_HSCode_Description ON Items;
--   DROP INDEX UX_Customers_Company_NTNCNIC ON Customers;
--   DROP INDEX UX_Vendors_Company_NTN ON Vendors;
--   ALTER TABLE Items DROP COLUMN DescriptionKey;   -- drop the index first
