import { act, cleanup, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { Request } from '../../shared/messages';
import type { EntrySummary } from '../../shared/entry';
import { SYNC_PROBLEM_TEXT, type SyncProblem } from '../../shared/syncProblem';

const mocks = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../../shared/messages', () => ({ sendToSW: mocks.send }));
vi.mock('../../shared/UnlockScreen', () => ({ UnlockScreen: () => <button>Unlock</button> }));
vi.mock('../../shared/settings', () => ({ loadSettings: async () => ({ theme: 'system', clipboardClearSeconds: 30 }) }));
vi.mock('../../shared/theme', () => ({ applyTheme: vi.fn() }));
vi.mock('../../shared/createDraft', () => ({ loadDraft: async () => null }));
vi.mock('../../shared/useClipboardTimer', () => ({ useClipboardTimer: () => ({ copy: vi.fn(), state: null }) }));
import { Popup } from './Popup';

function event() {
  const listeners = new Set<(message?: unknown) => void>();
  return { addListener: (fn: (message?: unknown) => void) => listeners.add(fn),
    removeListener: (fn: (message?: unknown) => void) => listeners.delete(fn),
    fire: (message?: unknown) => [...listeners].forEach(fn => fn(message)) };
}
let onMessage: ReturnType<typeof event>;
// One matching entry keeps the popup on its list instead of opening the create form.
const entry: EntrySummary = { id: 'e1', title: 'Login', username: 'alice', url: 'https://example.test',
  expired: false, isCard: false, hasTotp: false, totpPeriod: null, hasAttachments: false };

function renderWithStatus(status: { online?: boolean; needsReconnect?: boolean | SyncProblem }) {
  mocks.send.mockImplementation(async (request: Request) => {
    if (request.type === 'getSyncStatus') return { ok: true, source: 'cloud', pendingUpload: true, online: true, ...status };
    if (request.type === 'getTree') return { ok: true, tree: { groupId: 'root', name: 'Root', entries: [], children: [] } };
    if (request.type === 'getEntriesForUrl') return { ok: true, entries: [entry] };
    return { ok: true };
  });
  render(<Popup />);
  act(() => onMessage.fire({ type: 'snapshot', snapshot: {
    workerIdentity: 'worker', generation: 1, sequence: 1, locked: false, dirty: false,
  } }));
}

beforeEach(() => {
  onMessage = event();
  mocks.send.mockReset();
  vi.stubGlobal('chrome', { runtime: { id: 'own', getURL: (path: string) => path,
    connect: () => ({ onMessage, onDisconnect: event(), postMessage: vi.fn(), disconnect: vi.fn() }) },
  tabs: { query: async () => [{ id: 1, url: 'https://example.test' }], onActivated: event(), onUpdated: event() } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test.each([
  ['remoteMissing', true, 'deleted or moved'],
  ['accessDenied', true, 'was revoked'],
  ['remoteUndecryptable', true, 're-keyed'],
  ['remoteMissing', false, 'deleted or moved'],
] as const)('%s is named on the sync badge (online %s)', async (problem, online, phrase) => {
  renderWithStatus({ online, needsReconnect: problem });
  const badge = await screen.findByRole('img', { name: new RegExp(phrase) });
  expect(badge).toHaveAttribute('title', SYNC_PROBLEM_TEXT[problem]);
  expect(screen.queryByTitle('Pending upload')).not.toBeInTheDocument();
  expect(screen.queryByTitle(/Offline|sign-in expired/)).not.toBeInTheDocument();
});

test.each([
  [{}, 'Pending upload'],
  [{ needsReconnect: true }, 'Cloud sign-in expired — reconnect in Settings'],
  [{ online: false }, 'Offline — changes will sync later'],
])('without a problem %o keeps the %s badge', async (status, title) => {
  renderWithStatus(status);
  expect(await screen.findByTitle(title)).toBeInTheDocument();
  expect(screen.queryByTitle(/cloud file/)).not.toBeInTheDocument();
});
