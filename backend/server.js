const express = require("express");
const cors = require("cors");
const sql = require("mssql");
const dotenv = require("dotenv");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const {
  invoiceLineSql,
  probeInvoiceItemColumns,
} = require("./lib/invoiceLineSql");
const {
  normaliseKey,
  isUniqueViolation,
  findDuplicateOnUpdate,
  findDuplicateItem,
  findDuplicateCustomer,
  findDuplicateVendor,
  findItemUsage,
  findCustomerUsage,
  findVendorUsage,
  describeDuplicate,
  describeUsage,
} = require("./lib/entityRules");
const { runImport } = require("./lib/bulkImport");

// Load environment variables
dotenv.config();

// Authentication secret. A hardcoded fallback would let anyone who has read
// this file forge a valid token, so when JWT_SECRET is absent the process
// falls back to a random secret instead: the application keeps serving, but
// sessions do not survive a restart until JWT_SECRET is configured.
const jwtSecret =
  process.env.JWT_SECRET || crypto.randomBytes(48).toString("hex");
if (!process.env.JWT_SECRET) {
  console.error(
    "SECURITY WARNING: JWT_SECRET is not set. Using a random per-process " +
      "secret; every restart will invalidate all sessions. Set JWT_SECRET " +
      "in the environment."
  );
}

// The mock login issues a SUPER_ADMIN session without consulting the
// database, so it must never be reachable in production. It is opt-in even
// outside production, and the database falling over is not enough to enable it.
const ALLOW_MOCK_LOGIN =
  process.env.ALLOW_MOCK_LOGIN === "true" &&
  process.env.NODE_ENV !== "production";
if (ALLOW_MOCK_LOGIN) {
  console.warn(
    "WARNING: ALLOW_MOCK_LOGIN is enabled. A mock administrator login is " +
      "active whenever the database is unreachable. Never enable this in production."
  );
}

// Create Express app
const app = express();
const PORT = process.env.PORT || 5001; // Changed to port 5001 to avoid conflict

// Middleware
app.use(
  cors({
    origin: [
      "https://fbr-v1.vercel.app", // your frontend domain
      "http://localhost:3000", // local frontend
    ],
    methods: ["GET", "POST", "PUT", "DELETE"],
    credentials: true, // if using cookies or auth headers
  })
);
// An invoice line item serialises to roughly 575 bytes, so the 100kb default
// rejected any invoice past about 175 lines with a bare HTML "Payload too
// Large". This covers several thousand lines while still bounding the request.
const JSON_BODY_LIMIT = "5mb";

app.use(express.json({ limit: JSON_BODY_LIMIT }));
app.use(express.urlencoded({ extended: true, limit: JSON_BODY_LIMIT }));

// Body-parser failures are reported as HTML by default, which the frontend
// surfaces verbatim. Answer in JSON so the UI can show a real message.
app.use((err, req, res, next) => {
  if (err && err.type === "entity.too.large") {
    return res.status(413).json({
      success: false,
      message:
        "Request is too large. Try saving this invoice with fewer line items.",
    });
  }
  if (err && err.type === "entity.parse.failed") {
    return res
      .status(400)
      .json({ success: false, message: "Request body is not valid JSON" });
  }
  return next(err);
});

// Database configuration
const dbConfig = {
  user: process.env.DB_USER || "sa",
  password: process.env.DB_PASSWORD || "YourStrongPassword",
  server: process.env.DB_HOST || "localhost",
  database: process.env.DB_NAME || "FBR_SaaS",
  port: parseInt(process.env.DB_PORT) || 1433,
  options: {
    encrypt: false, // for local SQL Server
    trustServerCertificate: true, // for local dev / self-signed certs
    // instanceName: process.env.DB_INSTANCE || undefined,
  },
};

// Global variable to track database connection status
let isDbConnected = false;

// Connect to database
async function connectToDatabase() {
  try {
    await sql.connect(dbConfig);
    console.log("Connected to MSSQL database successfully");
    isDbConnected = true;
    // try {
    //   await sql.query(`
    //     IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('InvoiceItems') AND name = 'AdvanceTaxRate')
    //     BEGIN
    //       ALTER TABLE InvoiceItems ADD AdvanceTaxRate DECIMAL(18, 4) NULL;
    //     END

    //     IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('InvoiceItems') AND name = 'AdvanceTaxValue')
    //     BEGIN
    //       ALTER TABLE InvoiceItems ADD AdvanceTaxValue DECIMAL(18, 2) NOT NULL DEFAULT 0;
    //     END

    //     IF EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('InvoiceItems') AND name = 'AdvanceTaxRate')
    //     BEGIN
    //       UPDATE InvoiceItems SET AdvanceTaxRate = 0 WHERE AdvanceTaxRate IS NULL;
    //     END
    //   `);
    // } catch (migrationError) {
    //   console.error("Startup schema ensure failed:", migrationError);
    // }
    return true;
  } catch (err) {
    console.error("Database connection failed:", err);
    console.log("Falling back to mock database for demo");
    isDbConnected = false;
    return false; // Return failure on error
  }
}

// Authentication middleware
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];

  if (!token)
    return res.status(401).json({ message: "Authentication token required" });

  jwt.verify(
    token,
    jwtSecret,
    (err, user) => {
      if (err)
        return res.status(403).json({ message: "Invalid or expired token" });
      req.user = user;
      next();
    }
  );
};

// Role-based access control middleware
const requireRole = (roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ message: "Authentication required" });
    }

    if (!roles.includes(req.user.role)) {
      return res
        .status(403)
        .json({ message: "Access denied. Insufficient permissions." });
    }

    next();
  };
};

// Resolve the company a request is targeting, for routes scoped to a company.
// Company-scoped routes are declared as "/api/companies/:id/...", so ":id" must be
// checked as well as ":companyId" - reading only ":companyId" leaves the guard inert.
const getRequestedCompanyId = (req) =>
  req.params?.companyId ||
  req.params?.id ||
  req.body?.companyId ||
  req.query?.companyId ||
  null;

// SQL Server returns UNIQUEIDENTIFIER uppercase while clients may echo either case,
// so company IDs are compared case-insensitively to avoid locking out valid users.
const isSameCompany = (a, b) =>
  typeof a === "string" &&
  typeof b === "string" &&
  a.toLowerCase() === b.toLowerCase();

// Second layer of defense for company-scoped routes that expose a live FBR
// credential. Ownership is re-checked inside the handler so a future change to the
// middleware chain cannot silently reopen cross-tenant access.
// Returns true when the request was denied (and the response already sent).
const denyIfNotOwnCompany = (req, res, companyId) => {
  if (req.user && req.user.role === "SUPER_ADMIN") {
    return false;
  }
  if (req.user && isSameCompany(companyId, req.user.companyId)) {
    return false;
  }
  res.status(403).json({
    success: false,
    message: "Access denied. Cannot access other company data.",
  });
  return true;
};

// Company access control middleware
const requireCompanyAccess = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ message: "Authentication required" });
  }

  // Super Admin can access any company
  if (req.user.role === "SUPER_ADMIN") {
    return next();
  }

  // Other users can only access their own company. Fail closed: if the target
  // company cannot be resolved there is nothing to authorize against.
  const requestedCompanyId = getRequestedCompanyId(req);
  if (!isSameCompany(requestedCompanyId, req.user.companyId)) {
    return res
      .status(403)
      .json({ message: "Access denied. Cannot access other company data." });
  }

  next();
};

// Invoice CRUD endpoints

// Get all invoices
app.get("/api/invoices", authenticateToken, async (req, res) => {
  try {
    const pool = await sql.connect(dbConfig);
    const invoiceItemsColumnsResult = await pool.request().query(`
      SELECT name
      FROM sys.columns
      WHERE object_id = OBJECT_ID('InvoiceItems')
        AND name IN ('MasterItemID', 'AdvanceTaxRate', 'AdvanceTaxValue', 'Discount', 'SaleType', 'SROItemSerialNo', 'SubDescription', 'IsMrpMode', 'MrpPerItem', 'SalePricePerProduct', 'FurtherTaxRate')
    `);
    const invoiceItemsColumns = new Set(
      invoiceItemsColumnsResult.recordset.map((r) => r.name)
    );
    const masterItemIdSelect = invoiceItemsColumns.has("MasterItemID")
      ? "MasterItemID"
      : "CAST(NULL AS UNIQUEIDENTIFIER) AS MasterItemID";
    const advanceTaxRateSelect = invoiceItemsColumns.has("AdvanceTaxRate")
      ? "AdvanceTaxRate"
      : "CAST(0 AS DECIMAL(18, 4)) AS AdvanceTaxRate";
    const advanceTaxValueSelect = invoiceItemsColumns.has("AdvanceTaxValue")
      ? "AdvanceTaxValue"
      : "CAST(0 AS DECIMAL(18, 2)) AS AdvanceTaxValue";
    // Optional per-line variation. Absent on databases where the
    // add_sub_description_to_invoice_items migration has not been applied.
    const subDescriptionSelect = invoiceItemsColumns.has("SubDescription")
      ? "SubDescription"
      : "CAST(NULL AS NVARCHAR(255)) AS SubDescription";
    // MRP-mode pricing columns; absent until add_mrp_fields_to_invoice_items runs.
    const mrpSelects = [
      invoiceItemsColumns.has("IsMrpMode")
        ? "IsMrpMode"
        : "CAST(0 AS BIT) AS IsMrpMode",
      invoiceItemsColumns.has("MrpPerItem")
        ? "MrpPerItem"
        : "CAST(NULL AS DECIMAL(18, 2)) AS MrpPerItem",
      invoiceItemsColumns.has("SalePricePerProduct")
        ? "SalePricePerProduct"
        : "CAST(NULL AS DECIMAL(18, 2)) AS SalePricePerProduct",
      invoiceItemsColumns.has("FurtherTaxRate")
        ? "FurtherTaxRate"
        : "CAST(NULL AS DECIMAL(18, 4)) AS FurtherTaxRate"
    ].join(", ");
    const discountSelect = invoiceItemsColumns.has("Discount")
      ? "Discount"
      : "CAST(0 AS DECIMAL(18, 2)) AS Discount";
    const saleTypeSelect = invoiceItemsColumns.has("SaleType")
      ? "SaleType"
      : "CAST('' AS NVARCHAR(50)) AS SaleType";
    const sroItemSerialNoSelect = invoiceItemsColumns.has("SROItemSerialNo")
      ? "SROItemSerialNo"
      : "CAST(NULL AS NVARCHAR(50)) AS SROItemSerialNo";
    const result = await pool
      .request()
      .input("companyId", sql.UniqueIdentifier, req.user.companyId).query(`
        SELECT 
          i.*,
          items.Items
        FROM Invoices i
        OUTER APPLY (
          SELECT 
            ItemID,
            ${masterItemIdSelect},
            HSCode,
            ProductDescription,
            ${subDescriptionSelect},
            ${mrpSelects},
            Rate,
            UoM,
            Quantity,
            TotalValues,
            ValueSalesExcludingST,
            FixedNotifiedValueOrRetailPrice,
            SalesTaxApplicable,
            SalesTaxWithheldAtSource,
            ${advanceTaxValueSelect},
            ${advanceTaxRateSelect},
            ExtraTax,
            FurtherTax,
            SROScheduleNo,
            FEDPayable,
            ${discountSelect},
            ${saleTypeSelect},
            ${sroItemSerialNoSelect}
          FROM InvoiceItems ii
          WHERE ii.InvoiceID = i.InvoiceID
          FOR JSON PATH
        ) AS items(Items)
        WHERE i.CompanyID = @companyId
        ORDER BY i.CreatedAt DESC
      `);

    const invoices = result.recordset.map((invoice) => {
      // Parse and map items to camelCase
      const items = invoice.Items
        ? JSON.parse(invoice.Items).map((item) => ({
            itemID: item.ItemID,
            masterItemID: item.MasterItemID,
            invoiceID: item.InvoiceID,
            hsCode: item.HSCode,
            productDescription: item.ProductDescription,
            subDescription: item.SubDescription ?? null,
            isMrpMode: Boolean(item.IsMrpMode),
            mrpPerItem: item.MrpPerItem ?? 0,
            salePricePerProduct: item.SalePricePerProduct ?? 0,
            furtherTaxRate: item.FurtherTaxRate ?? 0,
            rate: item.Rate,
            uoM: item.UoM,
            quantity: item.Quantity,
            totalValues: item.TotalValues,
            valueSalesExcludingST: item.ValueSalesExcludingST,
            fixedNotifiedValueOrRetailPrice:
              item.FixedNotifiedValueOrRetailPrice,
            salesTaxApplicable: item.SalesTaxApplicable,
            salesTaxWithheldAtSource: item.SalesTaxWithheldAtSource,
            advanceTaxValue: item.AdvanceTaxValue,
            advanceTaxRate: item.AdvanceTaxRate,
            extraTax: item.ExtraTax,
            furtherTax: item.FurtherTax,
            sroScheduleNo: item.SROScheduleNo,
            fedPayable: item.FEDPayable,
            discount: item.Discount,
            saleType: item.SaleType,
            sroItemSerialNo: item.SROItemSerialNo,
          }))
        : [];

      return {
        invoiceID: invoice.InvoiceID,
        companyID: invoice.CompanyID,
        invoiceType: invoice.InvoiceType,
        invoiceDate: invoice.InvoiceDate,
        sellerNTNCNIC: invoice.SellerNTNCNIC,
        sellerBusinessName: invoice.SellerBusinessName,
        sellerProvince: invoice.SellerProvince,
        sellerAddress: invoice.SellerAddress,
        buyerNTNCNIC: invoice.BuyerNTNCNIC,
        buyerNIC: invoice.Buyer_NIC,
        buyerNTN: invoice.Buyer_NTN,
        buyerBusinessName: invoice.BuyerBusinessName,
        buyerProvince: invoice.BuyerProvince,
        buyerAddress: invoice.BuyerAddress,
        buyerRegistrationType: invoice.BuyerRegistrationType,
        invoiceRefNo: invoice.InvoiceRefNo,
        poNumber: invoice.PONumber,
        totalAmount: invoice.TotalAmount,
        totalSalesTax: invoice.TotalSalesTax,
        totalFurtherTax: invoice.TotalFurtherTax,
        totalDiscount: invoice.TotalDiscount,
        scenarioID: invoice.ScenarioID,
        fbrInvoiceNumber: invoice.FBRInvoiceNumber,
        fbrResponseStatus: invoice.FBRResponseStatus,
        fbrResponseMessage: invoice.FBRResponseMessage,
        createdAt: invoice.CreatedAt,
        updatedAt: invoice.UpdatedAt,
        createdBy: invoice.CreatedBy,
        items: items,
      };
    });

    console.log(
      "Returning invoices with IDs:",
      invoices.map((inv) => ({ id: inv.invoiceID, type: typeof inv.invoiceID }))
    );

    res.json({
      success: true,
      data: invoices,
    });
  } catch (error) {
    console.error("Error fetching invoices:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch invoices",
      error: error.message,
    });
  }
});

// Get single invoice by ID
app.get("/api/invoices/:id", authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const pool = await sql.connect(dbConfig);
    const invoiceItemsColumnsResult = await pool.request().query(`
      SELECT name
      FROM sys.columns
      WHERE object_id = OBJECT_ID('InvoiceItems')
        AND name IN ('MasterItemID', 'AdvanceTaxRate', 'AdvanceTaxValue', 'Discount', 'SaleType', 'SROItemSerialNo', 'SubDescription', 'IsMrpMode', 'MrpPerItem', 'SalePricePerProduct', 'FurtherTaxRate')
    `);
    const invoiceItemsColumns = new Set(
      invoiceItemsColumnsResult.recordset.map((r) => r.name)
    );
    const masterItemIdSelect = invoiceItemsColumns.has("MasterItemID")
      ? "MasterItemID"
      : "CAST(NULL AS UNIQUEIDENTIFIER) AS MasterItemID";
    const advanceTaxRateSelect = invoiceItemsColumns.has("AdvanceTaxRate")
      ? "AdvanceTaxRate"
      : "CAST(0 AS DECIMAL(18, 4)) AS AdvanceTaxRate";
    const advanceTaxValueSelect = invoiceItemsColumns.has("AdvanceTaxValue")
      ? "AdvanceTaxValue"
      : "CAST(0 AS DECIMAL(18, 2)) AS AdvanceTaxValue";
    // Optional per-line variation. Absent on databases where the
    // add_sub_description_to_invoice_items migration has not been applied.
    const subDescriptionSelect = invoiceItemsColumns.has("SubDescription")
      ? "SubDescription"
      : "CAST(NULL AS NVARCHAR(255)) AS SubDescription";
    // MRP-mode pricing columns; absent until add_mrp_fields_to_invoice_items runs.
    const mrpSelects = [
      invoiceItemsColumns.has("IsMrpMode")
        ? "IsMrpMode"
        : "CAST(0 AS BIT) AS IsMrpMode",
      invoiceItemsColumns.has("MrpPerItem")
        ? "MrpPerItem"
        : "CAST(NULL AS DECIMAL(18, 2)) AS MrpPerItem",
      invoiceItemsColumns.has("SalePricePerProduct")
        ? "SalePricePerProduct"
        : "CAST(NULL AS DECIMAL(18, 2)) AS SalePricePerProduct",
      invoiceItemsColumns.has("FurtherTaxRate")
        ? "FurtherTaxRate"
        : "CAST(NULL AS DECIMAL(18, 4)) AS FurtherTaxRate"
    ].join(", ");
    const discountSelect = invoiceItemsColumns.has("Discount")
      ? "Discount"
      : "CAST(0 AS DECIMAL(18, 2)) AS Discount";
    const saleTypeSelect = invoiceItemsColumns.has("SaleType")
      ? "SaleType"
      : "CAST('' AS NVARCHAR(50)) AS SaleType";
    const sroItemSerialNoSelect = invoiceItemsColumns.has("SROItemSerialNo")
      ? "SROItemSerialNo"
      : "CAST(NULL AS NVARCHAR(50)) AS SROItemSerialNo";
    const result = await pool
      .request()
      .input("invoiceId", sql.UniqueIdentifier, id)
      .input("companyId", sql.UniqueIdentifier, req.user.companyId).query(`
        SELECT 
          i.*,
          items.Items
        FROM Invoices i
        OUTER APPLY (
          SELECT 
            ItemID,
            ${masterItemIdSelect},
            HSCode,
            ProductDescription,
            ${subDescriptionSelect},
            ${mrpSelects},
            Rate,
            UoM,
            Quantity,
            TotalValues,
            ValueSalesExcludingST,
            FixedNotifiedValueOrRetailPrice,
            SalesTaxApplicable,
            SalesTaxWithheldAtSource,
            ${advanceTaxValueSelect},
            ${advanceTaxRateSelect},
            ExtraTax,
            FurtherTax,
            SROScheduleNo,
            FEDPayable,
            ${discountSelect},
            ${saleTypeSelect},
            ${sroItemSerialNoSelect}
          FROM InvoiceItems ii
          WHERE ii.InvoiceID = i.InvoiceID
          FOR JSON PATH
        ) AS items(Items)
        WHERE i.InvoiceID = @invoiceId AND i.CompanyID = @companyId
      `);

    if (result.recordset.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Invoice not found",
      });
    }

    const invoice = result.recordset[0];

    // Parse and map items to camelCase
    const items = invoice.Items
      ? JSON.parse(invoice.Items).map((item) => ({
          itemID: item.ItemID,
          masterItemID: item.MasterItemID,
          invoiceID: item.InvoiceID,
          hsCode: item.HSCode,
          productDescription: item.ProductDescription,
          subDescription: item.SubDescription ?? null,
          isMrpMode: Boolean(item.IsMrpMode),
          mrpPerItem: item.MrpPerItem ?? 0,
          salePricePerProduct: item.SalePricePerProduct ?? 0,
          furtherTaxRate: item.FurtherTaxRate ?? 0,
          rate: item.Rate,
          uoM: item.UoM,
          quantity: item.Quantity,
          totalValues: item.TotalValues,
          valueSalesExcludingST: item.ValueSalesExcludingST,
          fixedNotifiedValueOrRetailPrice: item.FixedNotifiedValueOrRetailPrice,
          salesTaxApplicable: item.SalesTaxApplicable,
          salesTaxWithheldAtSource: item.SalesTaxWithheldAtSource,
          advanceTaxValue: item.AdvanceTaxValue,
          advanceTaxRate: item.AdvanceTaxRate,
          extraTax: item.ExtraTax,
          furtherTax: item.FurtherTax,
          sroScheduleNo: item.SROScheduleNo,
          fedPayable: item.FEDPayable,
          discount: item.Discount,
          saleType: item.SaleType,
          sroItemSerialNo: item.SROItemSerialNo,
        }))
      : [];

    const invoiceData = {
      invoiceID: invoice.InvoiceID,
      companyID: invoice.CompanyID,
      invoiceType: invoice.InvoiceType,
      invoiceDate: invoice.InvoiceDate,
      sellerNTNCNIC: invoice.SellerNTNCNIC,
      sellerBusinessName: invoice.SellerBusinessName,
      sellerProvince: invoice.SellerProvince,
      sellerAddress: invoice.SellerAddress,
      buyerNTNCNIC: invoice.BuyerNTNCNIC,
      buyerNIC: invoice.Buyer_NIC,
      buyerNTN: invoice.Buyer_NTN,
      buyerBusinessName: invoice.BuyerBusinessName,
      buyerProvince: invoice.BuyerProvince,
      buyerAddress: invoice.BuyerAddress,
      buyerRegistrationType: invoice.BuyerRegistrationType,
      invoiceRefNo: invoice.InvoiceRefNo,
      poNumber: invoice.PONumber,
      totalAmount: invoice.TotalAmount,
      totalSalesTax: invoice.TotalSalesTax,
      totalFurtherTax: invoice.TotalFurtherTax,
      totalDiscount: invoice.TotalDiscount,
      scenarioID: invoice.ScenarioID,
      fbrInvoiceNumber: invoice.FBRInvoiceNumber,
      fbrResponseStatus: invoice.FBRResponseStatus,
      fbrResponseMessage: invoice.FBRResponseMessage,
      createdAt: invoice.CreatedAt,
      updatedAt: invoice.UpdatedAt,
      createdBy: invoice.CreatedBy,
      items: items,
    };

    console.log("Returning single invoice with ID:", invoiceData.invoiceID);

    res.json({
      success: true,
      data: invoiceData,
    });
  } catch (error) {
    console.error("Error fetching invoice:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch invoice",
      error: error.message,
    });
  }
});

