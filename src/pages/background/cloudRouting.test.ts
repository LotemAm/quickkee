import { vi } from 'vitest';
import { providerFor, __setProviderOverride, __makeFake } from './cloudRouting';
import { DropboxProvider } from '../../background/sources/dropbox';
import { GDriveProvider } from '../../background/sources/gdrive';

test('providerFor returns the matching provider impl', () => {
  expect(providerFor('dropbox')).toBeInstanceOf(DropboxProvider);
  expect(providerFor('gdrive')).toBeInstanceOf(GDriveProvider);
});

test('providerFor memoizes one instance per provider', () => {
  expect(providerFor('dropbox')).toBe(providerFor('dropbox'));
});

test.each([
  ['dropbox', DropboxProvider],
  ['gdrive', GDriveProvider],
] as const)('background %s provider is memoized separately from the interactive one', (id, Impl) => {
  const background = providerFor(id, 'background');
  expect(background).toBeInstanceOf(Impl);
  expect(providerFor(id, 'background')).toBe(background);
  expect(background).not.toBe(providerFor(id));
});

test('the test override wins in both modes', () => {
  vi.stubEnv('VITE_QK_TEST', '1');
  const fake = __makeFake('dropbox');
  try {
    __setProviderOverride(fake);
    expect(providerFor('dropbox')).toBe(fake);
    expect(providerFor('dropbox', 'background')).toBe(fake);
  } finally {
    __setProviderOverride(null);
    vi.unstubAllEnvs();
  }
});
