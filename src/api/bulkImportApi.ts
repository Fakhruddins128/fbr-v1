import { API_BASE_URL } from '../services/api';
import { ImportError } from '../utils/csvImport';

/**
 * Client for the all-or-nothing import endpoints.
 *
 * One function for all three master records, because the contract is identical:
 * post every row, and the server either takes them all or takes none and says
 * why, row by row.
 */

export type ImportTarget = 'items' | 'customers' | 'vendors';

export interface BulkImportResult {
  success: boolean;
  /** Rows written. Always 0 when success is false; the import is atomic. */
  imported: number;
  message: string;
  errors: ImportError[];
}

const authHeaders = (): Record<string, string> => {
  const token = localStorage.getItem('auth_token');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  // Super admin acting on a specific company, as the other clients do.
  const companyId = localStorage.getItem('selectedCompanyId');
  if (companyId) {
    headers['X-Company-ID'] = companyId;
  }

  return headers;
};

export const bulkImport = async (
  target: ImportTarget,
  rows: Record<string, unknown>[]
): Promise<BulkImportResult> => {
  try {
    const response = await fetch(`${API_BASE_URL}/api/${target}/bulk`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ rows })
    });

    // Read once: a Response body cannot be consumed twice, and the failure
    // body is where the per-row errors live.
    let body: Partial<BulkImportResult> = {};
    try {
      body = await response.json();
    } catch {
      body = {};
    }

    if (!response.ok || body.success === false) {
      return {
        success: false,
        imported: 0,
        message:
          body.message || `Import failed with status ${response.status}. Nothing was saved.`,
        errors: Array.isArray(body.errors) ? body.errors : []
      };
    }

    return {
      success: true,
      imported: body.imported ?? rows.length,
      message: body.message || `Imported ${body.imported ?? rows.length} rows`,
      errors: []
    };
  } catch (error) {
    // A network failure mid-request leaves the server's transaction to roll
    // back on its own, so still nothing was saved.
    return {
      success: false,
      imported: 0,
      message:
        error instanceof Error
          ? `${error.message}. Nothing was saved.`
          : 'Import failed. Nothing was saved.',
      errors: []
    };
  }
};

export default bulkImport;