// Create new invoice
app.post("/api/invoices", authenticateToken, async (req, res) => {
  try {
    const {
      invoiceType,
      invoiceDate,
      sellerNTNCNIC,
      sellerBusinessName,
      sellerProvince,
      sellerAddress,
      buyerNTNCNIC,
      buyerNIC,
      buyerNTN,
      buyerBusinessName,
      buyerProvince,
      buyerAddress,
      buyerRegistrationType,
      invoiceRefNo,
      poNumber,
      items,
    } = req.body;

    // Debug logging for headers and user info
    console.log("=== INVOICE CREATION DEBUG ===");
    console.log("All headers:", Object.keys(req.headers));
    console.log("X-Company-ID header:", req.headers["x-company-id"]);
    console.log("User info:", {
      role: req.user.role,
      companyId: req.user.companyId,
    });

    // For super admin, use company ID from header if provided, otherwise use user's company
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
      console.log("Super admin creating invoice for company ID:", companyId);
    }
    console.log("Final companyId to use:", companyId);
    console.log("=== END DEBUG ===");

    const pool = await sql.connect(dbConfig);
    const transaction = new sql.Transaction(pool);

    await transaction.begin();

    try {
      const invoiceItemsColumnsResult = await transaction.request().query(`
        SELECT name
        FROM sys.columns
        WHERE object_id = OBJECT_ID('InvoiceItems')
          AND name IN ('MasterItemID', 'AdvanceTaxRate', 'AdvanceTaxValue', 'Discount', 'SaleType', 'SROItemSerialNo', 'SubDescription', 'IsMrpMode', 'MrpPerItem', 'SalePricePerProduct', 'FurtherTaxRate')
      `);
      const invoiceItemsColumns = new Set(
        invoiceItemsColumnsResult.recordset.map((r) => r.name)
      );
      const hasMasterItemId = invoiceItemsColumns.has("MasterItemID");
      const hasAdvanceTaxRate = invoiceItemsColumns.has("AdvanceTaxRate");
      const hasAdvanceTaxValue = invoiceItemsColumns.has("AdvanceTaxValue");
      const hasSubDescription = invoiceItemsColumns.has("SubDescription");
      const hasIsMrpMode = invoiceItemsColumns.has("IsMrpMode");
      const hasMrpPerItem = invoiceItemsColumns.has("MrpPerItem");
      const hasSalePricePerProduct = invoiceItemsColumns.has("SalePricePerProduct");
      const hasFurtherTaxRate = invoiceItemsColumns.has("FurtherTaxRate");
      const hasDiscount = invoiceItemsColumns.has("Discount");
      const hasSaleType = invoiceItemsColumns.has("SaleType");
      const hasSroItemSerialNo = invoiceItemsColumns.has("SROItemSerialNo");
      const masterItemIdSelect = hasMasterItemId
        ? "MasterItemID"
        : "CAST(NULL AS UNIQUEIDENTIFIER) AS MasterItemID";
      const advanceTaxRateSelect = hasAdvanceTaxRate
        ? "AdvanceTaxRate"
        : "CAST(0 AS DECIMAL(18, 4)) AS AdvanceTaxRate";
      const advanceTaxValueSelect = hasAdvanceTaxValue
        ? "AdvanceTaxValue"
        : "CAST(0 AS DECIMAL(18, 2)) AS AdvanceTaxValue";
      // Optional per-line variation; absent until the migration is applied.
      const subDescriptionSelect = hasSubDescription
        ? "SubDescription"
        : "CAST(NULL AS NVARCHAR(255)) AS SubDescription";
      const mrpSelects = [
        hasIsMrpMode ? "IsMrpMode" : "CAST(0 AS BIT) AS IsMrpMode",
        hasMrpPerItem
          ? "MrpPerItem"
          : "CAST(NULL AS DECIMAL(18, 2)) AS MrpPerItem",
        hasSalePricePerProduct
          ? "SalePricePerProduct"
          : "CAST(NULL AS DECIMAL(18, 2)) AS SalePricePerProduct",
        hasFurtherTaxRate
          ? "FurtherTaxRate"
          : "CAST(NULL AS DECIMAL(18, 4)) AS FurtherTaxRate"
      ].join(", ");
      const discountSelect = hasDiscount
        ? "Discount"
        : "CAST(0 AS DECIMAL(18, 2)) AS Discount";
      const saleTypeSelect = hasSaleType
        ? "SaleType"
        : "CAST('' AS NVARCHAR(50)) AS SaleType";
      const sroItemSerialNoSelect = hasSroItemSerialNo
        ? "SROItemSerialNo"
        : "CAST(NULL AS NVARCHAR(50)) AS SROItemSerialNo";
      const invoiceItemColumnNames = [
        "InvoiceID",
        ...(hasMasterItemId ? ["MasterItemID"] : []),
        "HSCode",
        "ProductDescription",
        ...(hasSubDescription ? ["SubDescription"] : []),
        ...(hasIsMrpMode ? ["IsMrpMode"] : []),
        ...(hasMrpPerItem ? ["MrpPerItem"] : []),
        ...(hasSalePricePerProduct ? ["SalePricePerProduct"] : []),
        ...(hasFurtherTaxRate ? ["FurtherTaxRate"] : []),
        "Rate",
        "UoM",
        "Quantity",
        "TotalValues",
        "ValueSalesExcludingST",
        "FixedNotifiedValueOrRetailPrice",
        "SalesTaxApplicable",
        "SalesTaxWithheldAtSource",
        ...(hasAdvanceTaxValue ? ["AdvanceTaxValue"] : []),
        ...(hasAdvanceTaxRate ? ["AdvanceTaxRate"] : []),
        "ExtraTax",
        "FurtherTax",
        "SROScheduleNo",
        "FEDPayable",
        ...(hasDiscount ? ["Discount"] : []),
        ...(hasSaleType ? ["SaleType"] : []),
        ...(hasSroItemSerialNo ? ["SROItemSerialNo"] : []),
      ];
      const invoiceItemParamNames = [
        "@invoiceId",
        ...(hasMasterItemId ? ["@masterItemId"] : []),
        "@hsCode",
        "@productDescription",
        ...(hasSubDescription ? ["@subDescription"] : []),
        ...(hasIsMrpMode ? ["@isMrpMode"] : []),
        ...(hasMrpPerItem ? ["@mrpPerItem"] : []),
        ...(hasSalePricePerProduct ? ["@salePricePerProduct"] : []),
        ...(hasFurtherTaxRate ? ["@furtherTaxRate"] : []),
        "@rate",
        "@uoM",
        "@quantity",
        "@totalValues",
        "@valueSalesExcludingST",
        "@fixedNotifiedValueOrRetailPrice",
        "@salesTaxApplicable",
        "@salesTaxWithheldAtSource",
        ...(hasAdvanceTaxValue ? ["@advanceTaxValue"] : []),
        ...(hasAdvanceTaxRate ? ["@advanceTaxRate"] : []),
        "@extraTax",
        "@furtherTax",
        "@sroScheduleNo",
        "@fedPayable",
        ...(hasDiscount ? ["@discount"] : []),
        ...(hasSaleType ? ["@saleType"] : []),
        ...(hasSroItemSerialNo ? ["@sroItemSerialNo"] : []),
      ];
      const insertInvoiceItemQuery = `
        INSERT INTO InvoiceItems (${invoiceItemColumnNames.join(", ")})
        VALUES (${invoiceItemParamNames.join(", ")})
      `;

      // Calculate totals
      const totalAmount = items.reduce(
        (sum, item) => sum + parseFloat(item.totalValues || 0),
        0
      );
      const totalSalesTax = items.reduce(
        (sum, item) => sum + parseFloat(item.salesTaxApplicable || 0),
        0
      );
      const totalFurtherTax = items.reduce(
        (sum, item) => sum + parseFloat(item.furtherTax || 0),
        0
      );
      const totalDiscount = items.reduce(
        (sum, item) => sum + parseFloat(item.discount || 0),
        0
      );

      // Generate unique invoice number
      const invoiceNumber = `INV-${Date.now()}-${Math.random()
        .toString(36)
        .substr(2, 5)
        .toUpperCase()}`;

      // Insert invoice
      const invoiceResult = await transaction
        .request()
        .input("companyId", sql.UniqueIdentifier, companyId)
        .input("invoiceNumber", sql.NVarChar, invoiceNumber)
        .input("invoiceType", sql.NVarChar, invoiceType)
        .input("invoiceDate", sql.DateTime, new Date(invoiceDate))
        .input("sellerNTNCNIC", sql.NVarChar, sellerNTNCNIC)
        .input("sellerBusinessName", sql.NVarChar, sellerBusinessName)
        .input("sellerProvince", sql.NVarChar, sellerProvince)
        .input("sellerAddress", sql.NVarChar, sellerAddress)
        .input("buyerNTNCNIC", sql.NVarChar, buyerNTNCNIC)
        .input("buyerNIC", sql.NVarChar(20), buyerNIC || null)
        .input("buyerNTN", sql.NVarChar(50), buyerNTN || null)
        .input("buyerBusinessName", sql.NVarChar, buyerBusinessName)
        .input("buyerProvince", sql.NVarChar, buyerProvince)
        .input("buyerAddress", sql.NVarChar, buyerAddress)
        .input("buyerRegistrationType", sql.NVarChar, buyerRegistrationType)
        .input("invoiceRefNo", sql.NVarChar, invoiceRefNo || "")
        .input("poNumber", sql.NVarChar, poNumber || "")
        .input("scenarioID", sql.NVarChar, "SCENARIO_001")
        .input("totalAmount", sql.Decimal(18, 2), totalAmount)
        .input("totalSalesTax", sql.Decimal(18, 2), totalSalesTax)
        .input("totalFurtherTax", sql.Decimal(18, 2), totalFurtherTax)
        .input("totalDiscount", sql.Decimal(18, 2), totalDiscount)
        .input("createdBy", sql.UniqueIdentifier, req.user.userId).query(`
          INSERT INTO Invoices (
            CompanyID, InvoiceNumber, InvoiceType, InvoiceDate, SellerNTNCNIC, SellerBusinessName,
            SellerProvince, SellerAddress, BuyerNTNCNIC, Buyer_NIC, Buyer_NTN, BuyerBusinessName,
            BuyerProvince, BuyerAddress, BuyerRegistrationType, InvoiceRefNo, PONumber,
            ScenarioID, TotalAmount, TotalSalesTax, TotalFurtherTax, TotalDiscount, CreatedBy
          )
          OUTPUT INSERTED.InvoiceID
          VALUES (
            @companyId, @invoiceNumber, @invoiceType, @invoiceDate, @sellerNTNCNIC, @sellerBusinessName,
            @sellerProvince, @sellerAddress, @buyerNTNCNIC, @buyerNIC, @buyerNTN, @buyerBusinessName,
            @buyerProvince, @buyerAddress, @buyerRegistrationType, @invoiceRefNo, @poNumber,
            @scenarioID, @totalAmount, @totalSalesTax, @totalFurtherTax, @totalDiscount, @createdBy
          )
        `);

      const invoiceId = invoiceResult.recordset[0].InvoiceID;

      // Insert invoice items
      for (const item of items) {
        await transaction
          .request()
          .input("invoiceId", sql.UniqueIdentifier, invoiceId)
          .input("masterItemId", sql.UniqueIdentifier, item.masterItemId || null)
          .input("hsCode", sql.NVarChar, item.hsCode)
          .input("productDescription", sql.NVarChar, item.productDescription)
          .input(
            "subDescription",
            sql.NVarChar(255),
            // Empty and whitespace-only both collapse to NULL, so storage
            // carries one representation of "no variation".
            typeof item.subDescription === "string" && item.subDescription.trim()
              ? item.subDescription.trim()
              : null
          )
          .input("isMrpMode", sql.Bit, item.isMrpMode ? 1 : 0)
          .input("mrpPerItem", sql.Decimal(18, 2), item.mrpPerItem || 0)
          .input(
            "salePricePerProduct",
            sql.Decimal(18, 2),
            item.salePricePerProduct || 0
          )
          .input("furtherTaxRate", sql.Decimal(18, 4), item.furtherTaxRate || 0)
          .input("rate", sql.NVarChar, item.rate)
          .input("uoM", sql.NVarChar, item.uoM)
          .input("quantity", sql.Decimal(18, 4), item.quantity)
          .input("totalValues", sql.Decimal(18, 2), item.totalValues || 0)
          .input(
            "valueSalesExcludingST",
            sql.Decimal(18, 2),
            item.valueSalesExcludingST || 0
          )
          .input(
            "fixedNotifiedValueOrRetailPrice",
            sql.Decimal(18, 2),
            item.fixedNotifiedValueOrRetailPrice || 0
          )
          .input(
            "salesTaxApplicable",
            sql.Decimal(18, 2),
            item.salesTaxApplicable || 0
          )
          .input(
            "salesTaxWithheldAtSource",
            sql.Decimal(18, 2),
            item.salesTaxWithheldAtSource || 0
          )
          .input(
            "advanceTaxValue",
            sql.Decimal(18, 2),
            item.advanceTaxValue || 0
          )
          .input(
            "advanceTaxRate",
            sql.Decimal(18, 4),
            item.advanceTaxRate || 0
          )
          .input("extraTax", sql.Decimal(18, 2), item.extraTax || 0)
          .input("furtherTax", sql.Decimal(18, 2), item.furtherTax || 0)
          .input("sroScheduleNo", sql.NVarChar, item.sroScheduleNo || "")
          .input("fedPayable", sql.Decimal(18, 2), item.fedPayable || 0)
          .input("discount", sql.Decimal(18, 2), item.discount || 0)
          .input("saleType", sql.NVarChar, item.saleType || "")
          .input("sroItemSerialNo", sql.NVarChar, item.sroItemSerialNo || "")
          .query(insertInvoiceItemQuery);
      }

      await transaction.commit();

      // Fetch the created invoice with items
      const createdInvoice = await pool
        .request()
        .input("invoiceId", sql.UniqueIdentifier, invoiceId).query(`
          SELECT 
            i.*,
            items.Items
          FROM Invoices i
          OUTER APPLY (
            SELECT 
              ItemID,
              ${masterItemIdSelect},
              HSCode,
              ProductDescription,
              ${subDescriptionSelect},
              ${mrpSelects},
              Rate,
              UoM,
              Quantity,
              TotalValues,
              ValueSalesExcludingST,
              FixedNotifiedValueOrRetailPrice,
              SalesTaxApplicable,
              SalesTaxWithheldAtSource,
            ${advanceTaxValueSelect},
            ${advanceTaxRateSelect},
              ExtraTax,
              FurtherTax,
              SROScheduleNo,
              FEDPayable,
              ${discountSelect},
              ${saleTypeSelect},
              ${sroItemSerialNoSelect}
            FROM InvoiceItems ii
            WHERE ii.InvoiceID = i.InvoiceID
            FOR JSON PATH
          ) AS items(Items)
          WHERE i.InvoiceID = @invoiceId
        `);

      const createdInvoiceRow = createdInvoice.recordset[0];
      const invoice = {
        invoiceID: createdInvoiceRow.InvoiceID,
        companyID: createdInvoiceRow.CompanyID,
        invoiceNumber: createdInvoiceRow.InvoiceNumber,
        invoiceType: createdInvoiceRow.InvoiceType,
        invoiceDate: createdInvoiceRow.InvoiceDate,
        sellerNTNCNIC: createdInvoiceRow.SellerNTNCNIC,
        sellerBusinessName: createdInvoiceRow.SellerBusinessName,
        sellerProvince: createdInvoiceRow.SellerProvince,
        sellerAddress: createdInvoiceRow.SellerAddress,
        buyerNTNCNIC: createdInvoiceRow.BuyerNTNCNIC,
        buyerNIC: createdInvoiceRow.Buyer_NIC,
        buyerNTN: createdInvoiceRow.Buyer_NTN,
        buyerBusinessName: createdInvoiceRow.BuyerBusinessName,
        buyerProvince: createdInvoiceRow.BuyerProvince,
        buyerAddress: createdInvoiceRow.BuyerAddress,
        buyerRegistrationType: createdInvoiceRow.BuyerRegistrationType,
        invoiceRefNo: createdInvoiceRow.InvoiceRefNo,
        poNumber: createdInvoiceRow.PONumber,
        totalAmount: createdInvoiceRow.TotalAmount,
        totalSalesTax: createdInvoiceRow.TotalSalesTax,
        totalFurtherTax: createdInvoiceRow.TotalFurtherTax,
        totalDiscount: createdInvoiceRow.TotalDiscount,
        scenarioID: createdInvoiceRow.ScenarioID,
        fbrInvoiceNumber: createdInvoiceRow.FBRInvoiceNumber,
        fbrResponseStatus: createdInvoiceRow.FBRResponseStatus,
        fbrResponseMessage: createdInvoiceRow.FBRResponseMessage,
        createdAt: createdInvoiceRow.CreatedAt,
        updatedAt: createdInvoiceRow.UpdatedAt,
        createdBy: createdInvoiceRow.CreatedBy,
        items: createdInvoiceRow.Items ? JSON.parse(createdInvoiceRow.Items) : [],
      };

      res.status(201).json({
        success: true,
        data: invoice,
        message: "Invoice created successfully",
      });
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  } catch (error) {
    console.error("Error creating invoice:", error);
    res.status(500).json({
      success: false,
      message: "Failed to create invoice",
      error: error.message,
    });
  }
});

// Update FBR status for an invoice
app.post("/api/invoices/:id/fbr-status", authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const { fbrInvoiceNumber, fbrResponseStatus, fbrResponseMessage } = req.body;
    
    // Determine company ID - handle super admin override
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
      console.log(`[FBR Status Update] Super Admin using target CompanyID: ${companyId}`);
    }

    console.log(`[FBR Status Update] Request for InvoiceID: ${id}`);
    console.log(`[FBR Status Update] Effective CompanyID: ${companyId}`);
    console.log(`[FBR Status Update] Data:`, { fbrInvoiceNumber, fbrResponseStatus, fbrResponseMessage });

    const pool = await sql.connect(dbConfig);
    
    // Check if invoice exists first to debug
    const checkResult = await pool.request()
        .input("invoiceId", sql.UniqueIdentifier, id)
        .query("SELECT InvoiceID, CompanyID FROM Invoices WHERE InvoiceID = @invoiceId");
        
    if (checkResult.recordset.length > 0) {
        console.log(`[FBR Status Update] Found invoice. Owner CompanyID: ${checkResult.recordset[0].CompanyID}`);
    } else {
        console.log(`[FBR Status Update] Invoice NOT found with ID: ${id}`);
    }

    // Update the invoice with FBR details
    // For SUPER_ADMIN, we skip the CompanyID check to ensure they can update any invoice
    // For regular users, we strictly enforce CompanyID ownership
    let updateQuery = `
      UPDATE Invoices SET
        FBRInvoiceNumber = @fbrInvoiceNumber,
        FBRResponseStatus = @fbrResponseStatus,
        FBRResponseMessage = @fbrResponseMessage,
        UpdatedAt = GETDATE()
      WHERE InvoiceID = @invoiceId 
    `;

    if (req.user.role !== 'SUPER_ADMIN') {
      updateQuery += ` AND CompanyID = @companyId`;
    }

    const result = await pool
      .request()
      .input("invoiceId", sql.UniqueIdentifier, id)
      .input("companyId", sql.UniqueIdentifier, companyId)
      .input("fbrInvoiceNumber", sql.NVarChar, fbrInvoiceNumber)
      .input("fbrResponseStatus", sql.NVarChar, fbrResponseStatus)
      .input("fbrResponseMessage", sql.NVarChar, fbrResponseMessage)
      .query(updateQuery);

    console.log(`[FBR Status Update] Rows affected: ${result.rowsAffected[0]}`);

    if (result.rowsAffected[0] === 0) {
      return res.status(404).json({
        success: false,
        message: "Invoice not found or access denied",
      });
    }

    res.json({
      success: true,
      message: "FBR status updated successfully",
    });
  } catch (error) {
    console.error("Error updating FBR status:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update FBR status",
      error: error.message,
    });
  }
});

// Update invoice
app.put("/api/invoices/:id", authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      invoiceType,
      invoiceDate,
      sellerNTNCNIC,
      sellerBusinessName,
      sellerProvince,
      sellerAddress,
      buyerNTNCNIC,
      buyerNIC,
      buyerNTN,
      buyerBusinessName,
      buyerProvince,
      buyerAddress,
      buyerRegistrationType,
      invoiceRefNo,
      poNumber,
      items,
    } = req.body;

    // For super admin, use company ID from header if provided, otherwise use user's company
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
      console.log(`[Update Invoice] Super Admin using target CompanyID: ${companyId}`);
    }

    const pool = await sql.connect(dbConfig);
    const transaction = new sql.Transaction(pool);

    await transaction.begin();

    try {
      const invoiceItemsColumnsResult = await transaction.request().query(`
        SELECT name
        FROM sys.columns
        WHERE object_id = OBJECT_ID('InvoiceItems')
          AND name IN ('MasterItemID', 'AdvanceTaxRate', 'AdvanceTaxValue', 'Discount', 'SaleType', 'SROItemSerialNo', 'SubDescription', 'IsMrpMode', 'MrpPerItem', 'SalePricePerProduct', 'FurtherTaxRate')
      `);
      const invoiceItemsColumns = new Set(
        invoiceItemsColumnsResult.recordset.map((r) => r.name)
      );
      const hasMasterItemId = invoiceItemsColumns.has("MasterItemID");
      const hasAdvanceTaxRate = invoiceItemsColumns.has("AdvanceTaxRate");
      const hasAdvanceTaxValue = invoiceItemsColumns.has("AdvanceTaxValue");
      const hasSubDescription = invoiceItemsColumns.has("SubDescription");
      const hasIsMrpMode = invoiceItemsColumns.has("IsMrpMode");
      const hasMrpPerItem = invoiceItemsColumns.has("MrpPerItem");
      const hasSalePricePerProduct = invoiceItemsColumns.has("SalePricePerProduct");
      const hasFurtherTaxRate = invoiceItemsColumns.has("FurtherTaxRate");
      const hasDiscount = invoiceItemsColumns.has("Discount");
      const hasSaleType = invoiceItemsColumns.has("SaleType");
      const hasSroItemSerialNo = invoiceItemsColumns.has("SROItemSerialNo");
      const masterItemIdSelect = hasMasterItemId
        ? "MasterItemID"
        : "CAST(NULL AS UNIQUEIDENTIFIER) AS MasterItemID";
      const advanceTaxRateSelect = hasAdvanceTaxRate
        ? "AdvanceTaxRate"
        : "CAST(0 AS DECIMAL(18, 4)) AS AdvanceTaxRate";
      const advanceTaxValueSelect = hasAdvanceTaxValue
        ? "AdvanceTaxValue"
        : "CAST(0 AS DECIMAL(18, 2)) AS AdvanceTaxValue";
      // Optional per-line variation; absent until the migration is applied.
      const subDescriptionSelect = hasSubDescription
        ? "SubDescription"
        : "CAST(NULL AS NVARCHAR(255)) AS SubDescription";
      const mrpSelects = [
        hasIsMrpMode ? "IsMrpMode" : "CAST(0 AS BIT) AS IsMrpMode",
        hasMrpPerItem
          ? "MrpPerItem"
          : "CAST(NULL AS DECIMAL(18, 2)) AS MrpPerItem",
        hasSalePricePerProduct
          ? "SalePricePerProduct"
          : "CAST(NULL AS DECIMAL(18, 2)) AS SalePricePerProduct",
        hasFurtherTaxRate
          ? "FurtherTaxRate"
          : "CAST(NULL AS DECIMAL(18, 4)) AS FurtherTaxRate"
      ].join(", ");
      const discountSelect = hasDiscount
        ? "Discount"
        : "CAST(0 AS DECIMAL(18, 2)) AS Discount";
      const saleTypeSelect = hasSaleType
        ? "SaleType"
        : "CAST('' AS NVARCHAR(50)) AS SaleType";
      const sroItemSerialNoSelect = hasSroItemSerialNo
        ? "SROItemSerialNo"
        : "CAST(NULL AS NVARCHAR(50)) AS SROItemSerialNo";
      const invoiceItemColumnNames = [
        "InvoiceID",
        ...(hasMasterItemId ? ["MasterItemID"] : []),
        "HSCode",
        "ProductDescription",
        ...(hasSubDescription ? ["SubDescription"] : []),
        ...(hasIsMrpMode ? ["IsMrpMode"] : []),
        ...(hasMrpPerItem ? ["MrpPerItem"] : []),
        ...(hasSalePricePerProduct ? ["SalePricePerProduct"] : []),
        ...(hasFurtherTaxRate ? ["FurtherTaxRate"] : []),
        "Rate",
        "UoM",
        "Quantity",
        "TotalValues",
        "ValueSalesExcludingST",
        "FixedNotifiedValueOrRetailPrice",
        "SalesTaxApplicable",
        "SalesTaxWithheldAtSource",
        ...(hasAdvanceTaxValue ? ["AdvanceTaxValue"] : []),
        ...(hasAdvanceTaxRate ? ["AdvanceTaxRate"] : []),
        "ExtraTax",
        "FurtherTax",
        "SROScheduleNo",
        "FEDPayable",
        ...(hasDiscount ? ["Discount"] : []),
        ...(hasSaleType ? ["SaleType"] : []),
        ...(hasSroItemSerialNo ? ["SROItemSerialNo"] : []),
      ];
      const invoiceItemParamNames = [
        "@invoiceId",
        ...(hasMasterItemId ? ["@masterItemId"] : []),
        "@hsCode",
        "@productDescription",
        ...(hasSubDescription ? ["@subDescription"] : []),
        ...(hasIsMrpMode ? ["@isMrpMode"] : []),
        ...(hasMrpPerItem ? ["@mrpPerItem"] : []),
        ...(hasSalePricePerProduct ? ["@salePricePerProduct"] : []),
        ...(hasFurtherTaxRate ? ["@furtherTaxRate"] : []),
        "@rate",
        "@uoM",
        "@quantity",
        "@totalValues",
        "@valueSalesExcludingST",
        "@fixedNotifiedValueOrRetailPrice",
        "@salesTaxApplicable",
        "@salesTaxWithheldAtSource",
        ...(hasAdvanceTaxValue ? ["@advanceTaxValue"] : []),
        ...(hasAdvanceTaxRate ? ["@advanceTaxRate"] : []),
        "@extraTax",
        "@furtherTax",
        "@sroScheduleNo",
        "@fedPayable",
        ...(hasDiscount ? ["@discount"] : []),
        ...(hasSaleType ? ["@saleType"] : []),
        ...(hasSroItemSerialNo ? ["@sroItemSerialNo"] : []),
      ];
      const insertInvoiceItemQuery = `
        INSERT INTO InvoiceItems (${invoiceItemColumnNames.join(", ")})
        VALUES (${invoiceItemParamNames.join(", ")})
      `;

      // Calculate totals
      const totalAmount = items.reduce(
        (sum, item) => sum + parseFloat(item.totalValues || 0),
        0
      );
      const totalSalesTax = items.reduce(
        (sum, item) => sum + parseFloat(item.salesTaxApplicable || 0),
        0
      );
      const totalFurtherTax = items.reduce(
        (sum, item) => sum + parseFloat(item.furtherTax || 0),
        0
      );
      const totalDiscount = items.reduce(
        (sum, item) => sum + parseFloat(item.discount || 0),
        0
      );

      // Update invoice
      const invoiceResult = await transaction
        .request()
        .input("invoiceId", sql.UniqueIdentifier, id)
        .input("companyId", sql.UniqueIdentifier, companyId)
        .input("invoiceType", sql.NVarChar, invoiceType)
        .input("invoiceDate", sql.DateTime, new Date(invoiceDate))
        .input("sellerNTNCNIC", sql.NVarChar, sellerNTNCNIC)
        .input("sellerBusinessName", sql.NVarChar, sellerBusinessName)
        .input("sellerProvince", sql.NVarChar, sellerProvince)
        .input("sellerAddress", sql.NVarChar, sellerAddress)
        .input("buyerNTNCNIC", sql.NVarChar, buyerNTNCNIC)
        .input("buyerNIC", sql.NVarChar(20), buyerNIC || null)
        .input("buyerNTN", sql.NVarChar(50), buyerNTN || null)
        .input("buyerBusinessName", sql.NVarChar, buyerBusinessName)
        .input("buyerProvince", sql.NVarChar, buyerProvince)
        .input("buyerAddress", sql.NVarChar, buyerAddress)
        .input("buyerRegistrationType", sql.NVarChar, buyerRegistrationType)
        .input("invoiceRefNo", sql.NVarChar, invoiceRefNo || "")
        .input("poNumber", sql.NVarChar, poNumber || "")
        .input("totalAmount", sql.Decimal(18, 2), totalAmount)
        .input("totalSalesTax", sql.Decimal(18, 2), totalSalesTax)
        .input("totalFurtherTax", sql.Decimal(18, 2), totalFurtherTax)
        .input("totalDiscount", sql.Decimal(18, 2), totalDiscount).query(`
          UPDATE Invoices SET
            InvoiceType = @invoiceType,
            InvoiceDate = @invoiceDate,
            SellerNTNCNIC = @sellerNTNCNIC,
            SellerBusinessName = @sellerBusinessName,
            SellerProvince = @sellerProvince,
            SellerAddress = @sellerAddress,
            BuyerNTNCNIC = @buyerNTNCNIC,
            Buyer_NIC = @buyerNIC,
            Buyer_NTN = @buyerNTN,
            BuyerBusinessName = @buyerBusinessName,
            BuyerProvince = @buyerProvince,
            BuyerAddress = @buyerAddress,
            BuyerRegistrationType = @buyerRegistrationType,
            InvoiceRefNo = @invoiceRefNo,
            PONumber = @poNumber,
            TotalAmount = @totalAmount,
            TotalSalesTax = @totalSalesTax,
            TotalFurtherTax = @totalFurtherTax,
            TotalDiscount = @totalDiscount,
            UpdatedAt = GETDATE()
          WHERE InvoiceID = @invoiceId AND CompanyID = @companyId
        `);

      if (invoiceResult.rowsAffected[0] === 0) {
        await transaction.rollback();
        return res.status(404).json({
          success: false,
          message: "Invoice not found",
        });
      }

      // Delete existing items
      await transaction
        .request()
        .input("invoiceId", sql.UniqueIdentifier, id)
        .query("DELETE FROM InvoiceItems WHERE InvoiceID = @invoiceId");

      // Insert updated items
      for (const item of items) {
        await transaction
          .request()
          .input("invoiceId", sql.UniqueIdentifier, id)
          .input("masterItemId", sql.UniqueIdentifier, item.masterItemId || null)
          .input("hsCode", sql.NVarChar, item.hsCode)
          .input("productDescription", sql.NVarChar, item.productDescription)
          .input(
            "subDescription",
            sql.NVarChar(255),
            // Empty and whitespace-only both collapse to NULL, so storage
            // carries one representation of "no variation".
            typeof item.subDescription === "string" && item.subDescription.trim()
              ? item.subDescription.trim()
              : null
          )
          .input("isMrpMode", sql.Bit, item.isMrpMode ? 1 : 0)
          .input("mrpPerItem", sql.Decimal(18, 2), item.mrpPerItem || 0)
          .input(
            "salePricePerProduct",
            sql.Decimal(18, 2),
            item.salePricePerProduct || 0
          )
          .input("furtherTaxRate", sql.Decimal(18, 4), item.furtherTaxRate || 0)
          .input("rate", sql.NVarChar, item.rate)
          .input("uoM", sql.NVarChar, item.uoM)
          .input("quantity", sql.Decimal(18, 4), item.quantity)
          .input("totalValues", sql.Decimal(18, 2), item.totalValues || 0)
          .input(
            "valueSalesExcludingST",
            sql.Decimal(18, 2),
            item.valueSalesExcludingST || 0
          )
          .input(
            "fixedNotifiedValueOrRetailPrice",
            sql.Decimal(18, 2),
            item.fixedNotifiedValueOrRetailPrice || 0
          )
          .input(
            "salesTaxApplicable",
            sql.Decimal(18, 2),
            item.salesTaxApplicable || 0
          )
          .input(
            "salesTaxWithheldAtSource",
            sql.Decimal(18, 2),
            item.salesTaxWithheldAtSource || 0
          )
          .input(
            "advanceTaxValue",
            sql.Decimal(18, 2),
            item.advanceTaxValue || 0
          )
          .input(
            "advanceTaxRate",
            sql.Decimal(18, 4),
            item.advanceTaxRate || 0
          )
          .input("extraTax", sql.Decimal(18, 2), item.extraTax || 0)
          .input("furtherTax", sql.Decimal(18, 2), item.furtherTax || 0)
          .input("sroScheduleNo", sql.NVarChar, item.sroScheduleNo || "")
          .input("fedPayable", sql.Decimal(18, 2), item.fedPayable || 0)
          .input("discount", sql.Decimal(18, 2), item.discount || 0)
          .input("saleType", sql.NVarChar, item.saleType)
          .input("sroItemSerialNo", sql.NVarChar, item.sroItemSerialNo || "")
          .query(insertInvoiceItemQuery);
      }

      await transaction.commit();

      // Fetch the updated invoice with items
      const updatedInvoice = await pool
        .request()
        .input("invoiceId", sql.UniqueIdentifier, id).query(`
          SELECT 
            i.*,
            items.Items
          FROM Invoices i
          OUTER APPLY (
            SELECT 
              ItemID,
              ${masterItemIdSelect},
              HSCode,
              ProductDescription,
              ${subDescriptionSelect},
              ${mrpSelects},
              Rate,
              UoM,
              Quantity,
              TotalValues,
              ValueSalesExcludingST,
              FixedNotifiedValueOrRetailPrice,
              SalesTaxApplicable,
              SalesTaxWithheldAtSource,
              ${advanceTaxValueSelect},
              ${advanceTaxRateSelect},
              ExtraTax,
              FurtherTax,
              SROScheduleNo,
              FEDPayable,
              ${discountSelect},
              ${saleTypeSelect},
              ${sroItemSerialNoSelect}
            FROM InvoiceItems ii
            WHERE ii.InvoiceID = i.InvoiceID
            FOR JSON PATH
          ) AS items(Items)
          WHERE i.InvoiceID = @invoiceId
        `);

      const updatedInvoiceRow = updatedInvoice.recordset[0];
      const invoice = {
        invoiceID: updatedInvoiceRow.InvoiceID,
        companyID: updatedInvoiceRow.CompanyID,
        invoiceNumber: updatedInvoiceRow.InvoiceNumber,
        invoiceType: updatedInvoiceRow.InvoiceType,
        invoiceDate: updatedInvoiceRow.InvoiceDate,
        sellerNTNCNIC: updatedInvoiceRow.SellerNTNCNIC,
        sellerBusinessName: updatedInvoiceRow.SellerBusinessName,
        sellerProvince: updatedInvoiceRow.SellerProvince,
        sellerAddress: updatedInvoiceRow.SellerAddress,
        buyerNTNCNIC: updatedInvoiceRow.BuyerNTNCNIC,
        buyerNIC: updatedInvoiceRow.Buyer_NIC,
        buyerNTN: updatedInvoiceRow.Buyer_NTN,
        buyerBusinessName: updatedInvoiceRow.BuyerBusinessName,
        buyerProvince: updatedInvoiceRow.BuyerProvince,
        buyerAddress: updatedInvoiceRow.BuyerAddress,
        buyerRegistrationType: updatedInvoiceRow.BuyerRegistrationType,
        invoiceRefNo: updatedInvoiceRow.InvoiceRefNo,
        poNumber: updatedInvoiceRow.PONumber,
        totalAmount: updatedInvoiceRow.TotalAmount,
        totalSalesTax: updatedInvoiceRow.TotalSalesTax,
        totalFurtherTax: updatedInvoiceRow.TotalFurtherTax,
        totalDiscount: updatedInvoiceRow.TotalDiscount,
        scenarioID: updatedInvoiceRow.ScenarioID,
        fbrInvoiceNumber: updatedInvoiceRow.FBRInvoiceNumber,
        fbrResponseStatus: updatedInvoiceRow.FBRResponseStatus,
        fbrResponseMessage: updatedInvoiceRow.FBRResponseMessage,
        createdAt: updatedInvoiceRow.CreatedAt,
        updatedAt: updatedInvoiceRow.UpdatedAt,
        createdBy: updatedInvoiceRow.CreatedBy,
        items: updatedInvoiceRow.Items ? JSON.parse(updatedInvoiceRow.Items) : [],
      };

      res.json({
        success: true,
        data: invoice,
        message: "Invoice updated successfully",
      });
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  } catch (error) {
    console.error("Error updating invoice:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update invoice",
      error: error.message,
    });
  }
});

