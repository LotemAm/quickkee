import { sha256Hex } from '../../shared/clipboard';

// The module under test registers a chrome.runtime.onMessage listener at import time,
// so chrome must be stubbed before the (dynamic) import runs.
let mod: typeof import('./index');

beforeAll(async () => {
  (globalThis as unknown as { chrome: unknown }).chrome = { runtime: { onMessage: { addListener: () => {} } } };
  mod = await import('./index');
});

// Fake clipboard behind execCommand (jsdom has none). It encodes the Chromium rule that matters here:
// `copy` writes nothing for a collapsed selection (observed in Chromium 159: it still returns true).
let clip: string;
let pasteAllowed: boolean;
let execCommand: ReturnType<typeof vi.fn<(cmd: string) => boolean>>;

function dispatchCopy(): Map<string, string> & { prevented: boolean } {
  const written = new Map<string, string>();
  const event = Object.assign(new Event('copy', { cancelable: true }),
    { clipboardData: { setData: (type: string, value: string) => { written.set(type, value); } } });
  document.dispatchEvent(event);
  return Object.assign(written, { prevented: event.defaultPrevented });
}

const textarea = () => document.getElementById('t') as HTMLTextAreaElement;

beforeEach(() => {
  document.body.innerHTML = '<textarea id="t"></textarea>';
  clip = 'sentinel';
  pasteAllowed = true;
  execCommand = vi.fn((cmd: string) => {
    const t = textarea();
    if (cmd === 'paste') {
      if (pasteAllowed) t.value = clip;
      return pasteAllowed;
    }
    if (cmd !== 'copy') return false;
    if (t.selectionStart === t.selectionEnd) return true;
    const written = dispatchCopy();
    clip = written.prevented ? written.get('text/plain') ?? clip : t.value.slice(t.selectionStart, t.selectionEnd);
    return true;
  });
  document.execCommand = execCommand;
});

test('shouldClear returns true when the clipboard hash matches the expected hash', () => {
  expect(mod.shouldClear('abc', 'abc')).toBe(true);
});

test('shouldClear returns false when the clipboard hash does not match', () => {
  expect(mod.shouldClear('abc', 'def')).toBe(false);
});

test('clearIfMatch empties the clipboard when it still holds the copied text', async () => {
  await mod.clearIfMatch(await sha256Hex('sentinel'));
  expect(clip).toBe('');
});

test('clearIfMatch leaves a clipboard holding something else alone', async () => {
  await mod.clearIfMatch(await sha256Hex('something else'));
  expect(clip).toBe('sentinel');
  expect(execCommand).not.toHaveBeenCalledWith('copy');
});

test('clearIfMatch writes nothing when the clipboard cannot be read', async () => {
  pasteAllowed = false;
  await mod.clearIfMatch(await sha256Hex('sentinel'));
  expect(clip).toBe('sentinel');
  expect(execCommand).not.toHaveBeenCalledWith('copy');
});

test('clearIfMatch leaves the textarea empty and no copy listener behind', async () => {
  await mod.clearIfMatch(await sha256Hex('sentinel'));
  expect(textarea().value).toBe('');
  const later = dispatchCopy();
  expect(later.size).toBe(0);
  expect(later.prevented).toBe(false);
});
