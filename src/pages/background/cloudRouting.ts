import type { CloudProvider } from '../../background/sources/cloudProvider';
import { DropboxProvider } from '../../background/sources/dropbox';
import { GDriveProvider } from '../../background/sources/gdrive';
import { getAccessToken, DROPBOX_OAUTH } from '../../background/sources/oauth';
import { getGoogleAccessToken } from '../../background/sources/googleOAuth';
import { FakeCloudProvider } from '../../background/sources/fakeCloudProvider';

/** 'background' = nobody asked for this call, so its token lookup must never open sign-in UI. */
export type ProviderMode = 'interactive' | 'background';

const instances = new Map<`${'dropbox' | 'gdrive'}:${ProviderMode}`, CloudProvider>();

let override: CloudProvider | null = null;

/** TEST ONLY: force providerFor to return a scriptable fake. */
export function __setProviderOverride(p: CloudProvider | null): void {
  if (import.meta.env.VITE_QK_TEST !== '1') return;
  override = p;
}

function createProvider(id: 'dropbox' | 'gdrive', mode: ProviderMode): CloudProvider {
  if (mode === 'interactive') return id === 'dropbox' ? new DropboxProvider() : new GDriveProvider();
  return id === 'dropbox'
    ? new DropboxProvider(() => getAccessToken(DROPBOX_OAUTH, { interactive: false }))
    : new GDriveProvider(() => getGoogleAccessToken({ background: true }));
}

export function providerFor(id: 'dropbox' | 'gdrive', mode: ProviderMode = 'interactive'): CloudProvider {
  if (override) return override;
  const key = `${id}:${mode}` as const;
  let p = instances.get(key);
  if (!p) { p = createProvider(id, mode); instances.set(key, p); }
  return p;
}

export function __makeFake(id: 'dropbox' | 'gdrive'): FakeCloudProvider { return new FakeCloudProvider(id); }

/** TEST ONLY: true when a fake override is active. */
export function __hasOverride(): boolean { return override !== null; }