// Delete invoice
app.delete("/api/invoices/:id", authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    console.log(
      "Delete request received for invoice ID:",
      id,
      "Type:",
      typeof id,
      "Length:",
      id.length
    );
    const pool = await sql.connect(dbConfig);
    const transaction = new sql.Transaction(pool);

    await transaction.begin();

    try {
      // Delete invoice items first
      await transaction
        .request()
        .input("invoiceId", sql.UniqueIdentifier, id)
        .query("DELETE FROM InvoiceItems WHERE InvoiceID = @invoiceId");

      // Delete invoice
      const result = await transaction
        .request()
        .input("invoiceId", sql.UniqueIdentifier, id)
        .input("companyId", sql.UniqueIdentifier, req.user.companyId)
        .query(
          "DELETE FROM Invoices WHERE InvoiceID = @invoiceId AND CompanyID = @companyId"
        );

      if (result.rowsAffected[0] === 0) {
        await transaction.rollback();
        return res.status(404).json({
          success: false,
          message: "Invoice not found",
        });
      }

      await transaction.commit();

      res.json({
        success: true,
        message: "Invoice deleted successfully",
      });
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  } catch (error) {
    console.error("Error deleting invoice:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete invoice",
      error: error.message,
    });
  }
});

// Routes

// Scenario lookup endpoint
app.post("/api/scenarios/lookup", authenticateToken, async (req, res) => {
  try {
    const { businessActivities, sectors } = req.body;

    if (
      !businessActivities ||
      !sectors ||
      !Array.isArray(businessActivities) ||
      !Array.isArray(sectors)
    ) {
      return res.status(400).json({
        success: false,
        message: "Business activities and sectors must be provided as arrays",
      });
    }

    if (businessActivities.length === 0 || sectors.length === 0) {
      return res.json({
        success: true,
        data: [],
      });
    }

    if (!isDbConnected) {
      // Return mock data when database is not connected
      const mockScenarios = ["SN001", "SN002", "SN005"];
      return res.json({
        success: true,
        data: mockScenarios,
      });
    }

    const pool = await sql.connect(dbConfig);

    // Create parameterized query for business activities and sectors
    const businessActivityParams = businessActivities
      .map((_, index) => `@businessActivity${index}`)
      .join(", ");
    const sectorParams = sectors
      .map((_, index) => `@sector${index}`)
      .join(", ");

    const query = `
      SELECT DISTINCT ApplicableScenarios
      FROM ScenarioMapping 
      WHERE BusinessActivity IN (${businessActivityParams})
        AND Sector IN (${sectorParams})
        AND IsActive = 1
    `;

    const request = pool.request();

    // Add parameters for business activities
    businessActivities.forEach((activity, index) => {
      request.input(`businessActivity${index}`, sql.NVarChar, activity);
    });

    // Add parameters for sectors
    sectors.forEach((sector, index) => {
      request.input(`sector${index}`, sql.NVarChar, sector);
    });

    const result = await request.query(query);

    // Extract and flatten scenarios from comma-separated strings
    const allScenarios = new Set();
    result.recordset.forEach((row) => {
      if (row.ApplicableScenarios) {
        const scenarios = row.ApplicableScenarios.split(",").map((s) =>
          s.trim()
        );
        scenarios.forEach((scenario) => allScenarios.add(scenario));
      }
    });

    const uniqueScenarios = Array.from(allScenarios).sort();

    res.json({
      success: true,
      data: uniqueScenarios,
    });
  } catch (error) {
    console.error("Error looking up scenarios:", error);
    res.status(500).json({
      success: false,
      message: "Failed to lookup scenarios",
      error: error.message,
    });
  }
});

// Validate business activity and sector combination endpoint
app.post("/api/scenarios/validate", authenticateToken, async (req, res) => {
  try {
    const { businessActivities, sectors } = req.body;

    if (
      !businessActivities ||
      !sectors ||
      !Array.isArray(businessActivities) ||
      !Array.isArray(sectors)
    ) {
      return res.status(400).json({
        success: false,
        message: "Business activities and sectors must be provided as arrays",
      });
    }

    if (businessActivities.length === 0 || sectors.length === 0) {
      return res.json({
        success: true,
        isValid: true,
        message: "No combinations to validate",
      });
    }

    if (!isDbConnected) {
      // Return mock validation when database is not connected
      return res.json({
        success: true,
        isValid: true,
        message: "Combination is valid (mock mode)",
      });
    }

    const pool = await sql.connect(dbConfig);

    // Create parameterized query for business activities and sectors
    const businessActivityParams = businessActivities
      .map((_, index) => `@businessActivity${index}`)
      .join(", ");
    const sectorParams = sectors
      .map((_, index) => `@sector${index}`)
      .join(", ");

    const query = `
      SELECT COUNT(*) as CombinationCount
      FROM ScenarioMapping 
      WHERE BusinessActivity IN (${businessActivityParams})
        AND Sector IN (${sectorParams})
        AND IsActive = 1
    `;

    const request = pool.request();

    // Add parameters for business activities
    businessActivities.forEach((activity, index) => {
      request.input(`businessActivity${index}`, sql.NVarChar, activity);
    });

    // Add parameters for sectors
    sectors.forEach((sector, index) => {
      request.input(`sector${index}`, sql.NVarChar, sector);
    });

    const result = await request.query(query);
    const combinationCount = result.recordset[0].CombinationCount;

    const isValid = combinationCount > 0;

    res.json({
      success: true,
      isValid: isValid,
      message: isValid
        ? "Business Activity and Sector combination is valid"
        : "No valid FBR scenarios found for this Business Activity and Sector combination",
    });
  } catch (error) {
    console.error("Error validating combination:", error);
    res.status(500).json({
      success: false,
      message: "Failed to validate combination",
      error: error.message,
    });
  }
});

// Health check endpoint
app.get("/api/health", (req, res) => {
  res.status(200).json({ status: "ok", message: "Server is running" });
});

// Login endpoint
app.post("/api/auth/login", async (req, res) => {
  const { username, password } = req.body;

  console.log("Login attempt:", { username, isDbConnected });

  if (!username || !password) {
    return res
      .status(400)
      .json({ message: "Username and password are required" });
  }

  // Mock login if database is not connected. Gated on ALLOW_MOCK_LOGIN so an
  // outage cannot silently turn into an unauthenticated administrator session.
  if (!isDbConnected) {
    if (!ALLOW_MOCK_LOGIN) {
      console.error(
        "Login rejected: the database is unreachable and mock login is disabled."
      );
      return res.status(503).json({
        message: "Service temporarily unavailable. Please try again later.",
      });
    }
    console.log("Database not connected. Attempting mock login.");
    if (username === "admin" && password === "admin123") {
       const mockUser = {
         UserID: "mock-admin-id",
         Username: "admin",
         Email: "admin@example.com",
         Role: "SUPER_ADMIN",
         FirstName: "Mock",
         LastName: "Admin",
         CompanyID: "mock-company-id",
         IsActive: true
       };
       
       const token = jwt.sign(
        {
          id: mockUser.UserID,
          userId: mockUser.UserID,
          username: mockUser.Username,
          role: mockUser.Role,
          companyId: mockUser.CompanyID,
        },
        jwtSecret,
        { expiresIn: "24h" }
      );

      return res.status(200).json({
        user: {
          id: mockUser.UserID,
          username: mockUser.Username,
          email: mockUser.Email,
          role: mockUser.Role,
          firstName: mockUser.FirstName,
          lastName: mockUser.LastName,
          companyId: mockUser.CompanyID,
          isActive: mockUser.IsActive,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        token,
      });
    } else {
       return res.status(401).json({ message: "Invalid username or password" });
    }
  }

  try {
    // Query the database for the user
    const request = new sql.Request();
    request.input("username", sql.NVarChar, username);

    const result = await request.query(`
      SELECT UserID, Username, PasswordHash, Email, FirstName, LastName, Role, CompanyID, IsActive
      FROM Users 
      WHERE Username = @username AND IsActive = 1
    `);

    console.log("Database query result:", {
      found: result.recordset.length > 0,
      username,
    });

    if (result.recordset.length === 0) {
      console.log("User not found:", username);
      return res.status(401).json({ message: "Invalid username or password" });
    }

    const user = result.recordset[0];
    console.log("User found:", {
      userId: user.UserID,
      username: user.Username,
      role: user.Role,
    });

    // Verify password hash
    const isValidPassword = await bcrypt.compare(password, user.PasswordHash);
    console.log("Password verification:", { isValid: isValidPassword });

    if (!isValidPassword) {
      console.log("Invalid password for user:", username);
      return res.status(401).json({ message: "Invalid username or password" });
    }

    // Create JWT token
    const token = jwt.sign(
      {
        id: user.UserID,
        userId: user.UserID,
        username: user.Username,
        role: user.Role,
        companyId: user.CompanyID,
      },
      jwtSecret,
      { expiresIn: "24h" }
    );

    // Return user data and token
    res.status(200).json({
      user: {
        id: user.UserID,
        username: user.Username,
        email: user.Email,
        role: user.Role,
        firstName: user.FirstName,
        lastName: user.LastName,
        companyId: user.CompanyID,
        isActive: user.IsActive,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      token,
    });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ message: "Server error during login" });
  }
});

// ===== USER MANAGEMENT ENDPOINTS =====

// Get all users (Super Admin can see all, Company Admin can see their company users)
app.get("/api/users", authenticateToken, async (req, res) => {
  try {
    const request = new sql.Request();
    let query = `
      SELECT u.UserID, u.Username, u.Email, u.FirstName, u.LastName, u.Role, 
             u.CompanyID, u.IsActive, u.CreatedAt, u.UpdatedAt,
             c.Name as CompanyName
      FROM Users u
      LEFT JOIN Companies c ON u.CompanyID = c.CompanyID
      WHERE u.IsActive = 1
    `;

    // Role-based filtering
    if (req.user.role === "SUPER_ADMIN") {
      // Super Admin can see all users
      query += " ORDER BY u.CreatedAt DESC";
    } else if (req.user.role === "COMPANY_ADMIN") {
      // Company Admin can only see users from their company
      query += " AND u.CompanyID = @companyId ORDER BY u.CreatedAt DESC";
      request.input("companyId", sql.UniqueIdentifier, req.user.companyId);
    } else {
      return res
        .status(403)
        .json({ message: "Access denied. Admin role required." });
    }

    const result = await request.query(query);

    const users = result.recordset.map((user) => ({
      id: user.UserID.toString(),
      username: user.Username,
      email: user.Email,
      firstName: user.FirstName,
      lastName: user.LastName,
      role: user.Role,
      companyId: user.CompanyID ? user.CompanyID.toString() : null,
      companyName: user.CompanyName,
      isActive: user.IsActive,
      createdAt: user.CreatedAt.toISOString(),
      updatedAt: user.UpdatedAt.toISOString(),
    }));

    res.status(200).json(users);
  } catch (error) {
    console.error("Error fetching users:", error);
    res.status(500).json({ message: "Server error while fetching users" });
  }
});

// Create new user
app.post("/api/users", authenticateToken, async (req, res) => {
  try {
    const { username, password, email, firstName, lastName, role, companyId } =
      req.body;

    // Validate required fields
    if (!username || !password || !email || !firstName || !lastName || !role) {
      return res.status(400).json({ message: "All fields are required" });
    }

    // Role-based access control for user creation
    if (req.user.role === "SUPER_ADMIN") {
      // Super Admin can create any user
      if (role !== "SUPER_ADMIN" && role !== "COMPANY_ADMIN" && !companyId) {
        return res.status(400).json({
          message: "Company ID is required for non-super admin users",
        });
      }
    } else if (req.user.role === "COMPANY_ADMIN") {
      // Company Admin can only create users for their company
      if (companyId !== req.user.companyId) {
        return res.status(403).json({
          message: "Access denied. Can only create users for your company.",
        });
      }
      if (role === "SUPER_ADMIN" || role === "COMPANY_ADMIN") {
        return res
          .status(403)
          .json({ message: "Access denied. Cannot create admin users." });
      }
    } else {
      return res
        .status(403)
        .json({ message: "Access denied. Admin role required." });
    }

    // Validate role
    const validRoles = [
      "SUPER_ADMIN",
      "COMPANY_ADMIN",
      "ADMIN",
      "ACCOUNTANT",
      "SALES_PERSON",
    ];
    if (!validRoles.includes(role)) {
      return res.status(400).json({ message: "Invalid role specified" });
    }

    // Hash password
    const saltRounds = 10;
    const hashedPassword = await bcrypt.hash(password, saltRounds);

    const request = new sql.Request();

    // Check if username already exists
    const existingUser = await request
      .input("checkUsername", sql.NVarChar(50), username)
      .query("SELECT UserID FROM Users WHERE Username = @checkUsername");

    if (existingUser.recordset.length > 0) {
      return res.status(400).json({ message: "Username already exists" });
    }

    // Create new user
    const result = await request
      .input("username", sql.NVarChar(50), username)
      .input("passwordHash", sql.NVarChar(255), hashedPassword)
      .input("email", sql.NVarChar(100), email)
      .input("firstName", sql.NVarChar(50), firstName)
      .input("lastName", sql.NVarChar(50), lastName)
      .input("role", sql.NVarChar(20), role)
      .input("companyId", sql.UniqueIdentifier, companyId || null).query(`
        INSERT INTO Users (Username, PasswordHash, Email, FirstName, LastName, Role, CompanyID, IsActive, CreatedAt, UpdatedAt)
        OUTPUT INSERTED.UserID, INSERTED.Username, INSERTED.Email, INSERTED.FirstName, INSERTED.LastName, 
               INSERTED.Role, INSERTED.CompanyID, INSERTED.IsActive, INSERTED.CreatedAt, INSERTED.UpdatedAt
        VALUES (@username, @passwordHash, @email, @firstName, @lastName, @role, @companyId, 1, GETDATE(), GETDATE())
      `);

    const newUser = result.recordset[0];
    const formattedUser = {
      id: newUser.UserID.toString(),
      username: newUser.Username,
      email: newUser.Email,
      firstName: newUser.FirstName,
      lastName: newUser.LastName,
      role: newUser.Role,
      companyId: newUser.CompanyID ? newUser.CompanyID.toString() : null,
      isActive: newUser.IsActive,
      createdAt: newUser.CreatedAt.toISOString(),
      updatedAt: newUser.UpdatedAt.toISOString(),
    };

    res.status(201).json(formattedUser);
  } catch (error) {
    console.error("Error creating user:", error);
    res.status(500).json({ message: "Server error while creating user" });
  }
});

// Update user
app.put("/api/users/:id", authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const { email, firstName, lastName, role, companyId, isActive } = req.body;

    // Get existing user to check permissions
    const checkRequest = new sql.Request();
    const existingUser = await checkRequest
      .input("userId", sql.UniqueIdentifier, id)
      .query(
        "SELECT UserID, Role, CompanyID FROM Users WHERE UserID = @userId"
      );

    if (existingUser.recordset.length === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    const userToUpdate = existingUser.recordset[0];

    // Role-based access control for user updates
    if (req.user.role === "SUPER_ADMIN") {
      // Super Admin can update any user
    } else if (req.user.role === "COMPANY_ADMIN") {
      // Company Admin can only update users from their company
      if (userToUpdate.CompanyID !== req.user.companyId) {
        return res.status(403).json({
          message: "Access denied. Can only update users from your company.",
        });
      }
      // Cannot update admin users
      if (
        userToUpdate.Role === "SUPER_ADMIN" ||
        userToUpdate.Role === "COMPANY_ADMIN"
      ) {
        return res
          .status(403)
          .json({ message: "Access denied. Cannot update admin users." });
      }
    } else {
      return res
        .status(403)
        .json({ message: "Access denied. Admin role required." });
    }

    // Build update query dynamically
    let updateFields = [];
    let inputs = {};

    if (email !== undefined) {
      updateFields.push("Email = @email");
      inputs.email = email;
    }
    if (firstName !== undefined) {
      updateFields.push("FirstName = @firstName");
      inputs.firstName = firstName;
    }
    if (lastName !== undefined) {
      updateFields.push("LastName = @lastName");
      inputs.lastName = lastName;
    }
    if (role !== undefined && req.user.role === "SUPER_ADMIN") {
      const validRoles = [
        "SUPER_ADMIN",
        "COMPANY_ADMIN",
        "ADMIN",
        "ACCOUNTANT",
        "SALES_PERSON",
      ];
      if (!validRoles.includes(role)) {
        return res.status(400).json({ message: "Invalid role specified" });
      }
      updateFields.push("Role = @role");
      inputs.role = role;
    }
    if (companyId !== undefined && req.user.role === "SUPER_ADMIN") {
      updateFields.push("CompanyID = @companyId");
      inputs.companyId = companyId;
    }
    if (isActive !== undefined && req.user.role === "SUPER_ADMIN") {
      updateFields.push("IsActive = @isActive");
      inputs.isActive = isActive;
    }

    if (updateFields.length === 0) {
      return res.status(400).json({ message: "No valid fields to update" });
    }

    updateFields.push("UpdatedAt = GETDATE()");

    const request = new sql.Request();
    request.input("userId", sql.UniqueIdentifier, id);

    // Add all inputs
    Object.keys(inputs).forEach((key) => {
      if (key === "companyId") {
        request.input(key, sql.UniqueIdentifier, inputs[key]);
      } else if (key === "isActive") {
        request.input(key, sql.Bit, inputs[key]);
      } else {
        request.input(key, sql.NVarChar, inputs[key]);
      }
    });

    const result = await request.query(`
      UPDATE Users 
      SET ${updateFields.join(", ")}
      OUTPUT INSERTED.UserID, INSERTED.Username, INSERTED.Email, INSERTED.FirstName, INSERTED.LastName,
             INSERTED.Role, INSERTED.CompanyID, INSERTED.IsActive, INSERTED.CreatedAt, INSERTED.UpdatedAt
      WHERE UserID = @userId
    `);

    if (result.recordset.length === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    const updatedUser = result.recordset[0];
    const formattedUser = {
      id: updatedUser.UserID.toString(),
      username: updatedUser.Username,
      email: updatedUser.Email,
      firstName: updatedUser.FirstName,
      lastName: updatedUser.LastName,
      role: updatedUser.Role,
      companyId: updatedUser.CompanyID
        ? updatedUser.CompanyID.toString()
        : null,
      isActive: updatedUser.IsActive,
      createdAt: updatedUser.CreatedAt.toISOString(),
      updatedAt: updatedUser.UpdatedAt.toISOString(),
    };

    res.status(200).json(formattedUser);
  } catch (error) {
    console.error("Error updating user:", error);
    res.status(500).json({ message: "Server error while updating user" });
  }
});

// Delete user (soft delete)
app.delete("/api/users/:id", authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;

    // Get existing user to check permissions
    const checkRequest = new sql.Request();
    const existingUser = await checkRequest
      .input("userId", sql.UniqueIdentifier, id)
      .query(
        "SELECT UserID, Role, CompanyID FROM Users WHERE UserID = @userId AND IsActive = 1"
      );

    if (existingUser.recordset.length === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    const userToDelete = existingUser.recordset[0];

    // Role-based access control for user deletion
    if (req.user.role === "SUPER_ADMIN") {
      // Super Admin can delete any user except themselves
      if (userToDelete.UserID === req.user.id) {
        return res
          .status(400)
          .json({ message: "Cannot delete your own account" });
      }
    } else if (req.user.role === "COMPANY_ADMIN") {
      // Company Admin can only delete users from their company
      if (userToDelete.CompanyID !== req.user.companyId) {
        return res.status(403).json({
          message: "Access denied. Can only delete users from your company.",
        });
      }
      // Cannot delete admin users
      if (
        userToDelete.Role === "SUPER_ADMIN" ||
        userToDelete.Role === "COMPANY_ADMIN"
      ) {
        return res
          .status(403)
          .json({ message: "Access denied. Cannot delete admin users." });
      }
    } else {
      return res
        .status(403)
        .json({ message: "Access denied. Admin role required." });
    }

    // Soft delete the user
    const request = new sql.Request();
    const result = await request.input("userId", sql.UniqueIdentifier, id)
      .query(`
        UPDATE Users 
        SET IsActive = 0, UpdatedAt = GETDATE()
        WHERE UserID = @userId
      `);

    if (result.rowsAffected[0] === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    res.status(200).json({ message: "User deleted successfully" });
  } catch (error) {
    console.error("Error deleting user:", error);
    res.status(500).json({ message: "Server error while deleting user" });
  }
});

// Change user password
app.put("/api/users/:id/password", authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const { currentPassword, newPassword } = req.body;

    if (!newPassword) {
      return res.status(400).json({ message: "New password is required" });
    }

    // Users can change their own password, or admins can change others'
    if (
      req.user.id !== id &&
      req.user.role !== "SUPER_ADMIN" &&
      req.user.role !== "COMPANY_ADMIN"
    ) {
      return res
        .status(403)
        .json({ message: "Access denied. Can only change your own password." });
    }

    // Get user for password verification
    const checkRequest = new sql.Request();
    const existingUser = await checkRequest
      .input("userId", sql.UniqueIdentifier, id)
      .query(
        "SELECT UserID, PasswordHash, CompanyID FROM Users WHERE UserID = @userId AND IsActive = 1"
      );

    if (existingUser.recordset.length === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    const userToUpdate = existingUser.recordset[0];

    // If changing own password, verify current password
    if (req.user.id === id && currentPassword) {
      const isValidPassword = await bcrypt.compare(
        currentPassword,
        userToUpdate.PasswordHash
      );
      if (!isValidPassword) {
        return res
          .status(400)
          .json({ message: "Current password is incorrect" });
      }
    }

    // Company Admin access control
    if (req.user.role === "COMPANY_ADMIN" && req.user.id !== id) {
      if (userToUpdate.CompanyID !== req.user.companyId) {
        return res.status(403).json({
          message:
            "Access denied. Can only change passwords for users in your company.",
        });
      }
    }

    // Hash new password
    const saltRounds = 10;
    const hashedPassword = await bcrypt.hash(newPassword, saltRounds);

    // Update password
    const request = new sql.Request();
    const result = await request
      .input("userId", sql.UniqueIdentifier, id)
      .input("passwordHash", sql.NVarChar(255), hashedPassword).query(`
        UPDATE Users 
        SET PasswordHash = @passwordHash, UpdatedAt = GETDATE()
        WHERE UserID = @userId
      `);

    if (result.rowsAffected[0] === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    res.status(200).json({ message: "Password updated successfully" });
  } catch (error) {
    console.error("Error updating password:", error);
    res.status(500).json({ message: "Server error while updating password" });
  }
});

// Super Admin: Switch company context
app.post(
  "/api/auth/switch-company",
  authenticateToken,
  requireRole(["SUPER_ADMIN"]),
  async (req, res) => {
    try {
      const { companyId } = req.body;

      if (!companyId) {
        return res.status(400).json({ message: "Company ID is required" });
      }

      // Verify company exists
      const request = new sql.Request();
      const company = await request
        .input("companyId", sql.UniqueIdentifier, companyId)
        .query(
          "SELECT CompanyID, Name FROM Companies WHERE CompanyID = @companyId AND IsActive = 1"
        );

      if (company.recordset.length === 0) {
        return res.status(404).json({ message: "Company not found" });
      }

      // Create new token with company context
      const token = jwt.sign(
        {
          id: req.user.id,
          username: req.user.username,
          role: req.user.role,
          companyId: companyId,
          switchedContext: true,
        },
        jwtSecret,
        { expiresIn: "24h" }
      );

      res.status(200).json({
        token,
        company: {
          id: company.recordset[0].CompanyID.toString(),
          name: company.recordset[0].Name,
        },
        message: "Company context switched successfully",
      });
    } catch (error) {
      console.error("Error switching company:", error);
      res.status(500).json({ message: "Server error while switching company" });
    }
  }
);

