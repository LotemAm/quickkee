import { expect, test } from 'vitest';
import { cardExpiryFromMonthInput, endOfCardMonth, formatExpiry, isPastExpiry, toDateTimeInput, toMonthInput } from './expiry';

test('legacy inputs are local and keep four-digit years', () => {
  expect(toMonthInput(new Date(2029, 4, 20).getTime())).toBe('2029-05');
  expect(toMonthInput(new Date('0002-05-01T00:00').getTime())).toBe('0002-05');
  expect(toDateTimeInput(new Date(2029, 4, 2, 3, 4).getTime())).toBe('2029-05-02T03:04');
});

test.each([
  ['2027-01', '2027-01-31T23:59:59.000Z'],
  ['2028-02', '2028-02-29T23:59:59.000Z'],
  ['2029-02', '2029-02-28T23:59:59.000Z'],
  ['2029-12', '2029-12-31T23:59:59.000Z'],
  ['0002-05', '0002-05-31T23:59:59.000Z'],
])('card month %s is stored and read as UTC month-end', (month, iso) => {
  const expires = cardExpiryFromMonthInput(month);
  expect(new Date(expires).toISOString()).toBe(iso);
  expect(toMonthInput(expires)).toBe(month);
  expect(endOfCardMonth(expires)).toBe(expires);
  expect(isPastExpiry(expires, true, expires - 1)).toBe(false);
  expect(isPastExpiry(expires, true, expires)).toBe(false);
  expect(isPastExpiry(expires, true, expires + 1)).toBe(true);
});

test('a local date converted to a card keeps its displayed month', () => {
  expect(endOfCardMonth(new Date(2029, 4, 20, 12, 34, 56).getTime()))
    .toBe(Date.parse('2029-05-31T23:59:59Z'));
});

test('untouched legacy cards still expire after their local month ends', () => {
  const expires = new Date(2029, 11, 1).getTime();
  const nextMonth = new Date(2030, 0, 1).getTime();
  expect(isPastExpiry(expires, true, nextMonth - 1)).toBe(false);
  expect(isPastExpiry(expires, true, nextMonth)).toBe(true);
  expect(isPastExpiry(expires, false, expires)).toBe(false);
  expect(isPastExpiry(expires, false, expires + 1)).toBe(true);
});

test('card expiry follows locale month/year order without shifting UTC month, login stays local', () => {
  const expires = cardExpiryFromMonthInput('2029-05');
  expect(formatExpiry(expires, true, 'en-US')).toBe('05/2029');
  expect(formatExpiry(expires, true, 'ja-JP')).toBe('2029/05');
  expect(formatExpiry(new Date(2029, 4, 1).getTime(), false, 'en-US')).toBe('5/1/2029');
  const local = new Date(expires);
  const localMonth = String(local.getMonth() + 1).padStart(2, '0');
  expect(toDateTimeInput(expires).startsWith(`${local.getFullYear()}-${localMonth}-`)).toBe(true);
});
