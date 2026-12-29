import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TotpCodeDisplay, TotpSetup } from './TotpSetup';

beforeEach(() => {
  vi.stubGlobal('chrome', { runtime: { sendMessage: vi.fn() } });
});

test('accepts a manual setup key with entry-derived defaults', () => {
  const onChange = vi.fn();
  render(<TotpSetup initialConfig={null} issuer="GitHub" account="octocat" onChange={onChange} />);
  fireEvent.change(screen.getByLabelText('TOTP setup key or URI'), { target: { value: 'jbsw y3dp-ehpk3pxp' } });
  expect(onChange).toHaveBeenLastCalledWith({
    secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30,
    issuer: 'GitHub', account: 'octocat',
  }, null);
});

test('keeps invalid input visible and reports a specific error', () => {
  const onChange = vi.fn();
  render(<TotpSetup initialConfig={null} issuer="GitHub" account="octocat" onChange={onChange} />);
  const input = screen.getByLabelText('TOTP setup key or URI');
  const hotp = 'otpauth://hotp/GitHub:octocat?secret=JBSWY3DPEHPK3PXP&counter=1';
  fireEvent.change(input, { target: { value: hotp } });
  expect((input as HTMLInputElement).value).toBe(hotp);
  expect(screen.getByRole('alert').textContent).toContain('Only TOTP');
  expect(onChange).toHaveBeenLastCalledWith(null, expect.stringContaining('Only TOTP'));
});

test('compact mode starts with an add button when no authenticator is configured', () => {
  render(<TotpSetup compact initialConfig={null} issuer="GitHub" account="octocat" onChange={vi.fn()} />);

  expect(screen.queryByLabelText('TOTP setup key or URI')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Add Authenticator code' }));
  expect(screen.getByLabelText('TOTP setup key or URI')).toBeTruthy();
});

test.each([true, false])('removal waits for consent and hides the setup key (compact=%s)', compact => {
  const onChange = vi.fn();
  const secret = 'JBSWY3DPEHPK3PXP';
  render(<TotpSetup compact={compact} initialConfig={null} issuer="Acme" account="alice" onChange={onChange} />);
  if (compact) fireEvent.click(screen.getByRole('button', { name: 'Add Authenticator code' }));
  fireEvent.change(screen.getByLabelText('TOTP setup key or URI'), { target: { value: secret } });
  onChange.mockClear();
  const remove = screen.getByRole('button', { name: 'Remove TOTP' });
  fireEvent.click(remove);
  expect(screen.getByRole('alertdialog').textContent).not.toContain(secret);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(onChange).not.toHaveBeenCalled();
  expect((screen.getByLabelText('TOTP setup key or URI') as HTMLInputElement).value).toBe(secret);
  fireEvent.click(remove);
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  expect(onChange).toHaveBeenCalledExactlyOnceWith(null, null);
  expect(screen.queryByRole('button', { name: 'Remove TOTP' })).toBeNull();
});

test('places an optional action immediately beside the authenticator input', () => {
  render(<TotpSetup initialConfig={null} issuer="GitHub" account="octocat" onChange={vi.fn()}
    inputAction={<button aria-label="Scan page QR" />} />);

  const input = screen.getByLabelText('TOTP setup key or URI');
  expect(input.nextElementSibling).toBe(screen.getByRole('button', { name: 'Scan page QR' }));
});

test('compact mode shows an existing code and keeps its URI under TOTP settings', async () => {
  const sendMessage = chrome.runtime.sendMessage as unknown as ReturnType<typeof vi.fn>;
  sendMessage.mockResolvedValue({ ok: true, code: '123456', period: 30, expiresAt: Date.now() + 30_000 });
  render(<TotpSetup compact showPreview initialConfig={{
    secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30,
    issuer: 'GitHub', account: 'octocat',
  }} issuer="GitHub" account="octocat" onChange={vi.fn()} onCopy={vi.fn()} />);

  expect(screen.queryByLabelText('TOTP setup key or URI')).toBeNull();
  expect(await screen.findByText('123456')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'TOTP settings' }));
  expect(screen.getByLabelText('TOTP setup key or URI')).toBeTruthy();
});

test('manual code display requests and renders only the current code with a progress bar', async () => {
  const sendMessage = chrome.runtime.sendMessage as unknown as ReturnType<typeof vi.fn>;
  sendMessage.mockResolvedValue({ ok: true, code: '123456', period: 30, expiresAt: Date.now() + 30_000 });
  render(<TotpCodeDisplay entryId="entry-1" onCopy={vi.fn()} />);
  expect((await screen.findByText('123456')).textContent).toBe('123456');
  expect(screen.getByRole('progressbar').getAttribute('aria-label')).toBe('TOTP time remaining');
  await waitFor(() => expect(sendMessage).toHaveBeenCalledWith({ type: 'getTotpCode', entryId: 'entry-1' }));
});