// Get user profile
app.get("/api/auth/profile", authenticateToken, async (req, res) => {
  try {
    const request = new sql.Request();
    const result = await request.input(
      "userId",
      sql.UniqueIdentifier,
      req.user.id
    ).query(`
        SELECT u.UserID, u.Username, u.Email, u.FirstName, u.LastName, u.Role, 
               u.CompanyID, u.IsActive, u.CreatedAt, u.UpdatedAt,
               c.Name as CompanyName
        FROM Users u
        LEFT JOIN Companies c ON u.CompanyID = c.CompanyID
        WHERE u.UserID = @userId AND u.IsActive = 1
      `);

    if (result.recordset.length === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    const user = result.recordset[0];
    const userProfile = {
      id: user.UserID.toString(),
      username: user.Username,
      email: user.Email,
      firstName: user.FirstName,
      lastName: user.LastName,
      role: user.Role,
      companyId: user.CompanyID ? user.CompanyID.toString() : null,
      companyName: user.CompanyName,
      isActive: user.IsActive,
      createdAt: user.CreatedAt.toISOString(),
      updatedAt: user.UpdatedAt.toISOString(),
    };

    res.status(200).json(userProfile);
  } catch (error) {
    console.error("Error fetching user profile:", error);
    res
      .status(500)
      .json({ message: "Server error while fetching user profile" });
  }
});

// ===== COMPANY ENDPOINTS =====

// Protected company routes
app.get("/api/companies", authenticateToken, async (req, res) => {
  // Check if user is super admin
  if (req.user.role !== "SUPER_ADMIN") {
    return res
      .status(403)
      .json({ message: "Access denied. Super Admin role required." });
  }

  try {
    // Query the database for companies
    const request = new sql.Request();

    const result = await request.query(`
      SELECT CompanyID, Name, NTNNumber, CNIC, BusinessNameForSalesInvoice, SalesInvoiceTemplate, Address, City, Province, 
             ContactPerson, ContactEmail, ContactPhone, BusinessActivity, Sector, IsActive, CreatedAt, UpdatedAt
      FROM Companies 
      WHERE IsActive = 1
      ORDER BY Name
    `);

    // Format the response to match frontend expectations
    const companies = result.recordset.map((company) => ({
      id: company.CompanyID.toString(),
      name: company.Name,
      ntnNumber: company.NTNNumber,
      cnic: company.CNIC,
      businessNameForSalesInvoice: company.BusinessNameForSalesInvoice,
      salesInvoiceTemplate: company.SalesInvoiceTemplate || "template1",
      address: company.Address,
      city: company.City,
      province: company.Province,
      contactPerson: company.ContactPerson,
      contactEmail: company.ContactEmail,
      contactPhone: company.ContactPhone,
      businessActivity: company.BusinessActivity
        ? JSON.parse(company.BusinessActivity)
        : [],
      sector: company.Sector ? JSON.parse(company.Sector) : [],
      isActive: company.IsActive,
      createdAt: company.CreatedAt.toISOString(),
      updatedAt: company.UpdatedAt.toISOString(),
    }));

    res.status(200).json(companies);
  } catch (error) {
    console.error("Error fetching companies:", error);
    res.status(500).json({ message: "Server error while fetching companies" });
  }
});

// Get all companies with their FBR token status (Super Admin only) - MUST be before parameterized routes
app.get(
  "/api/companies/fbr-tokens",
  authenticateToken,
  requireRole(["SUPER_ADMIN"]),
  async (req, res) => {
    try {
      // Query the database for all companies and their FBR token status
      const request = new sql.Request();

      const result = await request.query(`
      SELECT 
        CompanyID, 
        Name, 
        NTNNumber,
        CASE 
          WHEN FBRToken IS NOT NULL AND LEN(FBRToken) > 0 THEN 1 
          ELSE 0 
        END as HasFBRToken,
        UpdatedAt
      FROM Companies 
      WHERE IsActive = 1
      ORDER BY Name
    `);

      // Format the response
      const companies = result.recordset.map((company) => ({
        id: company.CompanyID,
        name: company.Name,
        ntnNumber: company.NTNNumber,
        hasFbrToken: company.HasFBRToken === 1,
        lastUpdated: company.UpdatedAt ? company.UpdatedAt.toISOString() : null,
      }));

      res.status(200).json({
        success: true,
        data: companies,
      });
    } catch (error) {
      console.error("Error fetching companies FBR token status:", error);
      res.status(500).json({
        success: false,
        message: "Server error while fetching companies FBR token status",
      });
    }
  }
);

// Get single company by ID endpoint
app.get("/api/companies/:id", authenticateToken, async (req, res) => {
  const { id } = req.params;

  try {
    // Check if user has access to this company
    if (req.user.role !== "SUPER_ADMIN" && req.user.companyId !== id) {
      return res
        .status(403)
        .json({ message: "Access denied. Cannot access other company data." });
    }

    // Query the database for the specific company
    const request = new sql.Request();

    const result = await request.input("id", sql.UniqueIdentifier, id).query(`
        SELECT CompanyID, Name, NTNNumber, CNIC, BusinessNameForSalesInvoice, SalesInvoiceTemplate, Address, City, Province, 
               ContactPerson, ContactEmail, ContactPhone, BusinessActivity, Sector, IsActive, CreatedAt, UpdatedAt
        FROM Companies 
        WHERE CompanyID = @id AND IsActive = 1
      `);

    if (result.recordset.length === 0) {
      return res.status(404).json({ message: "Company not found" });
    }

    const company = result.recordset[0];
    const formattedCompany = {
      id: company.CompanyID.toString(),
      name: company.Name,
      ntnNumber: company.NTNNumber,
      cnic: company.CNIC,
      businessNameForSalesInvoice: company.BusinessNameForSalesInvoice,
      salesInvoiceTemplate: company.SalesInvoiceTemplate || "template1",
      address: company.Address,
      city: company.City,
      province: company.Province,
      contactPerson: company.ContactPerson,
      contactEmail: company.ContactEmail,
      contactPhone: company.ContactPhone,
      businessActivity: company.BusinessActivity
        ? JSON.parse(company.BusinessActivity)
        : [],
      sector: company.Sector ? JSON.parse(company.Sector) : [],
      isActive: company.IsActive,
      createdAt: company.CreatedAt.toISOString(),
      updatedAt: company.UpdatedAt.toISOString(),
    };

    res.status(200).json(formattedCompany);
  } catch (error) {
    console.error("Error fetching company:", error);
    res.status(500).json({ message: "Server error while fetching company" });
  }
});

// Create company endpoint
app.post("/api/companies", authenticateToken, async (req, res) => {
  // Check if user is super admin
  if (req.user.role !== "SUPER_ADMIN") {
    return res
      .status(403)
      .json({ message: "Access denied. Super Admin role required." });
  }

  const {
    name,
    ntnNumber,
    cnic,
    businessNameForSalesInvoice,
    salesInvoiceTemplate,
    address,
    city,
    province,
    contactPerson,
    contactEmail,
    contactPhone,
    businessActivity,
    sector,
  } = req.body;

  // Validate required fields
  if (
    !name ||
    !ntnNumber ||
    !address ||
    !city ||
    !province ||
    !contactPerson ||
    !contactEmail ||
    !contactPhone
  ) {
    return res.status(400).json({ message: "All fields are required" });
  }

  try {
    // Insert into the database
    const request = new sql.Request();

    const result = await request
      .input("name", sql.NVarChar(255), name)
      .input("ntnNumber", sql.NVarChar(50), ntnNumber)
      .input("cnic", sql.NVarChar(20), cnic)
      .input("businessNameForSalesInvoice", sql.NVarChar(255), businessNameForSalesInvoice)
      .input(
        "salesInvoiceTemplate",
        sql.NVarChar(50),
        salesInvoiceTemplate || "template1"
      )
      .input("address", sql.NVarChar(500), address)
      .input("city", sql.NVarChar(100), city)
      .input("province", sql.NVarChar(100), province)
      .input("contactPerson", sql.NVarChar(255), contactPerson)
      .input("contactEmail", sql.NVarChar(255), contactEmail)
      .input("contactPhone", sql.NVarChar(50), contactPhone)
      .input(
        "businessActivity",
        sql.NVarChar(sql.MAX),
        businessActivity ? JSON.stringify(businessActivity) : null
      )
      .input(
        "sector",
        sql.NVarChar(sql.MAX),
        sector ? JSON.stringify(sector) : null
      ).query(`
        INSERT INTO Companies (Name, NTNNumber, CNIC, BusinessNameForSalesInvoice, SalesInvoiceTemplate, Address, City, Province, ContactPerson, ContactEmail, ContactPhone, BusinessActivity, Sector, IsActive, CreatedAt, UpdatedAt)
        OUTPUT INSERTED.CompanyID, INSERTED.Name, INSERTED.NTNNumber, INSERTED.CNIC, INSERTED.BusinessNameForSalesInvoice, INSERTED.SalesInvoiceTemplate, INSERTED.Address, INSERTED.City, INSERTED.Province, 
               INSERTED.ContactPerson, INSERTED.ContactEmail, INSERTED.ContactPhone, INSERTED.BusinessActivity, INSERTED.Sector, INSERTED.IsActive, INSERTED.CreatedAt, INSERTED.UpdatedAt
        VALUES (@name, @ntnNumber, @cnic, @businessNameForSalesInvoice, @salesInvoiceTemplate, @address, @city, @province, @contactPerson, @contactEmail, @contactPhone, @businessActivity, @sector, 1, GETDATE(), GETDATE())
      `);

    const newCompany = result.recordset[0];
    const formattedCompany = {
      id: newCompany.CompanyID.toString(),
      name: newCompany.Name,
      ntnNumber: newCompany.NTNNumber,
      cnic: newCompany.CNIC,
      businessNameForSalesInvoice: newCompany.BusinessNameForSalesInvoice,
      salesInvoiceTemplate: newCompany.SalesInvoiceTemplate || "template1",
      address: newCompany.Address,
      city: newCompany.City,
      province: newCompany.Province,
      contactPerson: newCompany.ContactPerson,
      contactEmail: newCompany.ContactEmail,
      contactPhone: newCompany.ContactPhone,
      businessActivity: newCompany.BusinessActivity
        ? JSON.parse(newCompany.BusinessActivity)
        : [],
      sector: newCompany.Sector ? JSON.parse(newCompany.Sector) : [],
      isActive: newCompany.IsActive,
      createdAt: newCompany.CreatedAt.toISOString(),
      updatedAt: newCompany.UpdatedAt.toISOString(),
    };

    res.status(201).json(formattedCompany);
  } catch (error) {
    console.error("Error creating company:", error);
    res.status(500).json({ message: "Server error while creating company" });
  }
});

// Update company endpoint
app.put("/api/companies/:id", authenticateToken, async (req, res) => {
  // Check if user is super admin
  if (req.user.role !== "SUPER_ADMIN") {
    return res
      .status(403)
      .json({ message: "Access denied. Super Admin role required." });
  }

  const { id } = req.params;
  const {
    name,
    ntnNumber,
    cnic,
    businessNameForSalesInvoice,
    salesInvoiceTemplate,
    address,
    city,
    province,
    contactPerson,
    contactEmail,
    contactPhone,
    businessActivity,
    sector,
    isActive,
  } = req.body;

  // Validate required fields
  if (
    !name ||
    !ntnNumber ||
    !address ||
    !city ||
    !province ||
    !contactPerson ||
    !contactEmail ||
    !contactPhone
  ) {
    return res.status(400).json({ message: "All fields are required" });
  }

  try {
    // Update in the database
    const request = new sql.Request();

    const result = await request
      .input("id", sql.UniqueIdentifier, id)
      .input("name", sql.NVarChar(255), name)
      .input("ntnNumber", sql.NVarChar(50), ntnNumber)
      .input("cnic", sql.NVarChar(20), cnic)
      .input("businessNameForSalesInvoice", sql.NVarChar(255), businessNameForSalesInvoice)
      .input(
        "salesInvoiceTemplate",
        sql.NVarChar(50),
        salesInvoiceTemplate || "template1"
      )
      .input("address", sql.NVarChar(500), address)
      .input("city", sql.NVarChar(100), city)
      .input("province", sql.NVarChar(100), province)
      .input("contactPerson", sql.NVarChar(255), contactPerson)
      .input("contactEmail", sql.NVarChar(255), contactEmail)
      .input("contactPhone", sql.NVarChar(50), contactPhone)
      .input(
        "businessActivity",
        sql.NVarChar(sql.MAX),
        businessActivity ? JSON.stringify(businessActivity) : null
      )
      .input(
        "sector",
        sql.NVarChar(sql.MAX),
        sector ? JSON.stringify(sector) : null
      )
      .input("isActive", sql.Bit, isActive).query(`
        UPDATE Companies 
        SET Name = @name, NTNNumber = @ntnNumber, CNIC = @cnic, BusinessNameForSalesInvoice = @businessNameForSalesInvoice, SalesInvoiceTemplate = @salesInvoiceTemplate, Address = @address, City = @city, Province = @province,
            ContactPerson = @contactPerson, ContactEmail = @contactEmail, ContactPhone = @contactPhone,
            BusinessActivity = @businessActivity, Sector = @sector, IsActive = @isActive, UpdatedAt = GETDATE()
        OUTPUT INSERTED.CompanyID, INSERTED.Name, INSERTED.NTNNumber, INSERTED.CNIC, INSERTED.BusinessNameForSalesInvoice, INSERTED.SalesInvoiceTemplate, INSERTED.Address, INSERTED.City, INSERTED.Province,
               INSERTED.ContactPerson, INSERTED.ContactEmail, INSERTED.ContactPhone, INSERTED.BusinessActivity, INSERTED.Sector, INSERTED.IsActive, INSERTED.CreatedAt, INSERTED.UpdatedAt
        WHERE CompanyID = @id
      `);

    if (result.recordset.length === 0) {
      return res.status(404).json({ message: "Company not found" });
    }

    const updatedCompany = result.recordset[0];
    const formattedCompany = {
      id: updatedCompany.CompanyID.toString(),
      name: updatedCompany.Name,
      ntnNumber: updatedCompany.NTNNumber,
      cnic: updatedCompany.CNIC,
      businessNameForSalesInvoice: updatedCompany.BusinessNameForSalesInvoice,
      salesInvoiceTemplate: updatedCompany.SalesInvoiceTemplate || "template1",
      address: updatedCompany.Address,
      city: updatedCompany.City,
      province: updatedCompany.Province,
      contactPerson: updatedCompany.ContactPerson,
      contactEmail: updatedCompany.ContactEmail,
      contactPhone: updatedCompany.ContactPhone,
      businessActivity: updatedCompany.BusinessActivity
        ? JSON.parse(updatedCompany.BusinessActivity)
        : [],
      sector: updatedCompany.Sector ? JSON.parse(updatedCompany.Sector) : [],
      isActive: updatedCompany.IsActive,
      createdAt: updatedCompany.CreatedAt.toISOString(),
      updatedAt: updatedCompany.UpdatedAt.toISOString(),
    };

    res.status(200).json(formattedCompany);
  } catch (error) {
    console.error("Error updating company:", error);
    res.status(500).json({ message: "Server error while updating company" });
  }
});

// Delete company (Soft delete)
app.delete("/api/companies/:id", authenticateToken, async (req, res) => {
  // Check if user is super admin
  if (req.user.role !== "SUPER_ADMIN") {
    return res
      .status(403)
      .json({ message: "Access denied. Super Admin role required." });
  }

  const { id } = req.params;

  try {
    if (isDbConnected) {
      const request = new sql.Request();
      // Soft delete: set IsActive to 0
      const result = await request
        .input("id", sql.UniqueIdentifier, id)
        .input("updatedAt", sql.DateTime, new Date())
        .query(`
          UPDATE Companies 
          SET IsActive = 0, UpdatedAt = @updatedAt
          WHERE CompanyID = @id
        `);

      if (result.rowsAffected[0] === 0) {
        return res.status(404).json({ message: "Company not found" });
      }

      res.status(200).json({ message: "Company deleted successfully", id });
    } else {
       // Mock mode
       res.status(200).json({ message: "Company deleted successfully (mock)", id });
    }
  } catch (error) {
    console.error("Error deleting company:", error);
    res.status(500).json({ message: "Server error while deleting company" });
  }
});

// FBR Token Management Endpoints

// Get FBR token for a company
app.get(
  "/api/companies/:id/fbr-token",
  authenticateToken,
  requireCompanyAccess,
  async (req, res) => {
    const { id } = req.params;

    if (denyIfNotOwnCompany(req, res, id)) return;

    try {
      // Query the database for the company's FBR token
      const request = new sql.Request();

      const result = await request.input("id", sql.UniqueIdentifier, id).query(`
        SELECT FBRToken
        FROM Companies 
        WHERE CompanyID = @id AND IsActive = 1
      `);

      if (result.recordset.length === 0) {
        return res.status(404).json({ message: "Company not found" });
      }

      const company = result.recordset[0];

      res.status(200).json({
        success: true,
        data: {
          companyId: id,
          fbrToken: company.FBRToken || null,
        },
      });
    } catch (error) {
      console.error("Error fetching FBR token:", error);
      res.status(500).json({
        success: false,
        message: "Server error while fetching FBR token",
      });
    }
  }
);

// Set/Update FBR token for a company
app.put(
  "/api/companies/:id/fbr-token",
  authenticateToken,
  requireCompanyAccess,
  async (req, res) => {
    const { id } = req.params;
    const { fbrToken } = req.body;

    if (denyIfNotOwnCompany(req, res, id)) return;

    // Validate token
    if (
      !fbrToken ||
      typeof fbrToken !== "string" ||
      fbrToken.trim().length === 0
    ) {
      return res.status(400).json({
        success: false,
        message: "FBR token is required and must be a non-empty string",
      });
    }

    try {
      // Update the company's FBR token
      const request = new sql.Request();

      const result = await request
        .input("id", sql.UniqueIdentifier, id)
        .input("fbrToken", sql.NVarChar(500), fbrToken.trim())
        .input("updatedAt", sql.DateTime, new Date()).query(`
        UPDATE Companies 
        SET FBRToken = @fbrToken, UpdatedAt = @updatedAt
        WHERE CompanyID = @id AND IsActive = 1
      `);

      if (result.rowsAffected[0] === 0) {
        return res.status(404).json({
          success: false,
          message: "Company not found",
        });
      }

      res.status(200).json({
        success: true,
        message: "FBR token updated successfully",
        data: {
          companyId: id,
          fbrToken: fbrToken.trim(),
        },
      });
    } catch (error) {
      console.error("Error updating FBR token:", error);
      res.status(500).json({
        success: false,
        message: "Server error while updating FBR token",
      });
    }
  }
);

// Delete FBR token for a company
app.delete(
  "/api/companies/:id/fbr-token",
  authenticateToken,
  requireCompanyAccess,
  async (req, res) => {
    const { id } = req.params;

    if (denyIfNotOwnCompany(req, res, id)) return;

    try {
      // Clear the company's FBR token
      const request = new sql.Request();

      const result = await request
        .input("id", sql.UniqueIdentifier, id)
        .input("updatedAt", sql.DateTime, new Date()).query(`
        UPDATE Companies 
        SET FBRToken = NULL, UpdatedAt = @updatedAt
        WHERE CompanyID = @id AND IsActive = 1
      `);

      if (result.rowsAffected[0] === 0) {
        return res.status(404).json({
          success: false,
          message: "Company not found",
        });
      }

      res.status(200).json({
        success: true,
        message: "FBR token cleared successfully",
        data: {
          companyId: id,
          fbrToken: null,
        },
      });
    } catch (error) {
      console.error("Error clearing FBR token:", error);
      res.status(500).json({
        success: false,
        message: "Server error while clearing FBR token",
      });
    }
  }
);

// FBR Invoice submission endpoint
app.post("/api/fbr/invoice", authenticateToken, async (req, res) => {
  try {
    const invoiceData = req.body;

    // Validate required fields
    const requiredFields = [
      "invoiceType",
      "invoiceDate",
      "sellerNTNCNIC",
      "sellerBusinessName",
      "sellerProvince",
      "sellerAddress",
      "buyerNTNCNIC",
      "buyerBusinessName",
      "buyerProvince",
      "buyerAddress",
      "buyerRegistrationType",
      "invoiceRefNo",
      "scenarioId",
      "items",
    ];

    for (const field of requiredFields) {
      if (!invoiceData[field]) {
        return res.status(400).json({
          status: "01",
          message: `Missing required field: ${field}`,
          errors: [`${field} is required`],
        });
      }
    }

    // In a real app, you would call the actual FBR API
    // For demo, we'll return a mock success response
    res.status(200).json({
      status: "00",
      message: "Invoice submitted successfully",
      invoiceNumber: `INV-${Date.now().toString().substring(5)}`,
    });
  } catch (error) {
    console.error("Error submitting invoice to FBR:", error);
    res.status(500).json({
      status: "01",
      message: "Server error while submitting invoice",
      errors: [error.message],
    });
  }
});

// Inventory API Routes

// Get all inventory items
app.get("/api/inventory", authenticateToken, async (req, res) => {
  try {
    // For super admin, use company ID from header if provided, otherwise use user's company
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
      console.log(
        "Super admin requesting inventory for company ID:",
        companyId
      );
    }
    console.log(
      "Fetching inventory for company ID:",
      companyId,
      "User role:",
      req.user.role
    );

    const pool = await sql.connect(dbConfig);
    const result = await pool
      .request()
      .input("companyId", sql.UniqueIdentifier, companyId).query(`
        SELECT 
          InventoryID as id,
          ProductCode as productCode,
          ProductName as productName,
          Category as category,
          CurrentStock as currentStock,
          MinStock as minStock,
          UnitPrice as unitPrice,
          TotalValue as totalValue,
          UpdatedAt as lastUpdated
        FROM Inventory 
        WHERE CompanyID = @companyId AND IsActive = 1
        ORDER BY ProductName
      `);

    // Format the response to parse JSON fields
    const customers = result.recordset.map((customer) => ({
      ...customer,
      businessActivity: customer.BusinessActivity
        ? JSON.parse(customer.BusinessActivity)
        : [],
      sector: customer.Sector ? JSON.parse(customer.Sector) : [],
    }));

    res.json({
      success: true,
      data: customers,
    });
  } catch (error) {
    console.error("Error fetching inventory:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch inventory",
      error: error.message,
    });
  }
});

// Create new inventory item
app.post("/api/inventory", authenticateToken, async (req, res) => {
  const {
    productCode,
    productName,
    category,
    currentStock,
    minStock,
    unitPrice,
  } = req.body;

  // Validate required fields
  if (
    !productCode ||
    !productName ||
    !category ||
    currentStock === undefined ||
    minStock === undefined ||
    unitPrice === undefined
  ) {
    return res.status(400).json({
      success: false,
      message: "All fields are required",
    });
  }

  try {
    const pool = await sql.connect(dbConfig);
    const result = await pool
      .request()
      .input("companyId", sql.UniqueIdentifier, req.user.companyId)
      .input("productCode", sql.NVarChar(50), productCode)
      .input("productName", sql.NVarChar(255), productName)
      .input("category", sql.NVarChar(100), category)
      .input("currentStock", sql.Int, currentStock)
      .input("minStock", sql.Int, minStock)
      .input("unitPrice", sql.Decimal(18, 2), unitPrice).query(`
        INSERT INTO Inventory (CompanyID, ProductCode, ProductName, Category, CurrentStock, MinStock, UnitPrice)
        OUTPUT INSERTED.InventoryID as id, INSERTED.ProductCode as productCode, INSERTED.ProductName as productName,
               INSERTED.Category as category, INSERTED.CurrentStock as currentStock, INSERTED.MinStock as minStock,
               INSERTED.UnitPrice as unitPrice, INSERTED.TotalValue as totalValue, INSERTED.UpdatedAt as lastUpdated
        VALUES (@companyId, @productCode, @productName, @category, @currentStock, @minStock, @unitPrice)
      `);

    res.status(201).json({
      success: true,
      data: result.recordset[0],
      message: "Inventory item created successfully",
    });
  } catch (error) {
    console.error("Error creating inventory item:", error);
    if (error.number === 2627) {
      // Unique constraint violation
      res.status(400).json({
        success: false,
        message: "Product code already exists for this company",
      });
    } else {
      res.status(500).json({
        success: false,
        message: "Failed to create inventory item",
        error: error.message,
      });
    }
  }
});

// Update inventory item
app.put("/api/inventory/:id", authenticateToken, async (req, res) => {
  const { id } = req.params;
  const {
    productCode,
    productName,
    category,
    currentStock,
    minStock,
    unitPrice,
  } = req.body;

  // Validate required fields
  if (
    !productCode ||
    !productName ||
    !category ||
    currentStock === undefined ||
    minStock === undefined ||
    unitPrice === undefined
  ) {
    return res.status(400).json({
      success: false,
      message: "All fields are required",
    });
  }

  try {
    const pool = await sql.connect(dbConfig);
    const result = await pool
      .request()
      .input("inventoryId", sql.UniqueIdentifier, id)
      .input("companyId", sql.UniqueIdentifier, req.user.companyId)
      .input("productCode", sql.NVarChar(50), productCode)
      .input("productName", sql.NVarChar(255), productName)
      .input("category", sql.NVarChar(100), category)
      .input("currentStock", sql.Int, currentStock)
      .input("minStock", sql.Int, minStock)
      .input("unitPrice", sql.Decimal(18, 2), unitPrice).query(`
        UPDATE Inventory 
        SET ProductCode = @productCode,
            ProductName = @productName,
            Category = @category,
            CurrentStock = @currentStock,
            MinStock = @minStock,
            UnitPrice = @unitPrice,
            UpdatedAt = GETDATE()
        OUTPUT INSERTED.InventoryID as id, INSERTED.ProductCode as productCode, INSERTED.ProductName as productName,
               INSERTED.Category as category, INSERTED.CurrentStock as currentStock, INSERTED.MinStock as minStock,
               INSERTED.UnitPrice as unitPrice, INSERTED.TotalValue as totalValue, INSERTED.UpdatedAt as lastUpdated
        WHERE InventoryID = @inventoryId AND CompanyID = @companyId AND IsActive = 1
      `);

    if (result.recordset.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Inventory item not found",
      });
    }

    res.json({
      success: true,
      data: result.recordset[0],
      message: "Inventory item updated successfully",
    });
  } catch (error) {
    console.error("Error updating inventory item:", error);
    if (error.number === 2627) {
      // Unique constraint violation
      res.status(400).json({
        success: false,
        message: "Product code already exists for this company",
      });
    } else {
      res.status(500).json({
        success: false,
        message: "Failed to update inventory item",
        error: error.message,
      });
    }
  }
});

// Delete inventory item
app.delete("/api/inventory/:id", authenticateToken, async (req, res) => {
  const { id } = req.params;

  try {
    const pool = await sql.connect(dbConfig);
    const result = await pool
      .request()
      .input("inventoryId", sql.UniqueIdentifier, id)
      .input("companyId", sql.UniqueIdentifier, req.user.companyId).query(`
        UPDATE Inventory 
        SET IsActive = 0, UpdatedAt = GETDATE()
        WHERE InventoryID = @inventoryId AND CompanyID = @companyId AND IsActive = 1
      `);

    if (result.rowsAffected[0] === 0) {
      return res.status(404).json({
        success: false,
        message: "Inventory item not found",
      });
    }

    res.json({
      success: true,
      message: "Inventory item deleted successfully",
    });
  } catch (error) {
    console.error("Error deleting inventory item:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete inventory item",
      error: error.message,
    });
  }
});

// Items API Routes

// // Get all items
// app.get("/api/items", authenticateToken, async (req, res) => {
//   try {
//     console.log("=== ITEMS API DEBUG ===");
//     console.log("All headers:", Object.keys(req.headers));
//     console.log("X-Company-ID header:", req.headers["x-company-id"]);
//     console.log("User info:", {
//       role: req.user.role,
//       companyId: req.user.companyId,
//     });

//     // For super admin, use company ID from header if provided, otherwise use user's company
//     let companyId = req.user.companyId;
//     if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
//       console.log(
//         "Super admin requesting items for company ID:",
//         req.headers["x-company-id"]
//       );
//       companyId = req.headers["x-company-id"];
//     }

//     console.log(
//       "Final companyId to use:",
//       companyId,
//       "Type:",
//       typeof companyId
//     );
//     console.log("=== END ITEMS DEBUG ===");

