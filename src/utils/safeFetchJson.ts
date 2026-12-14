/**
 * Fetches a URL and safely parses the response body as JSON.
 * Always reads raw text first so empty or non-JSON responses surface clear diagnostics
 * instead of "Failed to execute 'json' on 'Response': Unexpected end of JSON input".
 */
export async function safeFetchJson<T = unknown>(
  url: string,
  options?: RequestInit
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, options);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to connect to ${url}: ${detail}. Check that the backend server on port 3001 is running.`
    );
  }

  const rawText = await res.text();
  if (!rawText.trim()) {
    throw new Error(
      `Server returned an empty response (HTTP ${res.status}). Check that the backend server on port 3001 is running.`
    );
  }

  let data: T;
  try {
    data = JSON.parse(rawText) as T;
  } catch {
    const snippet = rawText.replace(/\s+/g, ' ').trim().slice(0, 220);
    throw new Error(
      `Server returned non-JSON response (HTTP ${res.status}): ${snippet}`
    );
  }

  if (!res.ok) {
    const errObj = (data && typeof data === 'object' ? data : {}) as {
      error?: unknown;
      details?: unknown;
      message?: unknown;
    };
    const msg =
      (typeof errObj.error === 'string' && errObj.error) ||
      (typeof errObj.message === 'string' && errObj.message) ||
      `Request failed (HTTP ${res.status})`;
    const details =
      typeof errObj.details === 'string' && errObj.details && errObj.details !== msg
        ? ` (${errObj.details})`
        : '';
    throw new Error(`${msg}${details}`);
  }

  return data;
}
