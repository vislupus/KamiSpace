import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatDate, formatDateTime, formatDayMonth, setDateStyle } from '../src/lib/bgcalendar.js';
import bg from '../src/data/bg.js';
import { formatNumber, parseNumber, setNumberStyle } from '../src/lib/format.js';
import { plural, t } from '../src/lib/i18n.js';

// Between groups of digits stands a no-break space, so a number never wraps.
const nb = (text) => text.replaceAll(' ', '\u00a0');
const style = (thousands, decimal) => ({ style: { thousands, decimal } });

test('with a space, digits are grouped from 10 000 on', () => {
  const write = (value) => formatNumber(value, style('space', 'comma'));
  assert.equal(write(0), '0');
  assert.equal(write(999), '999');
  assert.equal(write(9999), '9999');
  assert.equal(write(10000), nb('10 000'));
  assert.equal(write(1234567), nb('1 234 567'));
  assert.equal(write(9999.5), '9999,5');
  assert.equal(write(12345.678), nb('12 345,678'));
  assert.equal(write(-10000), nb('−10 000'));
  assert.equal(write(-9999), '−9999');
});

test('a comma or a dot between thousands starts at 1000', () => {
  assert.equal(formatNumber(999, style('comma', 'dot')), '999');
  assert.equal(formatNumber(1000, style('comma', 'dot')), '1,000');
  assert.equal(formatNumber(1234567.89, style('comma', 'dot')), '1,234,567.89');
  assert.equal(formatNumber(1000, style('dot', 'comma')), '1.000');
  assert.equal(formatNumber(1234567.89, style('dot', 'comma')), '1.234.567,89');
});

test('no sign between thousands, and either decimal sign', () => {
  assert.equal(formatNumber(1234567.5, style('none', 'comma')), '1234567,5');
  assert.equal(formatNumber(1234567.5, style('none', 'dot')), '1234567.5');
  assert.equal(formatNumber(10000.25, style('space', 'dot')), nb('10 000.25'));
});

test('decimals: trailing zeros go, minus zero has no sign, what is no number is empty', () => {
  assert.equal(formatNumber(1.5, style('space', 'comma')), '1,5');
  assert.equal(formatNumber(2.0, style('space', 'comma')), '2');
  assert.equal(formatNumber(1.23456, { decimals: 2, ...style('space', 'comma') }), '1,23');
  assert.equal(formatNumber(-0.0000001, { decimals: 2, ...style('space', 'comma') }), '0');
  assert.equal(formatNumber('abc'), '');
  assert.equal(formatNumber(Infinity), '');
});

test('the chosen style is used when none is given', () => {
  setNumberStyle({ thousands: 'comma', decimal: 'dot' });
  assert.equal(formatNumber(1234567.5), '1,234,567.5');
  setNumberStyle({ thousands: 'nonsense', decimal: 'nonsense' });
  assert.equal(formatNumber(1234567.5), '1,234,567.5');
  setNumberStyle({ thousands: 'space', decimal: 'comma' });
  assert.equal(formatNumber(1234567.5), nb('1 234 567,5'));
});

test('typed numbers are read in the chosen way and in the other one', () => {
  const comma = { thousands: 'space', decimal: 'comma' };
  assert.equal(parseNumber('1 234,5', comma), 1234.5);
  assert.equal(parseNumber('1234.5', comma), 1234.5);
  assert.equal(parseNumber('1,234.5', comma), 1234.5);
  assert.equal(parseNumber('1.234,5', comma), 1234.5);
  assert.equal(parseNumber('−3', comma), -3);
  assert.equal(parseNumber('12,5', comma), 12.5);
  // A single dot followed by three digits is somebody's decimal dot here…
  assert.equal(parseNumber('1.234', comma), 1.234);
  // …but a thousands dot for the person who chose dots between thousands.
  assert.equal(parseNumber('1.234', { thousands: 'dot', decimal: 'comma' }), 1234);
  assert.equal(parseNumber('12.345.678', comma), 12345678);

  const dot = { thousands: 'comma', decimal: 'dot' };
  assert.equal(parseNumber('1,234.5', dot), 1234.5);
  assert.equal(parseNumber('1,234', dot), 1234);
  assert.equal(parseNumber('1,5', dot), 1.5);
  assert.equal(parseNumber('10 000.25', dot), 10000.25);

  assert.equal(parseNumber('', comma), null);
  assert.equal(parseNumber('abc', comma), null);
  assert.equal(parseNumber('1,2,3x', comma), null);
});

test('dates with dots, slashes or the month in words', () => {
  try {
    setDateStyle('slashes');
    assert.equal(formatDate('2026-12-24'), '24/12/2026');
    assert.equal(formatDate('2026-01-05'), '05/01/2026');
    assert.equal(formatDayMonth('2026-01-05'), '05/01');
    assert.equal(formatDateTime('2026-12-24T09:05'), '24/12/2026 09:05');

    setDateStyle('words');
    assert.equal(formatDate('2026-12-24'), '24 December 2026');
    assert.equal(formatDate('2026-01-05'), '5 January 2026');
    assert.equal(formatDayMonth('2026-01-05'), '5 January');
    assert.equal(formatDateTime('2026-12-24T09:05'), '24 December 2026 09:05');

    const months = 'януари февруари март април май юни юли август септември октомври ноември декември'.split(' ');
    setDateStyle('words', months);
    assert.equal(formatDate('2026-12-24'), '24 декември 2026');

    setDateStyle('something else');
    assert.equal(formatDate('2026-12-24'), '24.12.2026');
  } finally {
    setDateStyle('dots');
  }
});

test('without a language the texts stay English, with their values filled in', () => {
  assert.equal(t('Delete'), 'Delete');
  assert.equal(t('“{page}” moved to the recycle bin', { page: 'Notes' }), '“Notes” moved to the recycle bin');
  assert.equal(t('{a} and {b}', { a: 1 }), '1 and {b}');
  assert.equal(plural(1, '{count} page', '{count} pages'), '1 page');
  assert.equal(plural(3, '{count} page', '{count} pages'), '3 pages');
});

test('every Bulgarian text keeps the changing parts and the spaces at the ends of the English one', () => {
  const parts = (text) => (text.match(/\{\w+\}/g) ?? []).sort().join(' ');
  const entries = Object.entries(bg);
  assert.ok(entries.length > 1000);
  for (const [english, bulgarian] of entries) {
    assert.equal(typeof bulgarian, 'string', english);
    assert.notEqual(bulgarian.trim(), '', english);
    assert.equal(parts(bulgarian), parts(english), english);
    assert.equal(/^\s/.test(bulgarian), /^\s/.test(english), english);
    assert.equal(/\s$/.test(bulgarian), /\s$/.test(english), english);
  }
  assert.equal(bg.Delete, 'Изтриване');
  assert.equal(bg.Settings, 'Настройки');
});
