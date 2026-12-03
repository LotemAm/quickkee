import { sendToSW } from './messages';

/**
 * Lock the vault. If there are pending (dirty) changes, prompt the user
 * whether to save them first. OK = save & lock, Cancel = lock without saving.
 *
 * If saving fails (error response or rejected message), the user is asked
 * before the unsaved changes are discarded. Three outcomes:
 * - nothing to save, save declined, or save succeeded: lock;
 * - save failed and the user confirms discarding: lock;
 * - save failed and the user cancels: the vault stays open.
 *
 * Resolves `true` if lock was requested, `false` if the vault was left open.
 */
export async function lockVault(dirty: boolean): Promise<boolean> {
  if (dirty && window.confirm('You have unsaved changes. Save before locking?')) {
    let saved: boolean;
    try { saved = (await sendToSW({ type: 'save' })).ok; } catch { saved = false; }
    if (!saved && !window.confirm(
      'Saving failed, so your changes are not stored yet. Lock anyway and discard unsaved changes?',
    )) return false;
  }
  await sendToSW({ type: 'lock' });
  return true;
}