//     if (isDbConnected) {
//       const pool = await sql.connect(dbConfig);
//       const result = await pool
//         .request()
//         .input("companyId", sql.UniqueIdentifier, companyId).query(`
//           SELECT 
//             ItemID as itemId,
//             HSCode as hsCode,
//             Description as description,
//             UnitPrice as unitPrice,
//             PurchaseTaxValue as purchaseTaxValue,
//             SalesTaxValue as salesTaxValue,
//             UoM as uom,
//             InitialStock as initialStock,
//             IsActive as isActive,
//             ItemCreateDate as itemCreateDate,
//             CompanyID as companyId,
//             (
//               SELECT ISNULL(SUM(pi.PurchaseQty), 0)
//               FROM PurchaseItems pi
//               JOIN Purchases p ON pi.PurchaseID = p.PurchaseID
//               WHERE pi.ItemID = CAST(Items.ItemID AS NVARCHAR(50)) AND p.CompanyID = @companyId AND p.Status = 'completed'
//             ) as totalPurchased,
//             (
//               SELECT ISNULL(SUM(ii.Quantity), 0)
//               FROM InvoiceItems ii
//               JOIN Invoices i ON ii.InvoiceID = i.InvoiceID
//               WHERE ii.HSCode = Items.HSCode AND ii.ProductDescription = CAST(Items.Description AS NVARCHAR(255)) AND i.CompanyID = @companyId
//             ) as totalSold
//           FROM Items 
//           WHERE CompanyID = @companyId
//           ORDER BY ItemCreateDate DESC
//         `);

//       const itemsWithCurrentStock = result.recordset.map(item => ({
//         ...item,
//         currentStock: (item.initialStock || 0) + (item.totalPurchased || 0) - (item.totalSold || 0)
//       }));

//       res.json({
//         success: true,
//         data: itemsWithCurrentStock,
//       });
//     } else {
//       // Mock data for demo
//       const mockItems = [
//         {
//           itemId: "1",
//           hsCode: "8471.30.00",
//           description: "Portable digital automatic data processing machines",
//           unitPrice: 1500.0,
//           purchaseTaxValue: 17.0,
//           salesTaxValue: 17.0,
//           uom: "PCS",
//           isActive: true,
//           itemCreateDate: new Date().toISOString(),
//           companyId: companyId,
//         },
//         {
//           itemId: "2",
//           hsCode: "8528.72.10",
//           description: "LCD monitors and displays",
//           unitPrice: 300.0,
//           purchaseTaxValue: 17.0,
//           salesTaxValue: 17.0,
//           uom: "PCS",
//           isActive: true,
//           itemCreateDate: new Date().toISOString(),
//           companyId: companyId,
//         },
//       ];

//       res.json({
//         success: true,
//         data: mockItems,
//       });
//     }
//   } catch (error) {
//     console.error("Error fetching items:", error);
//     res.status(500).json({
//       success: false,
//       message: "Failed to fetch items",
//       error: error.message,
//     });
//   }
// });

// Get all items
app.get("/api/items", authenticateToken, async (req, res) => {
  try {
    console.log("=== ITEMS API DEBUG ===");
    console.log("All headers:", Object.keys(req.headers));
    console.log("X-Company-ID header:", req.headers["x-company-id"]);
    console.log("User info:", {
      role: req.user.role,
      companyId: req.user.companyId,
    });
    // test remarks for github uploading

    // For super admin, use company ID from header if provided, otherwise use user's company
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      console.log(
        "Super admin requesting items for company ID:",
        req.headers["x-company-id"]
      );
      companyId = req.headers["x-company-id"];
    }

    console.log(
      "Final companyId to use:",
      companyId,
      "Type:",
      typeof companyId
    );
    console.log("=== END ITEMS DEBUG ===");

    if (isDbConnected) {
      const pool = await sql.connect(dbConfig);
      const result = await pool
        .request()
        .input("companyId", sql.UniqueIdentifier, companyId).query(`
          SELECT 
            ItemID as itemId,
            HSCode as hsCode,
            Description as description,
            UnitPrice as unitPrice,
            PurchaseTaxValue as purchaseTaxValue,
            SalesTaxValue as salesTaxValue,
            UoM as uom,
            InitialStock as initialStock,
            IsActive as isActive,
            ItemCreateDate as itemCreateDate,
            CompanyID as companyId,
            (
              SELECT ISNULL(SUM(pi.PurchaseQty), 0)
              FROM PurchaseItems pi
              JOIN Purchases p ON pi.PurchaseID = p.PurchaseID
              WHERE pi.ItemID = CAST(Items.ItemID AS NVARCHAR(50)) AND p.CompanyID = @companyId AND p.IsActive = 1 AND p.Status IN ('received', 'completed')
            ) as totalPurchased,
            (
              SELECT ISNULL(SUM(ii.Quantity), 0)
              FROM InvoiceItems ii
              JOIN Invoices i ON ii.InvoiceID = i.InvoiceID
              WHERE ii.HSCode = Items.HSCode AND ii.ProductDescription = CAST(Items.Description AS NVARCHAR(255)) AND i.CompanyID = @companyId
            ) as totalSold
          FROM Items 
          WHERE CompanyID = @companyId
          ORDER BY ItemCreateDate DESC
        `);

      const itemsWithCurrentStock = result.recordset.map(item => ({
        ...item,
        currentStock: (item.initialStock || 0) + (item.totalPurchased || 0) - (item.totalSold || 0)
      }));

      res.json({
        success: true,
        data: itemsWithCurrentStock,
      });
    } else {
      // Mock data for demo
      const mockItems = [
        {
          itemId: "1",
          hsCode: "8471.30.00",
          description: "Portable digital automatic data processing machines",
          unitPrice: 1500.0,
          purchaseTaxValue: 17.0,
          salesTaxValue: 17.0,
          uom: "PCS",
          isActive: true,
          itemCreateDate: new Date().toISOString(),
          companyId: companyId,
        },
        {
          itemId: "2",
          hsCode: "8528.72.10",
          description: "LCD monitors and displays",
          unitPrice: 300.0,
          purchaseTaxValue: 17.0,
          salesTaxValue: 17.0,
          uom: "PCS",
          isActive: true,
          itemCreateDate: new Date().toISOString(),
          companyId: companyId,
        },
      ];

      res.json({
        success: true,
        data: mockItems,
      });
    }
  } catch (error) {
    console.error("Error fetching items:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch items",
      error: error.message,
    });
  }
});

// Create new item
app.post("/api/items", authenticateToken, async (req, res) => {
  try {
      const {
      hsCode,
      description,
      unitPrice,
      purchaseTaxValue,
      salesTaxValue,
      uom,
      initialStock,
    } = req.body;

    // For super admin, use company ID from header if provided, otherwise use user's company
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
    }

    if (!hsCode || !description || unitPrice === undefined || !uom) {
      return res.status(400).json({
        success: false,
        message: "HSCode, description, unitPrice, and UoM are required",
      });
    }

    if (isDbConnected) {
      const pool = await sql.connect(dbConfig);

      const clash = await findDuplicateItem(pool, companyId, { hsCode, description });
      if (clash) {
        return res.status(409).json({
          success: false,
          message: describeDuplicate("item", `${clash.HSCode} - ${clash.Description}`),
        });
      }

      const result = await pool
        .request()
        .input("hsCode", sql.VarChar(50), hsCode)
        .input("description", sql.Text, description)
        .input("unitPrice", sql.Decimal(18, 2), unitPrice)
        .input("purchaseTaxValue", sql.Decimal(5, 2), purchaseTaxValue || 0)
        .input("salesTaxValue", sql.Decimal(5, 2), salesTaxValue || 0)
        .input("uom", sql.NVarChar(50), uom)
        .input("initialStock", sql.Decimal(18, 2), initialStock || 0)
        .input("companyId", sql.UniqueIdentifier, companyId)
        .input("createdBy", sql.UniqueIdentifier, req.user.userId).query(`
          INSERT INTO Items (HSCode, Description, UnitPrice, PurchaseTaxValue, SalesTaxValue, UoM, InitialStock, CompanyID, CreatedBy, ItemCreateDate, IsActive)
          OUTPUT INSERTED.ItemID, INSERTED.HSCode, INSERTED.Description, INSERTED.UnitPrice, 
                 INSERTED.PurchaseTaxValue, INSERTED.SalesTaxValue, INSERTED.UoM, INSERTED.InitialStock, INSERTED.IsActive, INSERTED.ItemCreateDate
          VALUES (@hsCode, @description, @unitPrice, @purchaseTaxValue, @salesTaxValue, @uom, @initialStock, @companyId, @createdBy, GETDATE(), 1)
        `);

      res.status(201).json({
        success: true,
        message: "Item created successfully",
        data: result.recordset[0],
      });
    } else {
      // Mock response for demo
      const newItem = {
        itemId: Date.now().toString(),
        hsCode,
        description,
        unitPrice,
        purchaseTaxValue: purchaseTaxValue || 0,
        salesTaxValue: salesTaxValue || 0,
        uom,
        isActive: true,
        itemCreateDate: new Date().toISOString(),
        companyId: companyId,
      };

      res.status(201).json({
        success: true,
        message: "Item created successfully",
        data: newItem,
      });
    }
  } catch (error) {
    console.error("Error creating item:", error);

    // Two requests passed the duplicate check at the same time and the unique
    // index caught the loser. Same answer as the pre-check, not a 500.
    if (isUniqueViolation(error)) {
      return res.status(409).json({
        success: false,
        message: describeDuplicate("item"),
      });
    }

    res.status(500).json({
      success: false,
      message: "Failed to create item",
      error: error.message,
    });
  }
});

// Update item
app.put("/api/items/:id", authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      hsCode,
      description,
      unitPrice,
      purchaseTaxValue,
      salesTaxValue,
      uom,
      initialStock,
    } = req.body;

    // For super admin, use company ID from header if provided, otherwise use user's company
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
    }

    if (!hsCode || !description || unitPrice === undefined) {
      return res.status(400).json({
        success: false,
        message: "HSCode, description, and unitPrice are required",
      });
    }

    if (isDbConnected) {
      const pool = await sql.connect(dbConfig);

      const clash = await findDuplicateOnUpdate(pool, "item", companyId, id, {
        hsCode,
        description,
      });
      if (clash) {
        return res.status(409).json({
          success: false,
          message: describeDuplicate("item", `${clash.HSCode} - ${clash.Description}`),
        });
      }

      const result = await pool
        .request()
        .input("itemId", sql.UniqueIdentifier, id)
        .input("hsCode", sql.VarChar(50), hsCode)
        .input("description", sql.Text, description)
        .input("unitPrice", sql.Decimal(18, 2), unitPrice)
        .input("purchaseTaxValue", sql.Decimal(5, 2), purchaseTaxValue || 0)
        .input("salesTaxValue", sql.Decimal(5, 2), salesTaxValue || 0)
        .input("uom", sql.NVarChar(50), uom)
        .input("initialStock", sql.Decimal(18, 2), initialStock || 0)
        .input("companyId", sql.UniqueIdentifier, companyId).query(`
          UPDATE Items 
          SET HSCode = @hsCode,
              Description = @description,
              UnitPrice = @unitPrice,
              PurchaseTaxValue = @purchaseTaxValue,
              SalesTaxValue = @salesTaxValue,
              UoM = @uom,
              InitialStock = @initialStock
          OUTPUT INSERTED.ItemID, INSERTED.HSCode, INSERTED.Description, INSERTED.UnitPrice,
                 INSERTED.PurchaseTaxValue, INSERTED.SalesTaxValue, INSERTED.UoM, INSERTED.InitialStock, INSERTED.IsActive, INSERTED.ItemCreateDate
          WHERE ItemID = @itemId AND CompanyID = @companyId
        `);

      if (result.recordset.length === 0) {
        return res.status(404).json({
          success: false,
          message: "Item not found or access denied",
        });
      }

      res.json({
        success: true,
        message: "Item updated successfully",
        data: result.recordset[0],
      });
    } else {
      // Mock response for demo
      const updatedItem = {
        itemId: id,
        hsCode,
        description,
        unitPrice,
        purchaseTaxValue: purchaseTaxValue || 0,
        salesTaxValue: salesTaxValue || 0,
        isActive: true,
        itemCreateDate: new Date().toISOString(),
        companyId: companyId,
      };

      res.json({
        success: true,
        message: "Item updated successfully",
        data: updatedItem,
      });
    }
  } catch (error) {
    console.error("Error updating item:", error);

    // Two requests passed the duplicate check at the same time and the unique
    // index caught the loser. Same answer as the pre-check, not a 500.
    if (isUniqueViolation(error)) {
      return res.status(409).json({
        success: false,
        message: describeDuplicate("item"),
      });
    }

    res.status(500).json({
      success: false,
      message: "Failed to update item",
      error: error.message,
    });
  }
});

// Delete item
app.delete("/api/items/:id", authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;

    // For super admin, use company ID from header if provided, otherwise use user's company
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
    }

    if (isDbConnected) {
      const pool = await sql.connect(dbConfig);

      // Checked before deleting, not left to a foreign key. Invoice lines match
      // items on HSCode plus ProductDescription and have no constraint at all,
      // so the database would happily remove an item three invoices depend on.
      const usage = await findItemUsage(pool, companyId, id);
      if (usage.length > 0) {
        return res.status(409).json({
          success: false,
          message: describeUsage("item", usage),
          usage,
        });
      }

      const result = await pool
        .request()
        .input("itemId", sql.UniqueIdentifier, id)
        .input("companyId", sql.UniqueIdentifier, companyId).query(`
          DELETE FROM Items 
          WHERE ItemID = @itemId AND CompanyID = @companyId
        `);

      if (result.rowsAffected[0] === 0) {
        return res.status(404).json({
          success: false,
          message: "Item not found or access denied",
        });
      }

      res.json({
        success: true,
        message: "Item deleted successfully",
      });
    } else {
      // Mock response for demo
      res.json({
        success: true,
        message: "Item deleted successfully",
      });
    }
  } catch (error) {
    console.error("Error deleting item:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete item",
      error: error.message,
    });
  }
});

// Purchases API Routes

// Get all purchases
app.get("/api/purchases", authenticateToken, async (req, res) => {
  try {
    // For super admin, use company ID from header if provided, otherwise use user's company
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
      console.log(
        "Super admin requesting purchases for company ID:",
        companyId
      );
    }
    console.log(
      "Fetching purchases for company ID:",
      companyId,
      "User role:",
      req.user.role
    );

    const pool = await sql.connect(dbConfig);
    const result = await pool
      .request()
      .input("companyId", sql.UniqueIdentifier, companyId).query(`
        SELECT 
          p.PurchaseID as id,
          p.PONumber as poNumber,
          p.PODate as poDate,
          p.CRNumber as crNumber,
          p.Date as date,
          p.VendorID as vendorId,
          p.VendorName as vendorName,
          p.TotalAmount as totalAmount,
          p.Status as status,
          p.CreatedAt as createdAt,
          items.Items
        FROM Purchases p
        OUTER APPLY (
          SELECT 
            ItemID as itemId,
            ItemName as itemName,
            PurchasePrice as purchasePrice,
            PurchaseQty as purchaseQty,
            TotalAmount as totalAmount
          FROM PurchaseItems pi
          WHERE pi.PurchaseID = p.PurchaseID
          FOR JSON PATH
        ) AS items(Items)
        WHERE p.CompanyID = @companyId AND p.IsActive = 1
        ORDER BY p.CreatedAt DESC
      `);

    const purchases = result.recordset.map((purchase) => ({
      ...purchase,
      items: purchase.Items ? JSON.parse(purchase.Items) : [],
    }));

    res.json({
      success: true,
      data: purchases,
    });
  } catch (error) {
    console.error("Error fetching purchases:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch purchases",
      error: error.message,
    });
  }
});

// Create new purchase
app.post("/api/purchases", authenticateToken, async (req, res) => {
  const {
    poNumber,
    poDate,
    crNumber,
    date,
    vendorId,
    vendorName,
    items,
    totalAmount,
    status,
  } = req.body;

  console.log("=== PURCHASE CREATION DEBUG ===");
  console.log("Request body:", JSON.stringify(req.body, null, 2));
  console.log("vendorId:", vendorId);
  console.log("vendorName:", vendorName);
  console.log("================================");

  // For super admin, use company ID from header if provided, otherwise use user's company
  let companyId = req.user.companyId;
  if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
    companyId = req.headers["x-company-id"];
  }

  const transaction = new sql.Transaction();

  try {
    await transaction.begin();

    // Insert purchase
    const purchaseResult = await transaction
      .request()
      .input("companyId", sql.UniqueIdentifier, companyId)
      .input("poNumber", sql.NVarChar, poNumber)
      .input("poDate", sql.Date, poDate)
      .input("crNumber", sql.NVarChar, crNumber)
      .input("date", sql.Date, date)
      .input("vendorId", sql.UniqueIdentifier, vendorId)
      .input("vendorName", sql.NVarChar, vendorName)
      .input("totalAmount", sql.Decimal(18, 2), totalAmount)
      .input("status", sql.NVarChar, status || "pending")
      .input("createdBy", sql.UniqueIdentifier, req.user.userId).query(`
        INSERT INTO Purchases (
          CompanyID, PONumber, PODate, CRNumber, Date, VendorID, VendorName, TotalAmount, Status, CreatedBy
        )
        OUTPUT INSERTED.PurchaseID
        VALUES (
          @companyId, @poNumber, @poDate, @crNumber, @date, @vendorId, @vendorName, @totalAmount, @status, @createdBy
        )
      `);

    const purchaseId = purchaseResult.recordset[0].PurchaseID;

    // Insert purchase items
    for (const item of items) {
      await transaction
        .request()
        .input("purchaseId", sql.UniqueIdentifier, purchaseId)
        .input("itemId", sql.UniqueIdentifier, item.itemId)
        .input("itemName", sql.NVarChar, item.itemName)
        .input("purchasePrice", sql.Decimal(18, 2), item.purchasePrice)
        .input("purchaseQty", sql.Int, item.purchaseQty)
        .input("totalAmount", sql.Decimal(18, 2), item.totalAmount).query(`
          INSERT INTO PurchaseItems (
            PurchaseID, ItemID, ItemName, PurchasePrice, PurchaseQty, TotalAmount
          )
          VALUES (
            @purchaseId, @itemId, @itemName, @purchasePrice, @purchaseQty, @totalAmount
          )
        `);
    }

    await transaction.commit();

    res.status(201).json({
      success: true,
      message: "Purchase created successfully",
      data: { id: purchaseId },
    });
  } catch (error) {
    await transaction.rollback();
    console.error("Error creating purchase:", error);
    res.status(500).json({
      success: false,
      message: "Failed to create purchase",
      error: error.message,
    });
  }
});

// Update purchase
app.put("/api/purchases/:id", authenticateToken, async (req, res) => {
  const { id } = req.params;
  const {
    poNumber,
    poDate,
    crNumber,
    date,
    vendorId,
    vendorName,
    items,
    totalAmount,
    status,
  } = req.body;

  // For super admin, use company ID from header if provided, otherwise use user's company
  let companyId = req.user.companyId;
  if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
    companyId = req.headers["x-company-id"];
  }

  const transaction = new sql.Transaction();

  try {
    await transaction.begin();

    // Update purchase
    const purchaseResult = await transaction
      .request()
      .input("purchaseId", sql.UniqueIdentifier, id)
      .input("companyId", sql.UniqueIdentifier, companyId)
      .input("poNumber", sql.NVarChar, poNumber)
      .input("poDate", sql.Date, poDate)
      .input("crNumber", sql.NVarChar, crNumber)
      .input("date", sql.Date, date)
      .input("vendorId", sql.UniqueIdentifier, vendorId)
      .input("vendorName", sql.NVarChar, vendorName)
      .input("totalAmount", sql.Decimal(18, 2), totalAmount)
      .input("status", sql.NVarChar, status).query(`
        UPDATE Purchases SET
          PONumber = @poNumber,
          PODate = @poDate,
          CRNumber = @crNumber,
          Date = @date,
          VendorID = @vendorId,
          VendorName = @vendorName,
          TotalAmount = @totalAmount,
          Status = @status,
          UpdatedAt = GETDATE()
        WHERE PurchaseID = @purchaseId AND CompanyID = @companyId AND IsActive = 1
      `);

    if (purchaseResult.rowsAffected[0] === 0) {
      await transaction.rollback();
      return res.status(404).json({
        success: false,
        message: "Purchase not found",
      });
    }

    // Delete existing purchase items
    await transaction
      .request()
      .input("purchaseId", sql.UniqueIdentifier, id)
      .query("DELETE FROM PurchaseItems WHERE PurchaseID = @purchaseId");

    // Insert updated purchase items
    for (const item of items) {
      await transaction
        .request()
        .input("purchaseId", sql.UniqueIdentifier, id)
        .input("itemId", sql.UniqueIdentifier, item.itemId)
        .input("itemName", sql.NVarChar, item.itemName)
        .input("purchasePrice", sql.Decimal(18, 2), item.purchasePrice)
        .input("purchaseQty", sql.Int, item.purchaseQty)
        .input("totalAmount", sql.Decimal(18, 2), item.totalAmount).query(`
          INSERT INTO PurchaseItems (
            PurchaseID, ItemID, ItemName, PurchasePrice, PurchaseQty, TotalAmount
          )
          VALUES (
            @purchaseId, @itemId, @itemName, @purchasePrice, @purchaseQty, @totalAmount
          )
        `);
    }

    await transaction.commit();

    res.json({
      success: true,
      message: "Purchase updated successfully",
    });
  } catch (error) {
    await transaction.rollback();
    console.error("Error updating purchase:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update purchase",
      error: error.message,
    });
  }
});

// Delete purchase
app.delete("/api/purchases/:id", authenticateToken, async (req, res) => {
  const { id } = req.params;

  // For super admin, use company ID from header if provided, otherwise use user's company
  let companyId = req.user.companyId;
  if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
    companyId = req.headers["x-company-id"];
  }

  try {
    const pool = await sql.connect(dbConfig);
    const result = await pool
      .request()
      .input("purchaseId", sql.UniqueIdentifier, id)
      .input("companyId", sql.UniqueIdentifier, companyId).query(`
        UPDATE Purchases 
        SET IsActive = 0, UpdatedAt = GETDATE()
        WHERE PurchaseID = @purchaseId AND CompanyID = @companyId AND IsActive = 1
      `);

    if (result.rowsAffected[0] === 0) {
      return res.status(404).json({
        success: false,
        message: "Purchase not found",
      });
    }

    res.json({
      success: true,
      message: "Purchase deleted successfully",
    });
  } catch (error) {
    console.error("Error deleting purchase:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete purchase",
      error: error.message,
    });
  }
});

// Get purchase by ID
app.get("/api/purchases/:id", authenticateToken, async (req, res) => {
  const { id } = req.params;

  // For super admin, use company ID from header if provided, otherwise use user's company
  let companyId = req.user.companyId;
  if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
    companyId = req.headers["x-company-id"];
  }

  try {
    const pool = await sql.connect(dbConfig);
    const result = await pool
      .request()
      .input("purchaseId", sql.UniqueIdentifier, id)
      .input("companyId", sql.UniqueIdentifier, companyId).query(`
        SELECT 
          p.PurchaseID as id,
          p.PONumber as poNumber,
          p.PODate as poDate,
          p.VendorID as vendorId,
          p.VendorName as vendorName,
          p.TotalAmount as totalAmount,
          p.Status as status,
          p.CreatedAt as createdAt,
          items.Items
        FROM Purchases p
        OUTER APPLY (
          SELECT 
            ItemID as itemId,
            ItemName as itemName,
            PurchasePrice as purchasePrice,
            PurchaseQty as purchaseQty,
            TotalAmount as totalAmount
          FROM PurchaseItems pi
          WHERE pi.PurchaseID = p.PurchaseID
          FOR JSON PATH
        ) AS items(Items)
        WHERE p.PurchaseID = @purchaseId AND p.CompanyID = @companyId AND p.IsActive = 1
      `);

    if (result.recordset.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Purchase not found",
      });
    }

    const purchase = {
      ...result.recordset[0],
      items: result.recordset[0].Items
        ? JSON.parse(result.recordset[0].Items)
        : [],
    };

    res.json({
      success: true,
      data: purchase,
    });
  } catch (error) {
    console.error("Error fetching purchase:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch purchase",
      error: error.message,
    });
  }
});

// Customer API Routes

// Get all customers
app.get("/api/customers", authenticateToken, async (req, res) => {
  try {
    // For super admin, use company ID from header if provided, otherwise use user's company
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
      console.log(
        "Super admin requesting customers for company ID:",
        companyId
      );
    }
    console.log(
      "Fetching customers for company ID:",
      companyId,
      "User role:",
      req.user.role
    );

    const pool = await sql.connect(dbConfig);
    const result = await pool
      .request()
      .input("companyId", sql.UniqueIdentifier, companyId).query(`
        SELECT 
          CustomerID as id,
          Buyer_NTNCNIC as buyerNTNCNIC,
          Buyer_NIC as buyerNIC,
          Buyer_NTN as buyerNTN,
          Buyer_Business_Name as buyerBusinessName,
          Buyer_Province as buyerProvince,
          Buyer_Address as buyerAddress,
          Buyer_RegistrationType as buyerRegistrationType,
          Buyer_RegistrationNo as buyerRegistrationNo,
          Buyer_Email as buyerEmail,
          Buyer_Cellphone as buyerCellphone,
          ContactPersonName as contactPersonName,
          BusinessActivity as businessActivityJson,
          Sector as sectorJson,
          IsActive as isActive,
          CreatedAt as createdAt,
          UpdatedAt as updatedAt
        FROM Customers 
        WHERE CompanyID = @companyId AND IsActive = 1
        ORDER BY CreatedAt DESC
      `);

    const formattedCustomers = result.recordset.map((customer) => ({
      ...customer,
      businessActivity: customer.businessActivityJson
        ? JSON.parse(customer.businessActivityJson)
        : [],
      sector: customer.sectorJson ? JSON.parse(customer.sectorJson) : [],
    }));

    res.json({
      success: true,
      data: formattedCustomers,
    });
  } catch (error) {
    console.error("Error fetching customers:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch customers",
      error: error.message,
    });
  }
});

