import { lockVault } from './lockVault';
import { sendToSW, type Request } from './messages';

vi.mock('./messages', () => ({ sendToSW: vi.fn() }));

function respond(save: () => Promise<unknown> = async () => ({ ok: true })) {
  vi.mocked(sendToSW).mockImplementation(async (req: Request) =>
    (req.type === 'save' ? await save() : { ok: true }) as never);
}

const sent = () => vi.mocked(sendToSW).mock.calls.map(([req]) => req);
const saveFails = async () => ({ ok: false, error: 'saveFailed' });

beforeEach(() => {
  vi.mocked(sendToSW).mockReset();
  respond();
});
afterEach(() => { vi.restoreAllMocks(); });

test('locks without prompting when not dirty', async () => {
  const confirm = vi.spyOn(window, 'confirm');
  await expect(lockVault(false)).resolves.toBe(true);
  expect(confirm).not.toHaveBeenCalled();
  expect(sent()).toEqual([{ type: 'lock' }]);
});

test('locks without saving when the user declines to save', async () => {
  vi.spyOn(window, 'confirm').mockReturnValueOnce(false);
  await expect(lockVault(true)).resolves.toBe(true);
  expect(sent()).toEqual([{ type: 'lock' }]);
});

test('saves then locks when the save succeeds', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(true);
  await expect(lockVault(true)).resolves.toBe(true);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(sent()).toEqual([{ type: 'save' }, { type: 'lock' }]);
});

test('keeps the vault open when the save fails and the user does not discard', async () => {
  respond(saveFails);
  vi.spyOn(window, 'confirm').mockReturnValueOnce(true).mockReturnValueOnce(false);
  await expect(lockVault(true)).resolves.toBe(false);
  expect(sent()).toEqual([{ type: 'save' }]);
});

test('locks when the save fails and the user chooses to discard', async () => {
  respond(saveFails);
  vi.spyOn(window, 'confirm').mockReturnValueOnce(true).mockReturnValueOnce(true);
  await expect(lockVault(true)).resolves.toBe(true);
  expect(sent()).toEqual([{ type: 'save' }, { type: 'lock' }]);
});

test('keeps the vault open without throwing when the save message rejects', async () => {
  respond(() => Promise.reject(new Error('service worker unavailable')));
  vi.spyOn(window, 'confirm').mockReturnValueOnce(true).mockReturnValueOnce(false);
  await expect(lockVault(true)).resolves.toBe(false);
  expect(sent()).toEqual([{ type: 'save' }]);
});

test('warns that locking after a failed save discards changes', async () => {
  respond(saveFails);
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(true).mockReturnValueOnce(false);
  await lockVault(true);
  expect(confirm).toHaveBeenNthCalledWith(2, expect.stringContaining('Lock anyway'));
  expect(confirm).toHaveBeenNthCalledWith(2, expect.stringContaining('discard'));
});
