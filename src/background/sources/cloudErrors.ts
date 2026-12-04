import type { SyncProblem } from '../../shared/syncProblem';

export class CloudPermanentError extends Error {
  constructor(readonly problem: SyncProblem) { super(problem); this.name = 'CloudPermanentError'; }
}

const DROPBOX_MISSING = /^(path\/not_found|path_lookup\/not_found|path\/not_file)/;
// Drive answers 403 for real denials and for rate or quota limits; only the former is permanent.
const GDRIVE_LIMIT = /rateLimitExceeded|quotaExceeded|dailyLimitExceeded|RESOURCE_EXHAUSTED/i;

/** The JSON error body, or null. Reads a clone so the response stays readable. */
async function errorBody<T>(res: Response): Promise<T | null> {
  try { return await res.clone().json() as T | null; } catch { return null; }
}

/** Returns a permanent problem for a failed Dropbox response, else null (leave generic). Never throws. */
export async function dropboxFailure(res: Response): Promise<SyncProblem | null> {
  if (res.status === 403) return 'accessDenied';
  if (res.status !== 409) return null;
  const summary = (await errorBody<{ error_summary?: unknown }>(res))?.error_summary;
  return typeof summary === 'string' && DROPBOX_MISSING.test(summary) ? 'remoteMissing' : null;
}

/** Same for Google Drive. 401 and 429/5xx and rate-limit 403 return null. */
export async function gdriveFailure(res: Response): Promise<SyncProblem | null> {
  if (res.status === 404) return 'remoteMissing';
  if (res.status !== 403) return null;
  const body = await errorBody<{ error?: { status?: unknown; errors?: { reason?: unknown }[] } }>(res);
  // An unreadable 403 stays transient: wrongly stopping uploads is worse than retrying.
  if (!body) return null;
  const hints = [body.error?.errors?.[0]?.reason, body.error?.status];
  return hints.some(hint => typeof hint === 'string' && GDRIVE_LIMIT.test(hint)) ? null : 'accessDenied';
}
