/**
 * Reading the reason off a failed response.
 *
 * Every API client in this project used to throw `HTTP error! status: 409` on a
 * non-OK response, discarding the body. That made the server's explanation --
 * "A vendor with the same NTN is already on file", "This item is used by 3
 * sales invoices" -- invisible to the user, who saw only a status code.
 */

/** Anything the API might put in a failure body. */
interface ErrorBody {
  message?: string;
  error?: string;
  errors?: unknown;
}

/**
 * The server's own explanation, or a readable fallback.
 *
 * Always resolves: a body that is empty, not JSON, or already consumed falls
 * back to the status rather than throwing a second error on top of the first.
 */
export const readErrorMessage = async (response: Response): Promise<string> => {
  try {
    const body: ErrorBody = await response.json();
    const message = body?.message || body?.error;
    if (message) {
      return message;
    }
  } catch {
    // Not JSON, or the body was already read. Fall through.
  }

  return `Request failed with status ${response.status}`;
};

/**
 * Reads a failed response as a full error payload, keeping any per-row `errors`
 * an import endpoint returned alongside the message.
 */
export const readErrorBody = async (
  response: Response
): Promise<{ message: string; errors: unknown }> => {
  try {
    const body: ErrorBody = await response.json();
    return {
      message: body?.message || body?.error || `Request failed with status ${response.status}`,
      errors: body?.errors ?? []
    };
  } catch {
    return {
      message: `Request failed with status ${response.status}`,
      errors: []
    };
  }
};
