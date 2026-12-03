import { saveHandle, ensurePermission, saveKeyHandle, loadKeyHandle, saveStagedHandle } from '../background/fileHandle';
export async function pickAndStoreDb(): Promise<string> {
  // @ts-expect-error experimental
  const [handle] = await window.showOpenFilePicker({
    types: [{ description: 'KeePass', accept: { 'application/octet-stream': ['.kdbx'] } }] });
  // Request readwrite here, inside the picker's user gesture. The service worker
  // cannot prompt for file permission, so the grant must be obtained in the page.
  await ensurePermission(handle, 'readwrite');
  await saveHandle(handle); return handle.name;
}

/** Pick a destination for a new database. The handle is staged (not the live
 * selection) until the worker has created and opened the new database. */
export async function pickAndStoreNewDb(): Promise<string> {
  // @ts-expect-error experimental
  const h = await window.showSaveFilePicker({
    suggestedName: 'QuickKee.kdbx',
    types: [{ description: 'KeePass', accept: { 'application/octet-stream': ['.kdbx'] } }],
  });
  await ensurePermission(h, 'readwrite');
  await saveStagedHandle('db', h); return h.name;
}
// Pick a key file and persist its handle (a reference to the file, not its bytes).
// The name is shown in the UI; bytes are re-read on demand at unlock time.
export async function pickKeyFile(): Promise<string> {
  // @ts-expect-error experimental
  const [h] = await window.showOpenFilePicker();
  await ensurePermission(h, 'read');
  await saveKeyHandle(h);
  return h.name as string;
}

/** Pick a destination for a generated key file. The handle is staged (not the
 * live key-file selection) until the new database has been created and opened. */
export async function pickAndStoreNewKeyFile(): Promise<string> {
  // @ts-expect-error experimental
  const h = await window.showSaveFilePicker({
    suggestedName: 'QuickKee.key',
    types: [{ description: 'KeePass key file', accept: { 'application/octet-stream': ['.key'] } }],
  });
  await ensurePermission(h, 'readwrite');
  await saveStagedHandle('keyfile', h); return h.name;
}

// Re-read bytes from the stored key-file handle. Returns null if no handle is
// stored or permission can no longer be obtained (caller should ask to re-pick).
export async function readStoredKeyBytes(): Promise<number[] | null> {
  const h = await loadKeyHandle();
  if (!h) return null;
  if (!(await ensurePermission(h, 'read'))) return null;
  const buf = await (await h.getFile()).arrayBuffer();
  return Array.from(new Uint8Array(buf));
}