// Create new customer
app.post("/api/customers", authenticateToken, async (req, res) => {
  try {
    const {
      buyerNTNCNIC,
      buyerNIC,
      buyerNTN,
      buyerBusinessName,
      buyerProvince,
      buyerAddress,
      buyerRegistrationType,
      buyerRegistrationNo,
      buyerEmail,
      buyerCellphone,
      contactPersonName,
      businessActivity,
      sector,
    } = req.body;

    if (
      !buyerNTNCNIC ||
      !buyerBusinessName ||
      !buyerProvince ||
      !buyerAddress ||
      !buyerRegistrationType
    ) {
      return res.status(400).json({
        success: false,
        message: "Required customer fields are missing",
      });
    }

    const pool = await sql.connect(dbConfig);

    const clash = await findDuplicateCustomer(pool, req.user.companyId, {
      buyerNTNCNIC,
    });
    if (clash) {
      return res.status(409).json({
        success: false,
        message: describeDuplicate(
          "customer",
          `${clash.Buyer_Business_Name} (${clash.Buyer_NTNCNIC})`
        ),
      });
    }

    const result = await pool
      .request()
      .input("companyId", sql.UniqueIdentifier, req.user.companyId)
      .input("buyerNTNCNIC", sql.NVarChar(20), buyerNTNCNIC)
      .input("buyerNIC", sql.NVarChar(20), buyerNIC || null)
      .input("buyerNTN", sql.NVarChar(50), buyerNTN || null)
      .input("buyerBusinessName", sql.NVarChar(100), buyerBusinessName)
      .input("buyerProvince", sql.NVarChar(50), buyerProvince)
      .input("buyerAddress", sql.NVarChar(255), buyerAddress)
      .input("buyerRegistrationType", sql.NVarChar(20), buyerRegistrationType)
      .input(
        "buyerRegistrationNo",
        sql.NVarChar(50),
        buyerRegistrationNo || null
      )
      .input("buyerEmail", sql.NVarChar(100), buyerEmail || null)
      .input("buyerCellphone", sql.NVarChar(20), buyerCellphone || null)
      .input("contactPersonName", sql.NVarChar(255), contactPersonName || null)
      .input(
        "businessActivity",
        sql.NVarChar(sql.MAX),
        businessActivity ? JSON.stringify(businessActivity) : null
      )
      .input(
        "sector",
        sql.NVarChar(sql.MAX),
        sector ? JSON.stringify(sector) : null
      ).query(`
        INSERT INTO Customers (CompanyID, Buyer_NTNCNIC, Buyer_NIC, Buyer_NTN, Buyer_Business_Name, Buyer_Province, Buyer_Address, Buyer_RegistrationType, Buyer_RegistrationNo, Buyer_Email, Buyer_Cellphone, ContactPersonName, BusinessActivity, Sector)
        OUTPUT INSERTED.CustomerID as id, INSERTED.Buyer_NTNCNIC as buyerNTNCNIC, INSERTED.Buyer_NIC as buyerNIC, INSERTED.Buyer_NTN as buyerNTN, INSERTED.Buyer_Business_Name as buyerBusinessName, INSERTED.Buyer_Province as buyerProvince, INSERTED.Buyer_Address as buyerAddress, INSERTED.Buyer_RegistrationType as buyerRegistrationType, INSERTED.Buyer_RegistrationNo as buyerRegistrationNo, INSERTED.Buyer_Email as buyerEmail, INSERTED.Buyer_Cellphone as buyerCellphone, INSERTED.ContactPersonName as contactPersonName, INSERTED.BusinessActivity as businessActivityJson, INSERTED.Sector as sectorJson, INSERTED.IsActive as isActive, INSERTED.CreatedAt as createdAt, INSERTED.UpdatedAt as updatedAt
        VALUES (@companyId, @buyerNTNCNIC, @buyerNIC, @buyerNTN, @buyerBusinessName, @buyerProvince, @buyerAddress, @buyerRegistrationType, @buyerRegistrationNo, @buyerEmail, @buyerCellphone, @contactPersonName, @businessActivity, @sector)
      `);

    const newCustomer = result.recordset[0];
    const formattedCustomer = {
      ...newCustomer,
      businessActivity: newCustomer.businessActivityJson
        ? JSON.parse(newCustomer.businessActivityJson)
        : [],
      sector: newCustomer.sectorJson ? JSON.parse(newCustomer.sectorJson) : [],
    };

    res.status(201).json({
      success: true,
      message: "Customer created successfully",
      data: formattedCustomer,
    });
  } catch (error) {
    console.error("Error creating customer:", error);

    // Two requests passed the duplicate check at the same time and the unique
    // index caught the loser. Same answer as the pre-check, not a 500.
    if (isUniqueViolation(error)) {
      return res.status(409).json({
        success: false,
        message: describeDuplicate("customer"),
      });
    }

    res.status(500).json({
      success: false,
      message: "Failed to create customer",
      error: error.message,
    });
  }
});

// Update customer
app.put("/api/customers/:id", authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      buyerNTNCNIC,
      buyerNIC,
      buyerNTN,
      buyerBusinessName,
      buyerProvince,
      buyerAddress,
      buyerRegistrationType,
      buyerRegistrationNo,
      buyerEmail,
      buyerCellphone,
      contactPersonName,
      businessActivity,
      sector,
    } = req.body;

    if (
      !buyerNTNCNIC ||
      !buyerBusinessName ||
      !buyerProvince ||
      !buyerAddress ||
      !buyerRegistrationType
    ) {
      return res.status(400).json({
        success: false,
        message: "Required customer fields are missing",
      });
    }

    const pool = await sql.connect(dbConfig);

    const clash = await findDuplicateOnUpdate(
      pool,
      "customer",
      req.user.companyId,
      id,
      { buyerNTNCNIC }
    );
    if (clash) {
      return res.status(409).json({
        success: false,
        message: describeDuplicate(
          "customer",
          `${clash.Buyer_Business_Name} (${clash.Buyer_NTNCNIC})`
        ),
      });
    }

    const result = await pool
      .request()
      .input("customerId", sql.UniqueIdentifier, id)
      .input("companyId", sql.UniqueIdentifier, req.user.companyId)
      .input("buyerNTNCNIC", sql.NVarChar(20), buyerNTNCNIC)
      .input("buyerNIC", sql.NVarChar(20), buyerNIC || null)
      .input("buyerNTN", sql.NVarChar(50), buyerNTN || null)
      .input("buyerBusinessName", sql.NVarChar(100), buyerBusinessName)
      .input("buyerProvince", sql.NVarChar(50), buyerProvince)
      .input("buyerAddress", sql.NVarChar(255), buyerAddress)
      .input("buyerRegistrationType", sql.NVarChar(20), buyerRegistrationType)
      .input(
        "buyerRegistrationNo",
        sql.NVarChar(50),
        buyerRegistrationNo || null
      )
      .input("buyerEmail", sql.NVarChar(100), buyerEmail || null)
      .input("buyerCellphone", sql.NVarChar(20), buyerCellphone || null)
      .input("contactPersonName", sql.NVarChar(255), contactPersonName || null)
      .input(
        "businessActivity",
        sql.NVarChar(sql.MAX),
        businessActivity ? JSON.stringify(businessActivity) : null
      )
      .input(
        "sector",
        sql.NVarChar(sql.MAX),
        sector ? JSON.stringify(sector) : null
      ).query(`
        UPDATE Customers 
        SET 
          Buyer_NTNCNIC = @buyerNTNCNIC,
          Buyer_NIC = @buyerNIC,
          Buyer_NTN = @buyerNTN,
          Buyer_Business_Name = @buyerBusinessName,
          Buyer_Province = @buyerProvince,
          Buyer_Address = @buyerAddress,
          Buyer_RegistrationType = @buyerRegistrationType,
          Buyer_RegistrationNo = @buyerRegistrationNo,
          Buyer_Email = @buyerEmail,
          Buyer_Cellphone = @buyerCellphone,
          ContactPersonName = @contactPersonName,
          BusinessActivity = @businessActivity,
          Sector = @sector,
          UpdatedAt = GETDATE()
        OUTPUT INSERTED.CustomerID as id, INSERTED.Buyer_NTNCNIC as buyerNTNCNIC, INSERTED.Buyer_NIC as buyerNIC, INSERTED.Buyer_NTN as buyerNTN, INSERTED.Buyer_Business_Name as buyerBusinessName, INSERTED.Buyer_Province as buyerProvince, INSERTED.Buyer_Address as buyerAddress, INSERTED.Buyer_RegistrationType as buyerRegistrationType, INSERTED.Buyer_RegistrationNo as buyerRegistrationNo, INSERTED.Buyer_Email as buyerEmail, INSERTED.Buyer_Cellphone as buyerCellphone, INSERTED.ContactPersonName as contactPersonName, INSERTED.BusinessActivity as businessActivityJson, INSERTED.Sector as sectorJson, INSERTED.IsActive as isActive, INSERTED.CreatedAt as createdAt, INSERTED.UpdatedAt as updatedAt
        WHERE CustomerID = @customerId AND CompanyID = @companyId
      `);

    if (result.recordset.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Customer not found",
      });
    }

    const updatedCustomer = result.recordset[0];
    const formattedCustomer = {
      ...updatedCustomer,
      businessActivity: updatedCustomer.businessActivityJson
        ? JSON.parse(updatedCustomer.businessActivityJson)
        : [],
      sector: updatedCustomer.sectorJson ? JSON.parse(updatedCustomer.sectorJson) : [],
    };

    res.json({
      success: true,
      message: "Customer updated successfully",
      data: formattedCustomer,
    });
  } catch (error) {
    console.error("Error updating customer:", error);

    // Two requests passed the duplicate check at the same time and the unique
    // index caught the loser. Same answer as the pre-check, not a 500.
    if (isUniqueViolation(error)) {
      return res.status(409).json({
        success: false,
        message: describeDuplicate("customer"),
      });
    }

    res.status(500).json({
      success: false,
      message: "Failed to update customer",
      error: error.message,
    });
  }
});

// Delete customer
app.delete("/api/customers/:id", authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;

    const pool = await sql.connect(dbConfig);

    const usage = await findCustomerUsage(pool, req.user.companyId, id);
    if (usage.length > 0) {
      return res.status(409).json({
        success: false,
        message: describeUsage("customer", usage),
        usage,
      });
    }

    const result = await pool
      .request()
      .input("customerId", sql.UniqueIdentifier, id)
      .input("companyId", sql.UniqueIdentifier, req.user.companyId).query(`
        UPDATE Customers 
        SET IsActive = 0, UpdatedAt = GETDATE()
        WHERE CustomerID = @customerId AND CompanyID = @companyId
      `);

    if (result.rowsAffected[0] === 0) {
      return res.status(404).json({
        success: false,
        message: "Customer not found",
      });
    }

    res.json({
      success: true,
      message: "Customer deleted successfully",
    });
  } catch (error) {
    console.error("Error deleting customer:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete customer",
      error: error.message,
    });
  }
});

// Vendor API Routes

// Helper function to validate GUID format
function isValidGuid(guid) {
  if (!guid || typeof guid !== "string") return false;
  const guidRegex =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  return guidRegex.test(guid);
}

// Get all vendors
app.get("/api/vendors", authenticateToken, async (req, res) => {
  try {
    // Debug logging for headers and user info
    console.log("=== VENDORS API DEBUG ===");
    console.log("All headers:", Object.keys(req.headers));
    console.log("X-Company-ID header:", req.headers["x-company-id"]);
    console.log("User info:", {
      role: req.user.role,
      companyId: req.user.companyId,
    });

    // For super admin, use company ID from header if provided, otherwise use user's company
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
      console.log("Super admin requesting vendors for company ID:", companyId);
    }
    console.log(
      "Final companyId to use:",
      companyId,
      "Type:",
      typeof companyId
    );

    // Validate GUID format
    if (!isValidGuid(companyId)) {
      console.log("Invalid GUID format:", companyId);
      return res.status(400).json({
        success: false,
        message: "Invalid company ID format. Must be a valid GUID.",
      });
    }

    console.log("=== END VENDORS DEBUG ===");

    const pool = await sql.connect(dbConfig);
    const result = await pool
      .request()
      .input("companyId", sql.UniqueIdentifier, companyId).query(`
        SELECT 
          VendorID as vendorId,
          CompanyID as companyId,
          VendorName as vendorName,
          VendorNTN as vendorNTN,
          VendorCNIC as vendorCNIC,
          ContactPersonName as contactPersonName,
          VendorAddress as vendorAddress,
          VendorPhone as vendorPhone,
          VendorEmail as vendorEmail,
          BusinessActivity,
          Sector,
          IsActive as isActive,
          CreatedAt as createdAt,
          UpdatedAt as updatedAt
        FROM Vendors 
        WHERE CompanyID = @companyId AND IsActive = 1
        ORDER BY CreatedAt DESC
      `);

    res.json({
      success: true,
      data: result.recordset,
    });
  } catch (error) {
    console.error("Error fetching vendors:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch vendors",
      error: error.message,
    });
  }
});

// Create new vendor
app.post("/api/vendors", authenticateToken, async (req, res) => {
  try {
    const {
      vendorName,
      vendorNTN,
      vendorCNIC,
      contactPersonName,
      vendorAddress,
      vendorPhone,
      vendorEmail,
      businessActivity,
      sector,
    } = req.body;

    if (
      !vendorName ||
      !vendorNTN ||
      !vendorAddress ||
      !vendorPhone ||
      !vendorEmail
    ) {
      return res.status(400).json({
        success: false,
        message: "Required vendor fields are missing",
      });
    }

    // For super admin, use company ID from header if provided, otherwise use user's company
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
    }

    // Validate GUID format for companyId
    if (companyId && !isValidGuid(companyId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid company ID format",
      });
    }

    const pool = await sql.connect(dbConfig);

    const clash = await findDuplicateVendor(pool, companyId, { vendorNTN });
    if (clash) {
      return res.status(409).json({
        success: false,
        message: describeDuplicate(
          "vendor",
          `${clash.VendorName} (${clash.VendorNTN})`
        ),
      });
    }

    const result = await pool
      .request()
      .input("companyId", sql.UniqueIdentifier, companyId)
      .input("vendorName", sql.NVarChar(255), vendorName)
      .input("vendorNTN", sql.NVarChar(50), vendorNTN)
      .input("vendorCNIC", sql.NVarChar(15), vendorCNIC || null)
      .input("contactPersonName", sql.NVarChar(255), contactPersonName || null)
      .input("vendorAddress", sql.NVarChar(500), vendorAddress)
      .input("vendorPhone", sql.NVarChar(20), vendorPhone)
      .input("vendorEmail", sql.NVarChar(255), vendorEmail)
      .input("createdBy", sql.UniqueIdentifier, req.user.userId)
      .input(
        "businessActivity",
        sql.NVarChar(sql.MAX),
        businessActivity ? JSON.stringify(businessActivity) : null
      )
      .input(
        "sector",
        sql.NVarChar(sql.MAX),
        sector ? JSON.stringify(sector) : null
      ).query(`
        INSERT INTO Vendors (
          CompanyID, VendorName, VendorNTN, VendorCNIC, ContactPersonName, VendorAddress, VendorPhone, VendorEmail, BusinessActivity, Sector, CreatedBy
        )
        OUTPUT INSERTED.VendorID
        VALUES (
          @companyId, @vendorName, @vendorNTN, @vendorCNIC, @contactPersonName, @vendorAddress, @vendorPhone, @vendorEmail, @businessActivity, @sector, @createdBy
        )
      `);

    res.status(201).json({
      success: true,
      message: "Vendor created successfully",
      data: { id: result.recordset[0].VendorID },
    });
  } catch (error) {
    console.error("Error creating vendor:", error);

    // Two requests passed the duplicate check at the same time and the unique
    // index caught the loser. Same answer as the pre-check, not a 500.
    if (isUniqueViolation(error)) {
      return res.status(409).json({
        success: false,
        message: describeDuplicate("vendor"),
      });
    }

    res.status(500).json({
      success: false,
      message: "Failed to create vendor",
      error: error.message,
    });
  }
});

// Update vendor
app.put("/api/vendors/:id", authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      vendorName,
      vendorNTN,
      vendorCNIC,
      contactPersonName,
      vendorAddress,
      vendorPhone,
      vendorEmail,
      businessActivity,
      sector,
    } = req.body;

    if (
      !vendorName ||
      !vendorNTN ||
      !vendorAddress ||
      !vendorPhone ||
      !vendorEmail
    ) {
      return res.status(400).json({
        success: false,
        message: "Required vendor fields are missing",
      });
    }

    // For super admin, use company ID from header if provided, otherwise use user's company
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
    }

    const pool = await sql.connect(dbConfig);

    const clash = await findDuplicateOnUpdate(pool, "vendor", companyId, id, {
      vendorNTN,
    });
    if (clash) {
      return res.status(409).json({
        success: false,
        message: describeDuplicate(
          "vendor",
          `${clash.VendorName} (${clash.VendorNTN})`
        ),
      });
    }

    const result = await pool
      .request()
      .input("vendorId", sql.UniqueIdentifier, id)
      .input("companyId", sql.UniqueIdentifier, companyId)
      .input("vendorName", sql.NVarChar(255), vendorName)
      .input("vendorNTN", sql.NVarChar(50), vendorNTN)
      .input("vendorCNIC", sql.NVarChar(15), vendorCNIC || null)
      .input("contactPersonName", sql.NVarChar(255), contactPersonName || null)
      .input("vendorAddress", sql.NVarChar(500), vendorAddress)
      .input("vendorPhone", sql.NVarChar(20), vendorPhone)
      .input("vendorEmail", sql.NVarChar(255), vendorEmail)
      .input(
        "businessActivity",
        sql.NVarChar(sql.MAX),
        businessActivity ? JSON.stringify(businessActivity) : null
      )
      .input(
        "sector",
        sql.NVarChar(sql.MAX),
        sector ? JSON.stringify(sector) : null
      ).query(`
        UPDATE Vendors 
        SET 
          VendorName = @vendorName,
          VendorNTN = @vendorNTN,
          VendorCNIC = @vendorCNIC,
          ContactPersonName = @contactPersonName,
          VendorAddress = @vendorAddress,
          VendorPhone = @vendorPhone,
          VendorEmail = @vendorEmail,
          BusinessActivity = @businessActivity,
          Sector = @sector,
          UpdatedAt = GETDATE()
        WHERE VendorID = @vendorId AND CompanyID = @companyId AND IsActive = 1
      `);

    if (result.rowsAffected[0] === 0) {
      return res.status(404).json({
        success: false,
        message: "Vendor not found",
      });
    }

    res.json({
      success: true,
      message: "Vendor updated successfully",
    });
  } catch (error) {
    console.error("Error updating vendor:", error);

    // Two requests passed the duplicate check at the same time and the unique
    // index caught the loser. Same answer as the pre-check, not a 500.
    if (isUniqueViolation(error)) {
      return res.status(409).json({
        success: false,
        message: describeDuplicate("vendor"),
      });
    }

    res.status(500).json({
      success: false,
      message: "Failed to update vendor",
      error: error.message,
    });
  }
});

// Delete vendor
app.delete("/api/vendors/:id", authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;

    // For super admin, use company ID from header if provided, otherwise use user's company
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
    }

    const pool = await sql.connect(dbConfig);

    const usage = await findVendorUsage(pool, companyId, id);
    if (usage.length > 0) {
      return res.status(409).json({
        success: false,
        message: describeUsage("vendor", usage),
        usage,
      });
    }

    const result = await pool
      .request()
      .input("vendorId", sql.UniqueIdentifier, id)
      .input("companyId", sql.UniqueIdentifier, companyId).query(`
        UPDATE Vendors 
        SET IsActive = 0, UpdatedAt = GETDATE()
        WHERE VendorID = @vendorId AND CompanyID = @companyId AND IsActive = 1
      `);

    if (result.rowsAffected[0] === 0) {
      return res.status(404).json({
        success: false,
        message: "Vendor not found",
      });
    }

    res.json({
      success: true,
      message: "Vendor deleted successfully",
    });
  } catch (error) {
    console.error("Error deleting vendor:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete vendor",
      error: error.message,
    });
  }
});

// Get single vendor
app.get("/api/vendors/:id", authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;

    // For super admin, use company ID from header if provided, otherwise use user's company
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
    }

    const pool = await sql.connect(dbConfig);
    const result = await pool
      .request()
      .input("vendorId", sql.UniqueIdentifier, id)
      .input("companyId", sql.UniqueIdentifier, companyId).query(`
        SELECT VendorID as vendorId, CompanyID as companyId, VendorName as vendorName, 
               VendorNTN as vendorNTN, VendorCNIC as vendorCNIC, ContactPersonName as contactPersonName,
               VendorAddress as vendorAddress, VendorPhone as vendorPhone, 
               VendorEmail as vendorEmail, BusinessActivity, Sector, IsActive as isActive, CreatedBy as createdBy, 
               CreatedAt as createdAt, UpdatedAt as updatedAt
        FROM Vendors 
        WHERE VendorID = @vendorId AND CompanyID = @companyId AND IsActive = 1
      `);

    if (result.recordset.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Vendor not found",
      });
    }

    const vendor = result.recordset[0];
    const formattedVendor = {
      ...vendor,
      businessActivity: vendor.BusinessActivity
        ? JSON.parse(vendor.BusinessActivity)
        : [],
      sector: vendor.Sector ? JSON.parse(vendor.Sector) : [],
    };

    res.json({
      success: true,
      data: formattedVendor,
    });
  } catch (error) {
    console.error("Error fetching vendor:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch vendor",
      error: error.message,
    });
  }
});

// Toggle vendor status
app.patch(
  "/api/vendors/:id/toggle-status",
  authenticateToken,
  async (req, res) => {
    try {
      const { id } = req.params;

      // For super admin, use company ID from header if provided, otherwise use user's company
      let companyId = req.user.companyId;
      if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
        companyId = req.headers["x-company-id"];
      }

      const pool = await sql.connect(dbConfig);
      const result = await pool
        .request()
        .input("vendorId", sql.UniqueIdentifier, id)
        .input("companyId", sql.UniqueIdentifier, companyId).query(`
        UPDATE Vendors 
        SET IsActive = CASE WHEN IsActive = 1 THEN 0 ELSE 1 END, UpdatedAt = GETDATE()
        WHERE VendorID = @vendorId AND CompanyID = @companyId
      `);

      if (result.rowsAffected[0] === 0) {
        return res.status(404).json({
          success: false,
          message: "Vendor not found",
        });
      }

      res.json({
        success: true,
        message: "Vendor status updated successfully",
      });
    } catch (error) {
      console.error("Error toggling vendor status:", error);
      res.status(500).json({
        success: false,
        message: "Failed to toggle vendor status",
        error: error.message,
      });
    }
  }
);

// Reports API Endpoints
app.get("/api/reports/sales", authenticateToken, async (req, res) => {
  try {
    const {
      reportType = "sales",
      dateRange = "monthly",
      startDate,
      endDate,
    } = req.query;
    const companyId = req.user.companyId;

    // Date range. Values are bound as parameters, never interpolated into the
    // statement. Validated up front so bad input is rejected the same way
    // whether or not the database happens to be reachable.
    let rangeStart = null;
    let rangeEnd = null;

    if (dateRange === "custom" && startDate && endDate) {
      rangeStart = new Date(startDate);
      rangeEnd = new Date(endDate);
      if (isNaN(rangeStart.getTime()) || isNaN(rangeEnd.getTime())) {
        return res.status(400).json({
          success: false,
          message: "Invalid startDate or endDate",
        });
      }
      // Exclusive upper bound so invoices timestamped later on the end date count
      rangeEnd.setDate(rangeEnd.getDate() + 1);
    }

    if (!isDbConnected) {
      // No invented figures; see the dashboard endpoint.
      return res.status(503).json({
        success: false,
        message: "Database not connected. Report figures are unavailable.",
      });
    }

    {
      const pool = await sql.connect(dbConfig);
      const itemColumns = await probeInvoiceItemColumns(pool);
      const lineSql = invoiceLineSql(itemColumns);

      // The alias is supplied by this code, never by the request.
      const dateFilterFor = (alias) =>
        rangeStart
          ? ` AND ${alias}.InvoiceDate >= @startDate AND ${alias}.InvoiceDate < @endDate`
          : ` AND ${alias}.InvoiceDate >= DATEADD(month, -12, GETDATE())`;

      const reportRequest = () => {
        const request = pool.request();
        request.input("companyId", sql.UniqueIdentifier, companyId);
        if (rangeStart) {
          request.input("startDate", sql.DateTime, rangeStart);
          request.input("endDate", sql.DateTime, rangeEnd);
        }
        return request;
      };

      // Sales, orders and cost of goods sold per period, from the lines.
      //
      // Profit was SUM(TotalAmount * 0.1) -- a flat 10% of a column that is
      // itself usually 0 (see invoiceLineSql). It is now sale value excluding
      // tax less the cost of what was sold, where cost is the weighted-average
      // purchase price recorded for that item across all received purchases.
      //
      // An item never purchased through the system has no recorded cost, so it
      // contributes 0 to COGS and its full sale value to profit. That overstates
      // profit, and is reported separately as uncostedSales so the figure can be
      // read with the right amount of trust.
      const salesQuery = `
        WITH ItemCost AS (
          -- Weighted-average purchase price per item, keyed the way the rest of
          -- the app keys items: HS code plus description. Grouped by that key
          -- alone, so two Items rows sharing a key collapse into one cost
          -- instead of fanning the join out and double-counting.
          --
          -- Deliberately not filtered to the report period: the cost of what
          -- was sold this month is what it was bought for, whenever that was.
          SELECT
            it.HSCode,
            CAST(it.Description AS NVARCHAR(255)) as Description,
            CASE
              WHEN SUM(pi.PurchaseQty) > 0
                THEN SUM(pi.PurchasePrice * pi.PurchaseQty) / SUM(pi.PurchaseQty)
              ELSE NULL
            END as AvgCost
          FROM Items it
          JOIN PurchaseItems pi ON pi.ItemID = CAST(it.ItemID AS NVARCHAR(50))
          JOIN Purchases p ON pi.PurchaseID = p.PurchaseID
          WHERE it.CompanyID = @companyId
            AND p.CompanyID = @companyId
            AND p.IsActive = 1
            AND p.Status IN ('received', 'completed')
          GROUP BY it.HSCode, CAST(it.Description AS NVARCHAR(255))
        )
        SELECT
          FORMAT(i.InvoiceDate, 'yyyy-MM') as period,
          SUM(${lineSql.net}) as sales,
          COUNT(DISTINCT i.InvoiceID) as orders,
          SUM(${lineSql.exclusive}) as salesExclTax,
          SUM(ISNULL(c.AvgCost, 0) * ISNULL(ii.Quantity, 0)) as cogs,
          SUM(CASE WHEN c.AvgCost IS NULL THEN ${lineSql.exclusive} ELSE 0 END) as uncostedSales
        FROM InvoiceItems ii
        JOIN Invoices i ON ii.InvoiceID = i.InvoiceID
        LEFT JOIN ItemCost c
          ON c.HSCode = ii.HSCode
         AND c.Description = ii.ProductDescription
        WHERE i.CompanyID = @companyId${dateFilterFor("i")}
        GROUP BY FORMAT(i.InvoiceDate, 'yyyy-MM')
        ORDER BY period DESC
      `;

      const salesResult = await reportRequest().query(salesQuery);

      // Real purchases for the same periods. Matches the Purchases page, which
      // lists every IsActive row; Date is nullable, so fall back to PODate then
      // CreatedAt, as the dashboard chart does.
      const purchasesByPeriodQuery = `
        SELECT
          FORMAT(COALESCE(p.Date, p.PODate, p.CreatedAt), 'yyyy-MM') as period,
          SUM(p.TotalAmount) as purchases
        FROM Purchases p
        WHERE p.CompanyID = @companyId
          AND p.IsActive = 1
          ${
            rangeStart
              ? "AND COALESCE(p.Date, p.PODate, p.CreatedAt) >= @startDate AND COALESCE(p.Date, p.PODate, p.CreatedAt) < @endDate"
              : "AND COALESCE(p.Date, p.PODate, p.CreatedAt) >= DATEADD(month, -12, GETDATE())"
          }
        GROUP BY FORMAT(COALESCE(p.Date, p.PODate, p.CreatedAt), 'yyyy-MM')
      `;

      const purchasesByPeriodResult = await reportRequest().query(
        purchasesByPeriodQuery
      );

      const purchasesByPeriod = new Map(
        purchasesByPeriodResult.recordset.map((row) => [
          row.period,
          parseFloat(row.purchases) || 0,
        ])
      );

      // Get top products. InvoiceItems stores the line description in
      // ProductDescription and the line total in TotalValues; the percentage
      // denominator is scoped to the same period as the report.
      const topProductsQuery = `
        SELECT TOP 5
          ii.ProductDescription as name,
          SUM(ii.Quantity) as quantity,
          SUM(${lineSql.net}) as sales,
          CAST(SUM(${lineSql.net}) * 100.0 / NULLIF((
            SELECT SUM(${invoiceLineSql(itemColumns, "ii2").net})
            FROM InvoiceItems ii2
            INNER JOIN Invoices i2 ON ii2.InvoiceID = i2.InvoiceID
            WHERE i2.CompanyID = @companyId${dateFilterFor("i2")}
          ), 0) AS DECIMAL(5,2)) as percentage
        FROM InvoiceItems ii
        INNER JOIN Invoices i ON ii.InvoiceID = i.InvoiceID
        WHERE i.CompanyID = @companyId${dateFilterFor("i")}
        GROUP BY ii.ProductDescription
        ORDER BY sales DESC
      `;

      const topProductsResult = await reportRequest().query(topProductsQuery);

      // Get top customers. Invoices carries the buyer name directly; there is
      // no CustomerID column on Invoices to join Customers on.
      const topCustomersQuery = `
        SELECT TOP 5
          i.BuyerBusinessName as name,
          SUM(${lineSql.net}) as amount,
          COUNT(DISTINCT i.InvoiceID) as orders,
          CAST(SUM(${lineSql.net}) * 100.0 / NULLIF((
            SELECT SUM(${invoiceLineSql(itemColumns, "ii2").net})
            FROM InvoiceItems ii2
            INNER JOIN Invoices i2 ON ii2.InvoiceID = i2.InvoiceID
            WHERE i2.CompanyID = @companyId${dateFilterFor("i2")}
          ), 0) AS DECIMAL(5,2)) as percentage
        FROM InvoiceItems ii
        INNER JOIN Invoices i ON ii.InvoiceID = i.InvoiceID
        WHERE i.CompanyID = @companyId${dateFilterFor("i")}
        GROUP BY i.BuyerBusinessName
        ORDER BY amount DESC
      `;

      const topCustomersResult = await reportRequest().query(topCustomersQuery);

      const num = (v) => {
        const n = parseFloat(v);
        return isFinite(n) ? n : 0;
      };

      res.json({
        success: true,
        data: {
          salesData: salesResult.recordset.map((row) => {
            const salesExclTax = num(row.salesExclTax);
            const cogs = num(row.cogs);

            return {
              period: row.period,
              sales: num(row.sales),
              purchases: purchasesByPeriod.get(row.period) || 0,
              // Gross profit: sale value excluding tax, less the cost of what
              // was sold at weighted-average purchase price.
              profit: Math.round((salesExclTax - cogs) * 100) / 100,
              salesExclTax,
              cogs,
              // Sale value of lines with no recorded purchase cost. Profit for
              // those lines is their full sale value, so a large figure here
              // means the profit column is optimistic.
              uncostedSales: num(row.uncostedSales),
              orders: row.orders || 0,
            };
          }),
          topProducts: topProductsResult.recordset.map((row) => ({
            name: row.name || "",
            quantity: num(row.quantity),
            sales: num(row.sales),
            percentage: num(row.percentage),
          })),
          topCustomers: topCustomersResult.recordset.map((row) => ({
            name: row.name || "",
            amount: num(row.amount),
            orders: row.orders || 0,
            percentage: num(row.percentage),
          })),
        },
      });
    }
  } catch (error) {
    console.error("Error fetching reports data:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch reports data",
      error: error.message,
    });
  }
});

