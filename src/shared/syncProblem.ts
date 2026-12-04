/** Cloud failures that retrying cannot fix. Transient failures (offline, 5xx, rate limit) are not problems. */
export type SyncProblem = 'remoteMissing' | 'accessDenied' | 'remoteUndecryptable';

export const SYNC_PROBLEM_TEXT: Record<SyncProblem, string> = {
  remoteMissing: 'The cloud file was deleted or moved. Your changes are saved only on this device.',
  accessDenied: 'Access to the cloud file was revoked. Your changes are saved only on this device.',
  remoteUndecryptable: 'The cloud file was re-keyed and can no longer be opened with your credentials. Your changes are saved only on this device.',
};
