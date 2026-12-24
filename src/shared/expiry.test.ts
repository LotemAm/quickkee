import { expect, test } from 'vitest';
import { formatExpiry, isPastExpiry, startOfMonth, toDateTimeInput, toMonthInput } from './expiry';

test('input values are local and keep four-digit years while a year is being typed', () => {
  expect(toMonthInput(new Date(2029, 4, 20).getTime())).toBe('2029-05');
  expect(toMonthInput(new Date('0002-05-01T00:00').getTime())).toBe('0002-05');
  expect(toDateTimeInput(new Date(2029, 4, 2, 3, 4).getTime())).toBe('2029-05-02T03:04');
});

test('startOfMonth is local midnight on the first', () => {
  expect(startOfMonth(new Date(2029, 4, 20, 12, 34, 56).getTime())).toBe(new Date(2029, 4, 1).getTime());
});

test('cards expire after their month ends, other entries at the stored time', () => {
  const expires = new Date(2029, 11, 1).getTime();
  const nextMonth = new Date(2030, 0, 1).getTime();
  expect(isPastExpiry(expires, true, nextMonth - 1)).toBe(false);
  expect(isPastExpiry(expires, true, nextMonth)).toBe(true);
  expect(isPastExpiry(expires, false, expires)).toBe(false);
  expect(isPastExpiry(expires, false, expires + 1)).toBe(true);
});

test('card expiry follows locale month/year order', () => {
  const expires = new Date(2029, 4, 1).getTime();
  expect(formatExpiry(expires, true, 'en-US')).toBe('05/2029');
  expect(formatExpiry(expires, true, 'ja-JP')).toBe('2029/05');
  expect(formatExpiry(expires, false, 'en-US')).toBe('5/1/2029');
});