// Dashboard API Endpoints
// Sales Register - one row per invoice line item, in the layout of the
// statutory "Detail of Sales" register.
app.get("/api/reports/sales-register", authenticateToken, async (req, res) => {
  try {
    const { startDate, endDate } = req.query;

    // Super Admin may target another company via header, as elsewhere in this API
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
    }

    if (!companyId) {
      return res
        .status(400)
        .json({ success: false, message: "Company ID is required" });
    }

    // Validate input before anything else, so bad input is rejected the same way
    // whether or not the database happens to be reachable.
    let start = null;
    if (startDate) {
      start = new Date(startDate);
      if (isNaN(start.getTime())) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid startDate" });
      }
    }

    let end = null;
    if (endDate) {
      end = new Date(endDate);
      if (isNaN(end.getTime())) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid endDate" });
      }
      // Exclusive upper bound so invoices timestamped later on the end date are included
      end.setDate(end.getDate() + 1);
    }

    if (!isDbConnected) {
      return res
        .status(503)
        .json({ success: false, message: "Database not connected" });
    }

    const pool = await sql.connect(dbConfig);

    // Buyer_NTN / Buyer_NIC arrived via migration, so fall back to BuyerNTNCNIC
    // on databases that predate them (same approach as the invoice endpoints).
    const invoiceColumnsResult = await pool.request().query(`
      SELECT name
      FROM sys.columns
      WHERE object_id = OBJECT_ID('Invoices')
        AND name IN ('Buyer_NTN', 'Buyer_NIC')
    `);
    const invoiceColumns = new Set(
      invoiceColumnsResult.recordset.map((r) => r.name)
    );
    const buyerNtnSelect = invoiceColumns.has("Buyer_NTN")
      ? "COALESCE(NULLIF(i.Buyer_NTN, ''), i.BuyerNTNCNIC)"
      : "i.BuyerNTNCNIC";
    const buyerGstSelect = invoiceColumns.has("Buyer_NIC")
      ? "COALESCE(NULLIF(i.Buyer_NIC, ''), i.BuyerNTNCNIC)"
      : "i.BuyerNTNCNIC";

    const request = pool.request();
    request.input("companyId", sql.UniqueIdentifier, companyId);

    // Dates are bound as parameters, never interpolated into the statement.
    let dateFilter = "";
    if (start) {
      request.input("startDate", sql.DateTime, start);
      dateFilter += " AND i.InvoiceDate >= @startDate";
    }
    if (end) {
      request.input("endDate", sql.DateTime, end);
      dateFilter += " AND i.InvoiceDate < @endDate";
    }

    const result = await request.query(`
      SELECT
        i.InvoiceDate,
        COALESCE(NULLIF(i.InvoiceRefNo, ''), i.InvoiceNumber) AS InvoiceNo,
        i.BuyerBusinessName,
        i.BuyerAddress,
        ${buyerNtnSelect} AS BuyerNTNNo,
        ${buyerGstSelect} AS BuyerGSTNo,
        ii.ProductDescription,
        ii.HSCode,
        ii.UoM,
        ii.Quantity,
        ii.ValueSalesExcludingST,
        ii.SalesTaxApplicable,
        ii.FurtherTax,
        ii.ExtraTax
      FROM Invoices i
      INNER JOIN InvoiceItems ii ON ii.InvoiceID = i.InvoiceID
      WHERE i.CompanyID = @companyId${dateFilter}
      ORDER BY i.InvoiceDate ASC, i.CreatedAt ASC
    `);

    const companyResult = await pool
      .request()
      .input("companyId", sql.UniqueIdentifier, companyId).query(`
        SELECT Name, BusinessNameForSalesInvoice, NTNNumber
        FROM Companies
        WHERE CompanyID = @companyId
      `);
    const companyRow = companyResult.recordset[0] || {};

    const num = (v) => {
      const n = parseFloat(v);
      return isFinite(n) ? n : 0;
    };

    const rows = result.recordset.map((r) => {
      const quantity = num(r.Quantity);
      const excludingST = num(r.ValueSalesExcludingST);
      const salesTax = num(r.SalesTaxApplicable);
      const furtherTax = num(r.FurtherTax);
      const extraTax = num(r.ExtraTax);

      return {
        invoiceDate: r.InvoiceDate,
        invoiceNo: r.InvoiceNo || "",
        // Term and party code have no column in the current schema
        term: "",
        partyCode: "",
        partyName: r.BuyerBusinessName || "",
        address: r.BuyerAddress || "",
        ntnNo: r.BuyerNTNNo || "",
        gstNo: r.BuyerGSTNo || "",
        description: r.ProductDescription || "",
        hsCode: r.HSCode || "",
        unit: r.UoM || "",
        quantity,
        // Unit price. NOT InvoiceItems.Rate, which stores the tax rate as text.
        rate: quantity ? excludingST / quantity : excludingST,
        valueExcludingST: excludingST,
        salesTax,
        furtherTax,
        extraTax,
        valueIncludingST: excludingST + salesTax + furtherTax + extraTax,
      };
    });

    const sumOf = (key) => rows.reduce((sum, row) => sum + row[key], 0);

    res.json({
      success: true,
      data: {
        company: {
          name:
            companyRow.BusinessNameForSalesInvoice || companyRow.Name || "",
          ntnNumber: companyRow.NTNNumber || "",
        },
        period: { startDate: startDate || null, endDate: endDate || null },
        rows,
        totals: {
          quantity: sumOf("quantity"),
          valueExcludingST: sumOf("valueExcludingST"),
          salesTax: sumOf("salesTax"),
          furtherTax: sumOf("furtherTax"),
          extraTax: sumOf("extraTax"),
          valueIncludingST: sumOf("valueIncludingST"),
        },
      },
    });
  } catch (error) {
    console.error("Error fetching sales register:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch sales register",
      error: error.message,
    });
  }
});

app.get("/api/reports/purchase-register", authenticateToken, async (req, res) => {
  try {
    const { startDate, endDate } = req.query;

    // Super Admin may target another company via header, as elsewhere in this API
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
    }

    if (!companyId) {
      return res
        .status(400)
        .json({ success: false, message: "Company ID is required" });
    }

    // Validate input before anything else, so bad input is rejected the same way
    // whether or not the database happens to be reachable.
    let start = null;
    if (startDate) {
      start = new Date(startDate);
      if (isNaN(start.getTime())) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid startDate" });
      }
    }

    let end = null;
    if (endDate) {
      end = new Date(endDate);
      if (isNaN(end.getTime())) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid endDate" });
      }
      // Exclusive upper bound so purchases timestamped later on the end date are included
      end.setDate(end.getDate() + 1);
    }

    if (!isDbConnected) {
      return res
        .status(503)
        .json({ success: false, message: "Database not connected" });
    }

    const pool = await sql.connect(dbConfig);

    const request = pool.request();
    request.input("companyId", sql.UniqueIdentifier, companyId);

    // Date is the vendor invoice date; PODate and CreatedAt cover rows created
    // before Date was added to Purchases.
    const purchaseDate = "COALESCE(p.Date, p.PODate, p.CreatedAt)";

    // Dates are bound as parameters, never interpolated into the statement.
    let dateFilter = "";
    if (start) {
      request.input("startDate", sql.DateTime, start);
      dateFilter += ` AND ${purchaseDate} >= @startDate`;
    }
    if (end) {
      request.input("endDate", sql.DateTime, end);
      dateFilter += ` AND ${purchaseDate} < @endDate`;
    }

    // PurchaseItems.ItemID is NVARCHAR on databases created by the original
    // purchases script and UNIQUEIDENTIFIER on newer ones, so both sides are
    // cast. Items and Vendors are joined on CompanyID as well, so a stray ID
    // can never pull another tenant's master data into the register.
    const result = await request.query(`
      SELECT
        ${purchaseDate} AS PurchaseDate,
        COALESCE(NULLIF(p.CRNumber, ''), p.PONumber) AS InvoiceNo,
        p.VendorName,
        COALESCE(NULLIF(v.VendorNTN, ''), NULLIF(v.VendorCNIC, '')) AS VendorRegNo,
        it.HSCode,
        COALESCE(NULLIF(CAST(it.Description AS NVARCHAR(500)), ''), pi.ItemName) AS ProductName,
        it.UoM,
        pi.PurchaseQty,
        pi.TotalAmount AS ValueExcludingST,
        it.PurchaseTaxValue
      FROM Purchases p
      INNER JOIN PurchaseItems pi ON pi.PurchaseID = p.PurchaseID
      LEFT JOIN Items it
        ON CAST(pi.ItemID AS NVARCHAR(50)) = CAST(it.ItemID AS NVARCHAR(50))
        AND it.CompanyID = @companyId
      LEFT JOIN Vendors v
        ON v.VendorID = p.VendorID
        AND v.CompanyID = @companyId
      WHERE p.CompanyID = @companyId AND p.IsActive = 1${dateFilter}
      ORDER BY ${purchaseDate} ASC, p.CreatedAt ASC
    `);

    const companyResult = await pool
      .request()
      .input("companyId", sql.UniqueIdentifier, companyId).query(`
        SELECT Name, BusinessNameForSalesInvoice, NTNNumber
        FROM Companies
        WHERE CompanyID = @companyId
      `);
    const companyRow = companyResult.recordset[0] || {};

    const num = (v) => {
      const n = parseFloat(v);
      return isFinite(n) ? n : 0;
    };
    const round2 = (v) => Math.round(v * 100) / 100;

    const rows = result.recordset.map((r) => {
      const excludingST = num(r.ValueExcludingST);
      // PurchaseItems carries no tax of its own, so the rate comes from the
      // item master's PurchaseTaxValue.
      const taxRate = num(r.PurchaseTaxValue);
      const salesTax = round2((excludingST * taxRate) / 100);

      return {
        purchaseDate: r.PurchaseDate,
        invoiceNo: r.InvoiceNo || "",
        vendorName: r.VendorName || "",
        regNo: r.VendorRegNo || "",
        hsCode: r.HSCode || "",
        productName: r.ProductName || "",
        unit: r.UoM || "",
        quantity: num(r.PurchaseQty),
        valueExcludingST: excludingST,
        taxRate,
        salesTax,
        valueIncludingST: round2(excludingST + salesTax),
      };
    });

    const sumOf = (key) => round2(rows.reduce((sum, row) => sum + row[key], 0));
    const totalExcludingST = sumOf("valueExcludingST");
    const totalSalesTax = sumOf("salesTax");

    res.json({
      success: true,
      data: {
        company: {
          name:
            companyRow.BusinessNameForSalesInvoice || companyRow.Name || "",
          ntnNumber: companyRow.NTNNumber || "",
        },
        period: { startDate: startDate || null, endDate: endDate || null },
        rows,
        totals: {
          valueExcludingST: totalExcludingST,
          // Effective rate across the period, not a sum of the rate column
          taxRate: totalExcludingST
            ? round2((totalSalesTax / totalExcludingST) * 100)
            : 0,
          salesTax: totalSalesTax,
          valueIncludingST: sumOf("valueIncludingST"),
        },
      },
    });
  } catch (error) {
    console.error("Error fetching purchase register:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch purchase register",
      error: error.message,
    });
  }
});


// Inventory Report - stock on hand grouped by HS Code.
// Stock is derived the same way GET /api/items derives it (InitialStock plus
// purchases received minus quantities invoiced), so this report, the Items
// page and the dashboard cannot disagree.
app.get("/api/reports/inventory", authenticateToken, async (req, res) => {
  try {
    const { startDate, endDate } = req.query;

    // Super Admin may target another company via header, as elsewhere in this API
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
    }

    if (!companyId) {
      return res
        .status(400)
        .json({ success: false, message: "Company ID is required" });
    }

    // Validate input before anything else, so bad input is rejected the same way
    // whether or not the database happens to be reachable.
    let start = null;
    if (startDate) {
      start = new Date(startDate);
      if (isNaN(start.getTime())) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid startDate" });
      }
    }

    let end = null;
    if (endDate) {
      end = new Date(endDate);
      if (isNaN(end.getTime())) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid endDate" });
      }
      // Exclusive upper bound so documents dated on the end date are included
      end.setDate(end.getDate() + 1);
    }

    if (start && end && start >= end) {
      return res
        .status(400)
        .json({ success: false, message: "startDate must be before endDate" });
    }

    if (!isDbConnected) {
      return res
        .status(503)
        .json({ success: false, message: "Database not connected" });
    }

    const pool = await sql.connect(dbConfig);

    const request = pool.request();
    request.input("companyId", sql.UniqueIdentifier, companyId);

    const purchaseDate = "COALESCE(p.Date, p.PODate, p.CreatedAt)";
    const invoiceDate = "i.InvoiceDate";

    // Dates are bound as parameters, never interpolated into the statement.
    let periodPurchase = "";
    let periodInvoice = "";
    if (start) {
      request.input("startDate", sql.DateTime, start);
      periodPurchase += ` AND ${purchaseDate} >= @startDate`;
      periodInvoice += ` AND ${invoiceDate} >= @startDate`;
    }
    if (end) {
      request.input("endDate", sql.DateTime, end);
      periodPurchase += ` AND ${purchaseDate} < @endDate`;
      periodInvoice += ` AND ${invoiceDate} < @endDate`;
    }

    const purchasedQuery = (dateFilter) => `
          SELECT ISNULL(SUM(pi.PurchaseQty), 0)
          FROM PurchaseItems pi
          JOIN Purchases p ON pi.PurchaseID = p.PurchaseID
          WHERE pi.ItemID = CAST(it.ItemID AS NVARCHAR(50))
            AND p.CompanyID = @companyId
            AND p.IsActive = 1
            AND p.Status IN ('received', 'completed')${dateFilter}`;

    const soldQuery = (dateFilter) => `
          SELECT ISNULL(SUM(ii.Quantity), 0)
          FROM InvoiceItems ii
          JOIN Invoices i ON ii.InvoiceID = i.InvoiceID
          WHERE ii.HSCode = it.HSCode
            AND ii.ProductDescription = CAST(it.Description AS NVARCHAR(255))
            AND i.CompanyID = @companyId${dateFilter}`;

    // Movement before the period start, which is what turns an item's initial
    // stock into its opening balance. With no start date there is no "before",
    // so opening stays the initial stock and the period runs from inception.
    const priorPurchased = start
      ? `(${purchasedQuery(` AND ${purchaseDate} < @startDate`)}
        )`
      : "0";
    const priorSold = start
      ? `(${soldQuery(` AND ${invoiceDate} < @startDate`)}
        )`
      : "0";

    // One row per item. The HS Code grouping is done below in JS so that each
    // group's figures are exactly the sum of the detail rows the drill-down
    // shows, rather than a separately rounded aggregate.
    // Items.Description is NTEXT, which cannot be compared or ordered
    // directly, so it is cast.
    const result = await request.query(`
      SELECT
        it.ItemID,
        it.HSCode,
        CAST(it.Description AS NVARCHAR(500)) AS Description,
        it.UoM,
        ISNULL(it.UnitPrice, 0) AS UnitPrice,
        ISNULL(it.InitialStock, 0) AS InitialStock,
        ${priorPurchased} AS PriorPurchased,
        ${priorSold} AS PriorSold,
        (${purchasedQuery(periodPurchase)}
        ) AS Purchased,
        (${soldQuery(periodInvoice)}
        ) AS Sold
      FROM Items it
      WHERE it.CompanyID = @companyId
      ORDER BY it.HSCode ASC, CAST(it.Description AS NVARCHAR(500)) ASC
    `);

    const companyResult = await pool
      .request()
      .input("companyId", sql.UniqueIdentifier, companyId).query(`
        SELECT Name, BusinessNameForSalesInvoice, NTNNumber
        FROM Companies
        WHERE CompanyID = @companyId
      `);
    const companyRow = companyResult.recordset[0] || {};

    const num = (v) => {
      const n = parseFloat(v);
      return isFinite(n) ? n : 0;
    };
    const round2 = (v) => Math.round(v * 100) / 100;
    const round4 = (v) => Math.round(v * 10000) / 10000;

    // Group the item rows by HS Code, preserving the query's ordering.
    const groups = new Map();
    for (const r of result.recordset) {
      const hsCode = r.HSCode || "";
      // Opening is the stock the item carried into the period: what it started
      // life with, plus everything received and less everything invoiced before
      // the start date. Balance then closes the period.
      const openingStock =
        num(r.InitialStock) + num(r.PriorPurchased) - num(r.PriorSold);
      const purchased = num(r.Purchased);
      const sold = num(r.Sold);
      const balance = openingStock + purchased - sold;
      const unitPrice = num(r.UnitPrice);

      if (!groups.has(hsCode)) groups.set(hsCode, []);
      groups.get(hsCode).push({
        itemId: r.ItemID,
        description: r.Description || "",
        unit: r.UoM || "",
        unitPrice: round2(unitPrice),
        openingStock: round4(openingStock),
        purchased: round4(purchased),
        sold: round4(sold),
        balance: round4(balance),
        value: round2(balance * unitPrice),
      });
    }

    const rows = Array.from(groups.entries()).map(([hsCode, items]) => {
      const sumOfItems = (key) => items.reduce((sum, item) => sum + item[key], 0);
      const units = new Set(items.map((item) => item.unit));

      return {
        hsCode,
        // A group can span several items; label it with the first one.
        description: items[0].description,
        itemCount: items.length,
        // One HS Code can cover several items; only report a unit when they agree.
        unit: units.size > 1 ? "Mixed" : items[0].unit,
        openingStock: round4(sumOfItems("openingStock")),
        purchased: round4(sumOfItems("purchased")),
        sold: round4(sumOfItems("sold")),
        balance: round4(sumOfItems("balance")),
        value: round2(sumOfItems("value")),
        items,
      };
    });

    const sumOf = (key, round) =>
      round(rows.reduce((sum, row) => sum + row[key], 0));

    res.json({
      success: true,
      data: {
        company: {
          name: companyRow.BusinessNameForSalesInvoice || companyRow.Name || "",
          ntnNumber: companyRow.NTNNumber || "",
        },
        period: { startDate: startDate || null, endDate: endDate || null },
        rows,
        totals: {
          itemCount: sumOf("itemCount", round4),
          openingStock: sumOf("openingStock", round4),
          purchased: sumOf("purchased", round4),
          sold: sumOf("sold", round4),
          balance: sumOf("balance", round4),
          value: sumOf("value", round2),
        },
      },
    });
  } catch (error) {
    console.error("Error fetching inventory report:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch inventory report",
      error: error.message,
    });
  }
});

app.get("/api/dashboard/stats", authenticateToken, async (req, res) => {
  try {
    // For super admin, use the company ID from header if provided, otherwise use user's company
    let companyId = req.user.companyId;
    if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
      companyId = req.headers["x-company-id"];
    }

    if (!isDbConnected) {
      // No invented figures. A dashboard that shows plausible numbers while the
      // database is unreachable is worse than one that says it cannot reach it,
      // because nothing on screen reveals which it is.
      return res.status(503).json({
        success: false,
        message: "Database not connected. Dashboard figures are unavailable.",
      });
    }

    {
      const pool = await sql.connect(dbConfig);
      const itemColumns = await probeInvoiceItemColumns(pool);
      const lineSql = invoiceLineSql(itemColumns);

      // Stock lives in Items, not in the legacy Inventory table: the Items
      // page, Sales Invoice and Purchases all read it through /api/items, and
      // nothing in the UI writes to Inventory. Current stock is derived with
      // the same formula /api/items uses, so the two cannot disagree.
      //
      // Sales figures come from InvoiceItems, not Invoices.TotalAmount. See
      // invoiceLineSql for why that column cannot be trusted.
      const statsQuery = `
        SELECT 
          (SELECT COUNT(*) FROM Invoices WHERE CompanyID = @companyId) as totalInvoices,
          (
            SELECT ISNULL(SUM(${lineSql.net}), 0)
            FROM InvoiceItems ii
            JOIN Invoices i ON ii.InvoiceID = i.InvoiceID
            WHERE i.CompanyID = @companyId
          ) as totalAmount,
          (
            SELECT ISNULL(SUM(${lineSql.salesTax}), 0)
            FROM InvoiceItems ii
            JOIN Invoices i ON ii.InvoiceID = i.InvoiceID
            WHERE i.CompanyID = @companyId
          ) as totalTax,
          (
            SELECT ISNULL(SUM(${lineSql.exclusive}), 0)
            FROM InvoiceItems ii
            JOIN Invoices i ON ii.InvoiceID = i.InvoiceID
            WHERE i.CompanyID = @companyId
          ) as totalExclusive,
          (SELECT COUNT(*) FROM Items WHERE CompanyID = @companyId) as totalInventory,
          (SELECT COUNT(*) FROM Customers WHERE CompanyID = @companyId) as totalCustomers
      `;

      const statsResult = await pool
        .request()
        .input("companyId", sql.UniqueIdentifier, companyId)
        .query(statsQuery);

      // Get recent activities (last 10 invoices). The buyer name is carried on
      // the invoice itself; Invoices has no CustomerID to join Customers on.
      const activitiesQuery = `
        SELECT TOP 10 
          i.InvoiceID,
          i.InvoiceNumber,
          (
            SELECT ISNULL(SUM(${lineSql.net}), 0)
            FROM InvoiceItems ii
            WHERE ii.InvoiceID = i.InvoiceID
          ) as TotalAmount,
          i.InvoiceDate,
          i.BuyerBusinessName as CustomerName,
          'sale' as type
        FROM Invoices i
        WHERE i.CompanyID = @companyId
        ORDER BY i.InvoiceDate DESC, i.CreatedAt DESC
      `;

      const activitiesResult = await pool
        .request()
        .input("companyId", sql.UniqueIdentifier, companyId)
        .query(activitiesQuery);

      // Get inventory status from the same derived stock as /api/items.
      // Oversold items go to outOfStock rather than falling out of every bucket.
      const inventoryQuery = `
        SELECT
          SUM(CASE WHEN stock.CurrentStock > 10 THEN 1 ELSE 0 END) as inStock,
          SUM(CASE WHEN stock.CurrentStock > 0 AND stock.CurrentStock <= 10 THEN 1 ELSE 0 END) as lowStock,
          SUM(CASE WHEN stock.CurrentStock <= 0 THEN 1 ELSE 0 END) as outOfStock
        FROM (
          SELECT
            ISNULL(it.InitialStock, 0)
            + (
              SELECT ISNULL(SUM(pi.PurchaseQty), 0)
              FROM PurchaseItems pi
              JOIN Purchases p ON pi.PurchaseID = p.PurchaseID
              WHERE pi.ItemID = CAST(it.ItemID AS NVARCHAR(50))
                AND p.CompanyID = @companyId
                AND p.IsActive = 1
                AND p.Status IN ('received', 'completed')
            )
            - (
              SELECT ISNULL(SUM(ii.Quantity), 0)
              FROM InvoiceItems ii
              JOIN Invoices i ON ii.InvoiceID = i.InvoiceID
              WHERE ii.HSCode = it.HSCode
                AND ii.ProductDescription = CAST(it.Description AS NVARCHAR(255))
                AND i.CompanyID = @companyId
            ) AS CurrentStock
          FROM Items it
          WHERE it.CompanyID = @companyId
        ) stock
      `;

      const inventoryResult = await pool
        .request()
        .input("companyId", sql.UniqueIdentifier, companyId)
        .query(inventoryQuery);

      // Get sales data for chart (last 12 months)
      const salesChartQuery = `
        SELECT 
          FORMAT(i.InvoiceDate, 'yyyy-MM') as month,
          SUM(${lineSql.net}) as amount
        FROM InvoiceItems ii
        JOIN Invoices i ON ii.InvoiceID = i.InvoiceID
        WHERE i.CompanyID = @companyId 
          AND i.InvoiceDate >= DATEADD(month, -12, GETDATE())
        GROUP BY FORMAT(i.InvoiceDate, 'yyyy-MM')
        ORDER BY month
      `;

      const salesChartResult = await pool
        .request()
        .input("companyId", sql.UniqueIdentifier, companyId)
        .query(salesChartQuery);

      // Real purchases for the same window. Matches the Purchases page, which
      // lists every IsActive row regardless of status. Date is nullable, so
      // fall back to PODate and then CreatedAt.
      const purchasesChartQuery = `
        SELECT
          FORMAT(COALESCE(p.Date, p.PODate, p.CreatedAt), 'yyyy-MM') as month,
          SUM(p.TotalAmount) as amount
        FROM Purchases p
        WHERE p.CompanyID = @companyId
          AND p.IsActive = 1
          AND COALESCE(p.Date, p.PODate, p.CreatedAt) >= DATEADD(month, -12, GETDATE())
        GROUP BY FORMAT(COALESCE(p.Date, p.PODate, p.CreatedAt), 'yyyy-MM')
        ORDER BY month
      `;

      const purchasesChartResult = await pool
        .request()
        .input("companyId", sql.UniqueIdentifier, companyId)
        .query(purchasesChartQuery);

      const num = (v) => {
        const n = parseFloat(v);
        return isFinite(n) ? n : 0;
      };

      const stats = statsResult.recordset[0];
      const activities = activitiesResult.recordset.map((activity) => ({
        id: activity.InvoiceID,
        description: `Invoice ${activity.InvoiceNumber} - ${
          activity.CustomerName || "Unknown Customer"
        }`,
        date: new Date(activity.InvoiceDate).toLocaleDateString(),
        amount: activity.TotalAmount,
        type: activity.type,
      }));

      const inventoryStatus = inventoryResult.recordset[0] || {};
      const salesChart = salesChartResult.recordset;

      res.json({
        success: true,
        data: {
          stats: {
            totalInvoices: stats.totalInvoices || 0,
            totalAmount: num(stats.totalAmount),
            totalTax: num(stats.totalTax),
            totalInventory: stats.totalInventory || 0,
            totalCustomers: stats.totalCustomers || 0,
            // Displayed as "Sale Excl. Tax". Summed from the lines directly
            // rather than as total-minus-sales-tax, which ignored further,
            // extra and advance tax and so overstated the figure.
            profit: num(stats.totalExclusive),
          },
          recentActivities: activities,
          inventoryStatus: {
            inStock: inventoryStatus.inStock || 0,
            lowStock: inventoryStatus.lowStock || 0,
            outOfStock: inventoryStatus.outOfStock || 0,
          },
          salesChart: salesChart.map((item) => ({
            month: item.month,
            amount: num(item.amount),
          })),
          purchasesChart: purchasesChartResult.recordset.map((item) => ({
            month: item.month,
            amount: num(item.amount),
          })),
        },
      });
    }
  } catch (error) {
    console.error("Error fetching dashboard data:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch dashboard data",
      error: error.message,
    });
  }
});

// FBR Compliance Reporting Endpoints

// Get FBR compliance summary report
app.get(
  "/api/reports/fbr-compliance-summary",
  authenticateToken,
  async (req, res) => {
    try {
      const companyId =
        req.user.role === "SUPER_ADMIN"
          ? req.query.companyId
          : req.user.companyId;

      if (!companyId) {
        return res.status(400).json({ message: "Company ID is required" });
      }

      // These handlers use the global connection, which only exists once the
      // database is reachable; report that plainly instead of a generic 500.
      if (!isDbConnected) {
        return res
          .status(503)
          .json({ message: "Database not connected" });
      }

      const request = new sql.Request();
      request.input("companyId", sql.UniqueIdentifier, companyId);

      // Get company info with business activity and sector
      const companyResult = await request.query(`
      SELECT Name, BusinessActivity, Sector, NTNNumber
      FROM Companies 
      WHERE CompanyID = @companyId AND IsActive = 1
    `);

      if (companyResult.recordset.length === 0) {
        return res.status(404).json({ message: "Company not found" });
      }

      const company = companyResult.recordset[0];
      const businessActivities = company.BusinessActivity
        ? JSON.parse(company.BusinessActivity)
        : [];
      const sectors = company.Sector ? JSON.parse(company.Sector) : [];

      // Get applicable scenarios from scenario mapping
      const scenarioRequest = new sql.Request();
      let applicableScenarios = new Set();

      for (const activity of businessActivities) {
        for (const sector of sectors) {
          scenarioRequest.input("activity", sql.NVarChar, activity);
          scenarioRequest.input("sector", sql.NVarChar, sector);

          const scenarioResult = await scenarioRequest.query(`
          SELECT applicable_scenarios 
          FROM ScenarioMapping 
          WHERE business_activity = @activity AND sector = @sector AND is_active = 1
        `);

          if (scenarioResult.recordset.length > 0) {
            const scenarios = JSON.parse(
              scenarioResult.recordset[0].applicable_scenarios
            );
            scenarios.forEach((scenario) => applicableScenarios.add(scenario));
          }

          // Clear inputs for next iteration
          scenarioRequest.parameters.clear();
        }
      }

      // Get sales data for compliance calculations
      const salesRequest = new sql.Request();
      salesRequest.input("companyId", sql.UniqueIdentifier, companyId);

      const salesResult = await salesRequest.query(`
      SELECT 
        COUNT(*) as TotalInvoices,
        SUM(TotalAmount) as TotalSalesAmount,
        SUM(CASE WHEN FBRInvoiceNumber IS NOT NULL THEN 1 ELSE 0 END) as FBRSubmittedInvoices,
        SUM(CASE WHEN FBRInvoiceNumber IS NOT NULL THEN TotalAmount ELSE 0 END) as FBRSubmittedAmount
      FROM Sales 
      WHERE CompanyID = @companyId
    `);

      const salesData = salesResult.recordset[0];
      const complianceRate =
        salesData.TotalInvoices > 0
          ? (
              (salesData.FBRSubmittedInvoices / salesData.TotalInvoices) *
              100
            ).toFixed(2)
          : 0;

      res.json({
        company: {
          name: company.Name,
          ntnNumber: company.NTNNumber,
          businessActivities,
          sectors,
        },
        applicableScenarios: Array.from(applicableScenarios).sort(),
        compliance: {
          totalInvoices: salesData.TotalInvoices || 0,
          fbrSubmittedInvoices: salesData.FBRSubmittedInvoices || 0,
          complianceRate: parseFloat(complianceRate),
          totalSalesAmount: salesData.TotalSalesAmount || 0,
          fbrSubmittedAmount: salesData.FBRSubmittedAmount || 0,
        },
      });
    } catch (error) {
      console.error("Error generating FBR compliance summary:", error);
      res
        .status(500)
        .json({ message: "Server error while generating compliance report" });
    }
  }
);

// Get detailed FBR scenario usage report
app.get(
  "/api/reports/fbr-scenario-usage",
  authenticateToken,
  async (req, res) => {
    try {
      const companyId =
        req.user.role === "SUPER_ADMIN"
          ? req.query.companyId
          : req.user.companyId;
      const { startDate, endDate } = req.query;

      if (!companyId) {
        return res.status(400).json({ message: "Company ID is required" });
      }

      // These handlers use the global connection, which only exists once the
      // database is reachable; report that plainly instead of a generic 500.
      if (!isDbConnected) {
        return res
          .status(503)
          .json({ message: "Database not connected" });
      }

      const request = new sql.Request();
      request.input("companyId", sql.UniqueIdentifier, companyId);

      let dateFilter = "";
      if (startDate && endDate) {
        request.input("startDate", sql.DateTime, new Date(startDate));
        request.input("endDate", sql.DateTime, new Date(endDate));
        dateFilter = "AND InvoiceDate BETWEEN @startDate AND @endDate";
      }

      // Get sales data with scenario information
      const salesResult = await request.query(`
      SELECT 
        InvoiceDate,
        InvoiceNumber,
        CustomerName,
        TotalAmount,
        FBRInvoiceNumber,
        CASE WHEN FBRInvoiceNumber IS NOT NULL THEN 'Submitted' ELSE 'Not Submitted' END as FBRStatus
      FROM Sales 
      WHERE CompanyID = @companyId ${dateFilter}
      ORDER BY InvoiceDate DESC
    `);

      // Get applicable scenarios for the company
      const companyRequest = new sql.Request();
      companyRequest.input("companyId", sql.UniqueIdentifier, companyId);

      const companyResult = await companyRequest.query(`
      SELECT BusinessActivity, Sector FROM Companies WHERE CompanyID = @companyId
    `);

      let applicableScenarios = new Set();
      if (companyResult.recordset.length > 0) {
        const company = companyResult.recordset[0];
        const businessActivities = company.BusinessActivity
          ? JSON.parse(company.BusinessActivity)
          : [];
        const sectors = company.Sector ? JSON.parse(company.Sector) : [];

        for (const activity of businessActivities) {
          for (const sector of sectors) {
            const scenarioRequest = new sql.Request();
            scenarioRequest.input("activity", sql.NVarChar, activity);
            scenarioRequest.input("sector", sql.NVarChar, sector);

            const scenarioResult = await scenarioRequest.query(`
            SELECT applicable_scenarios 
            FROM ScenarioMapping 
            WHERE business_activity = @activity AND sector = @sector AND is_active = 1
          `);

            if (scenarioResult.recordset.length > 0) {
              const scenarios = JSON.parse(
                scenarioResult.recordset[0].applicable_scenarios
              );
              scenarios.forEach((scenario) =>
                applicableScenarios.add(scenario)
              );
            }
          }
        }
      }

      res.json({
        applicableScenarios: Array.from(applicableScenarios).sort(),
        salesData: salesResult.recordset.map((sale) => ({
          invoiceDate: sale.InvoiceDate,
          invoiceNumber: sale.InvoiceNumber,
          customerName: sale.CustomerName,
          totalAmount: sale.TotalAmount,
          fbrInvoiceNumber: sale.FBRInvoiceNumber,
          fbrStatus: sale.FBRStatus,
        })),
        summary: {
          totalTransactions: salesResult.recordset.length,
          fbrSubmitted: salesResult.recordset.filter((s) => s.FBRInvoiceNumber)
            .length,
          totalAmount: salesResult.recordset.reduce(
            (sum, s) => sum + (s.TotalAmount || 0),
            0
          ),
        },
      });
    } catch (error) {
      console.error("Error generating FBR scenario usage report:", error);
      res.status(500).json({
        message: "Server error while generating scenario usage report",
      });
    }
  }
);

// Get FBR compliance trends report
app.get(
  "/api/reports/fbr-compliance-trends",
  authenticateToken,
  async (req, res) => {
    try {
      const companyId =
        req.user.role === "SUPER_ADMIN"
          ? req.query.companyId
          : req.user.companyId;

      if (!companyId) {
        return res.status(400).json({ message: "Company ID is required" });
      }

      // These handlers use the global connection, which only exists once the
      // database is reachable; report that plainly instead of a generic 500.
      if (!isDbConnected) {
        return res
          .status(503)
          .json({ message: "Database not connected" });
      }

      const request = new sql.Request();
      request.input("companyId", sql.UniqueIdentifier, companyId);

      // Get monthly compliance trends for the last 12 months
      const trendsResult = await request.query(`
      SELECT 
        FORMAT(InvoiceDate, 'yyyy-MM') as Month,
        COUNT(*) as TotalInvoices,
        SUM(CASE WHEN FBRInvoiceNumber IS NOT NULL THEN 1 ELSE 0 END) as FBRSubmittedInvoices,
        SUM(TotalAmount) as TotalAmount,
        SUM(CASE WHEN FBRInvoiceNumber IS NOT NULL THEN TotalAmount ELSE 0 END) as FBRSubmittedAmount
      FROM Sales 
      WHERE CompanyID = @companyId 
        AND InvoiceDate >= DATEADD(MONTH, -12, GETDATE())
      GROUP BY FORMAT(InvoiceDate, 'yyyy-MM')
      ORDER BY Month
    `);

      const trends = trendsResult.recordset.map((trend) => ({
        month: trend.Month,
        totalInvoices: trend.TotalInvoices,
        fbrSubmittedInvoices: trend.FBRSubmittedInvoices,
        complianceRate:
          trend.TotalInvoices > 0
            ? (
                (trend.FBRSubmittedInvoices / trend.TotalInvoices) *
                100
              ).toFixed(2)
            : 0,
        totalAmount: trend.TotalAmount,
        fbrSubmittedAmount: trend.FBRSubmittedAmount,
      }));

      res.json({ trends });
    } catch (error) {
      console.error("Error generating FBR compliance trends:", error);
      res
        .status(500)
        .json({ message: "Server error while generating compliance trends" });
    }
  }
);

// Migration endpoint to add ContactPersonName to Vendors table
app.post("/api/migrate/vendor-contactpersonname", async (req, res) => {
  try {
    if (!isDbConnected) {
      return res.status(500).json({
        success: false,
        message: "Database not connected",
      });
    }

    const pool = await sql.connect(dbConfig);

    // Check if column already exists
    const checkColumnQuery = `
      SELECT COUNT(*) as count 
      FROM sys.columns 
      WHERE object_id = OBJECT_ID('Vendors') AND name = 'ContactPersonName'
    `;

    const checkResult = await pool.request().query(checkColumnQuery);

    if (checkResult.recordset[0].count > 0) {
      return res.json({
        success: true,
        message: "ContactPersonName column already exists in Vendors table",
      });
    }

    // Add the column
    const addColumnQuery = `
      ALTER TABLE Vendors ADD ContactPersonName NVARCHAR(255) NULL;
    `;

    await pool.request().query(addColumnQuery);

    // Create index
    const createIndexQuery = `
      CREATE INDEX IX_Vendors_ContactPersonName ON Vendors(ContactPersonName);
    `;

    await pool.request().query(createIndexQuery);

    res.json({
      success: true,
      message:
        "ContactPersonName column and index added to Vendors table successfully",
    });
  } catch (error) {
    console.error("Migration error:", error);
    res.status(500).json({
      success: false,
      message: "Migration failed",
      error: error.message,
    });
  }
});


// ---------------------------------------------------------------------------
// Bulk CSV import. All or nothing: see backend/lib/bulkImport.js.
// ---------------------------------------------------------------------------

/** Company the request is acting on, honouring the super admin header. */
const importCompanyId = (req) => {
  if (req.user.role === "SUPER_ADMIN" && req.headers["x-company-id"]) {
    return req.headers["x-company-id"];
  }
  return req.user.companyId;
};

/** Trimmed string, or null for a blank so NOT NULL columns fail loudly. */
const importText = (value, fallback = null) => {
  const trimmed = typeof value === "string" ? value.trim() : value;
  return trimmed === undefined || trimmed === null || trimmed === ""
    ? fallback
    : String(trimmed);
};

const sendImportResult = (res, result) =>
  res.status(result.errors.length > 0 ? 400 : 200).json({
    success: result.errors.length === 0,
    imported: result.imported,
    errors: result.errors,
    message:
      result.errors.length === 0
        ? `Imported ${result.imported} row${result.imported === 1 ? "" : "s"}`
        : "Nothing was imported. Fix the rows listed and try again.",
  });

app.post("/api/items/bulk", authenticateToken, async (req, res) => {
  try {
    if (!isDbConnected) {
      return res
        .status(503)
        .json({ success: false, message: "Database not connected", errors: [] });
    }

    const companyId = importCompanyId(req);
    const pool = await sql.connect(dbConfig);
    const rows = req.body && req.body.rows;

    const result = await runImport(
      pool,
      {
        kind: "item",
        fields: [
          { field: "hsCode", label: "HSCode", required: true, maxLength: 50 },
          { field: "description", label: "Description", required: true, maxLength: 255 },
          { field: "unitPrice", label: "UnitPrice", required: true, numeric: true, min: 0 },
          { field: "purchaseTaxValue", label: "PurchaseTaxValue", numeric: true, min: 0 },
          { field: "salesTaxValue", label: "SalesTaxValue", numeric: true, min: 0 },
          { field: "uom", label: "UoM", required: true, maxLength: 50 },
          { field: "initialStock", label: "InitialStock", numeric: true, min: 0 },
        ],
        keyLabel: "HSCode and Description",
        keyOf: (row) =>
          `${normaliseKey(row.hsCode)}|${normaliseKey(row.description)}`,
        findDuplicate: (db, row) => findDuplicateItem(db, companyId, row),
        describeExisting: (existing) =>
          `${existing.HSCode} - ${existing.Description}`,
        insertRow: (request, row) =>
          request
            .input("hsCode", sql.VarChar(50), importText(row.hsCode))
            .input("description", sql.Text, importText(row.description))
            .input("unitPrice", sql.Decimal(18, 2), Number(row.unitPrice) || 0)
            .input("purchaseTaxValue", sql.Decimal(5, 2), Number(row.purchaseTaxValue) || 0)
            .input("salesTaxValue", sql.Decimal(5, 2), Number(row.salesTaxValue) || 0)
            .input("uom", sql.NVarChar(50), importText(row.uom))
            .input("initialStock", sql.Decimal(18, 2), Number(row.initialStock) || 0)
            .input("companyId", sql.UniqueIdentifier, companyId)
            .input("createdBy", sql.UniqueIdentifier, req.user.userId).query(`
              INSERT INTO Items (HSCode, Description, UnitPrice, PurchaseTaxValue, SalesTaxValue, UoM, InitialStock, CompanyID, CreatedBy, ItemCreateDate, IsActive)
              VALUES (@hsCode, @description, @unitPrice, @purchaseTaxValue, @salesTaxValue, @uom, @initialStock, @companyId, @createdBy, GETDATE(), 1)
            `),
      },
      rows
    );

    sendImportResult(res, result);
  } catch (error) {
    console.error("Error importing items:", error);
    res.status(500).json({
      success: false,
      message: "Failed to import items. Nothing was saved.",
      errors: [],
      error: error.message,
    });
  }
});

app.post("/api/customers/bulk", authenticateToken, async (req, res) => {
  try {
    if (!isDbConnected) {
      return res
        .status(503)
        .json({ success: false, message: "Database not connected", errors: [] });
    }

    const companyId = importCompanyId(req);
    const pool = await sql.connect(dbConfig);
    const rows = req.body && req.body.rows;

    const result = await runImport(
      pool,
      {
        kind: "customer",
        fields: [
          { field: "buyerNTNCNIC", label: "BuyerNTNCNIC", required: true, maxLength: 20 },
          { field: "buyerNIC", label: "BuyerNIC", maxLength: 20 },
          { field: "buyerNTN", label: "BuyerNTN", maxLength: 50 },
          { field: "buyerBusinessName", label: "BuyerBusinessName", required: true, maxLength: 100 },
          { field: "buyerProvince", label: "BuyerProvince", required: true, maxLength: 50 },
          { field: "buyerAddress", label: "BuyerAddress", required: true, maxLength: 255 },
          { field: "buyerRegistrationType", label: "BuyerRegistrationType", required: true, maxLength: 20 },
          { field: "buyerRegistrationNo", label: "BuyerRegistrationNo", maxLength: 50 },
          { field: "buyerEmail", label: "BuyerEmail", maxLength: 100 },
          { field: "buyerCellphone", label: "BuyerCellphone", maxLength: 20 },
          { field: "contactPersonName", label: "ContactPersonName", maxLength: 255 },
        ],
        keyLabel: "BuyerNTNCNIC",
        keyOf: (row) => normaliseKey(row.buyerNTNCNIC),
        findDuplicate: (db, row) => findDuplicateCustomer(db, companyId, row),
        describeExisting: (existing) =>
          `${existing.Buyer_Business_Name} (${existing.Buyer_NTNCNIC})`,
        insertRow: (request, row) =>
          request
            .input("companyId", sql.UniqueIdentifier, companyId)
            .input("buyerNTNCNIC", sql.NVarChar(20), importText(row.buyerNTNCNIC))
            .input("buyerNIC", sql.NVarChar(20), importText(row.buyerNIC))
            .input("buyerNTN", sql.NVarChar(50), importText(row.buyerNTN))
            .input("buyerBusinessName", sql.NVarChar(100), importText(row.buyerBusinessName))
            .input("buyerProvince", sql.NVarChar(50), importText(row.buyerProvince))
            .input("buyerAddress", sql.NVarChar(255), importText(row.buyerAddress))
            .input("buyerRegistrationType", sql.NVarChar(20), importText(row.buyerRegistrationType))
            .input("buyerRegistrationNo", sql.NVarChar(50), importText(row.buyerRegistrationNo))
            .input("buyerEmail", sql.NVarChar(100), importText(row.buyerEmail))
            .input("buyerCellphone", sql.NVarChar(20), importText(row.buyerCellphone))
            .input("contactPersonName", sql.NVarChar(255), importText(row.contactPersonName))
            .input("businessActivity", sql.NVarChar(sql.MAX), JSON.stringify(row.businessActivity || []))
            .input("sector", sql.NVarChar(sql.MAX), JSON.stringify(row.sector || [])).query(`
              INSERT INTO Customers (
                CompanyID, Buyer_NTNCNIC, Buyer_NIC, Buyer_NTN, Buyer_Business_Name, Buyer_Province,
                Buyer_Address, Buyer_RegistrationType, Buyer_RegistrationNo, Buyer_Email,
                Buyer_Cellphone, ContactPersonName, BusinessActivity, Sector, IsActive, CreatedAt, UpdatedAt
              )
              VALUES (
                @companyId, @buyerNTNCNIC, @buyerNIC, @buyerNTN, @buyerBusinessName, @buyerProvince,
                @buyerAddress, @buyerRegistrationType, @buyerRegistrationNo, @buyerEmail,
                @buyerCellphone, @contactPersonName, @businessActivity, @sector, 1, GETDATE(), GETDATE()
              )
            `),
      },
      rows
    );

    sendImportResult(res, result);
  } catch (error) {
    console.error("Error importing customers:", error);
    res.status(500).json({
      success: false,
      message: "Failed to import customers. Nothing was saved.",
      errors: [],
      error: error.message,
    });
  }
});

app.post("/api/vendors/bulk", authenticateToken, async (req, res) => {
  try {
    if (!isDbConnected) {
      return res
        .status(503)
        .json({ success: false, message: "Database not connected", errors: [] });
    }

    const companyId = importCompanyId(req);
    const pool = await sql.connect(dbConfig);
    const rows = req.body && req.body.rows;

    const result = await runImport(
      pool,
      {
        kind: "vendor",
        fields: [
          { field: "vendorName", label: "VendorName", required: true, maxLength: 255 },
          { field: "vendorNTN", label: "VendorNTN", required: true, maxLength: 50 },
          { field: "vendorCNIC", label: "VendorCNIC", maxLength: 15 },
          { field: "contactPersonName", label: "ContactPersonName", maxLength: 255 },
          { field: "vendorAddress", label: "VendorAddress", required: true, maxLength: 500 },
          { field: "vendorPhone", label: "VendorPhone", required: true, maxLength: 20 },
          { field: "vendorEmail", label: "VendorEmail", required: true, maxLength: 255 },
        ],
        keyLabel: "VendorNTN",
        keyOf: (row) => normaliseKey(row.vendorNTN),
        findDuplicate: (db, row) => findDuplicateVendor(db, companyId, row),
        describeExisting: (existing) =>
          `${existing.VendorName} (${existing.VendorNTN})`,
        insertRow: (request, row) =>
          request
            .input("companyId", sql.UniqueIdentifier, companyId)
            .input("vendorName", sql.NVarChar(255), importText(row.vendorName))
            .input("vendorNTN", sql.NVarChar(50), importText(row.vendorNTN))
            .input("vendorCNIC", sql.NVarChar(15), importText(row.vendorCNIC))
            .input("contactPersonName", sql.NVarChar(255), importText(row.contactPersonName))
            .input("vendorAddress", sql.NVarChar(500), importText(row.vendorAddress))
            .input("vendorPhone", sql.NVarChar(20), importText(row.vendorPhone))
            .input("vendorEmail", sql.NVarChar(255), importText(row.vendorEmail))
            .input("businessActivity", sql.NVarChar(sql.MAX), JSON.stringify(row.businessActivity || []))
            .input("sector", sql.NVarChar(sql.MAX), JSON.stringify(row.sector || []))
            .input("createdBy", sql.UniqueIdentifier, req.user.userId).query(`
              INSERT INTO Vendors (
                CompanyID, VendorName, VendorNTN, VendorCNIC, ContactPersonName, VendorAddress,
                VendorPhone, VendorEmail, BusinessActivity, Sector, IsActive, CreatedBy, CreatedAt, UpdatedAt
              )
              VALUES (
                @companyId, @vendorName, @vendorNTN, @vendorCNIC, @contactPersonName, @vendorAddress,
                @vendorPhone, @vendorEmail, @businessActivity, @sector, 1, @createdBy, GETDATE(), GETDATE()
              )
            `),
      },
      rows
    );

    sendImportResult(res, result);
  } catch (error) {
    console.error("Error importing vendors:", error);
    res.status(500).json({
      success: false,
      message: "Failed to import vendors. Nothing was saved.",
      errors: [],
      error: error.message,
    });
  }
});


// ---------------------------------------------------------------------------
// Duplicates already on file.
//
// The rules added on 2026-11-29 stop new duplicates, but say nothing about rows
// that were there first. This reports them so they can be cleaned up from the
// UI rather than from SQL Server Management Studio.
//
// Mounted at /api/duplicates/:target rather than /api/items/duplicates because
// /api/vendors/:id is already registered and would capture "duplicates" as an id.
// ---------------------------------------------------------------------------

const DUPLICATE_REPORTS = {
  items: {
    noun: "items",
    // Grouped on the same key the write path uses: trimmed, case-folded.
    sql: `
      WITH Keyed AS (
        SELECT
          ItemID AS id,
          LOWER(LTRIM(RTRIM(HSCode))) + '|' + LOWER(LTRIM(RTRIM(CAST(Description AS NVARCHAR(450))))) AS groupKey,
          HSCode + ' - ' + CAST(Description AS NVARCHAR(450)) AS label,
          ItemCreateDate AS createdAt
        FROM Items
        WHERE CompanyID = @companyId
      )
      SELECT k.groupKey, k.id, k.label, k.createdAt
      FROM Keyed k
      JOIN (
        SELECT groupKey FROM Keyed GROUP BY groupKey HAVING COUNT(*) > 1
      ) d ON d.groupKey = k.groupKey
      ORDER BY k.groupKey, k.createdAt
    `,
  },
  customers: {
    noun: "customers",
    sql: `
      WITH Keyed AS (
        SELECT
          CustomerID AS id,
          LOWER(LTRIM(RTRIM(Buyer_NTNCNIC))) AS groupKey,
          Buyer_Business_Name + ' (' + Buyer_NTNCNIC + ')' AS label,
          CreatedAt AS createdAt
        FROM Customers
        WHERE CompanyID = @companyId AND IsActive = 1
      )
      SELECT k.groupKey, k.id, k.label, k.createdAt
      FROM Keyed k
      JOIN (
        SELECT groupKey FROM Keyed GROUP BY groupKey HAVING COUNT(*) > 1
      ) d ON d.groupKey = k.groupKey
      ORDER BY k.groupKey, k.createdAt
    `,
  },
  vendors: {
    noun: "vendors",
    sql: `
      WITH Keyed AS (
        SELECT
          VendorID AS id,
          LOWER(LTRIM(RTRIM(VendorNTN))) AS groupKey,
          VendorName + ' (' + VendorNTN + ')' AS label,
          CreatedAt AS createdAt
        FROM Vendors
        WHERE CompanyID = @companyId AND IsActive = 1
      )
      SELECT k.groupKey, k.id, k.label, k.createdAt
      FROM Keyed k
      JOIN (
        SELECT groupKey FROM Keyed GROUP BY groupKey HAVING COUNT(*) > 1
      ) d ON d.groupKey = k.groupKey
      ORDER BY k.groupKey, k.createdAt
    `,
  },
};

app.get("/api/duplicates/:target", authenticateToken, async (req, res) => {
  try {
    const report = DUPLICATE_REPORTS[req.params.target];
    if (!report) {
      return res.status(404).json({
        success: false,
        message: "Unknown record type",
        groups: [],
      });
    }

    if (!isDbConnected) {
      return res
        .status(503)
        .json({ success: false, message: "Database not connected", groups: [] });
    }

    const companyId = importCompanyId(req);
    const pool = await sql.connect(dbConfig);
    const result = await pool
      .request()
      .input("companyId", sql.UniqueIdentifier, companyId)
      .query(report.sql);

    // Rows arrive grouped and ordered oldest first, so the first of each group
    // is the original and the rest are the copies.
    const groups = [];
    let current = null;

    for (const row of result.recordset) {
      if (!current || current.key !== row.groupKey) {
        current = { key: row.groupKey, rows: [] };
        groups.push(current);
      }
      current.rows.push({
        id: row.id,
        label: row.label,
        createdAt: row.createdAt,
      });
    }

    res.json({
      success: true,
      groups,
      message:
        groups.length === 0
          ? `No duplicate ${report.noun} found`
          : `${groups.length} duplicated ${
              groups.length === 1 ? "value" : "values"
            } across ${result.recordset.length} ${report.noun}`,
    });
  } catch (error) {
    console.error("Error finding duplicates:", error);
    res.status(500).json({
      success: false,
      message: "Failed to check for duplicates",
      groups: [],
      error: error.message,
    });
  }
});

// Start server
connectToDatabase()
  .then((connected) => {
    // The server still starts without a database so the UI can be loaded, but
    // dashboards and reports now refuse rather than invent figures.
    app.listen(PORT, () => {
      if (connected) {
        console.log(`Server running on port ${PORT} with database connection`);
      } else {
        console.log(
          `Server running on port ${PORT} WITHOUT a database connection`
        );
        console.log(
          "Note: dashboards and reports will return 503. Some other endpoints still serve demo data."
        );
      }
    });
  })
  .catch((err) => {
    console.error("Failed to start server:", err);
    process.exit(1);
  });
