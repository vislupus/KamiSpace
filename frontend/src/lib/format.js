// How numbers are written for this person: the sign between groups of three
// digits and the sign before the decimals. Dates are in bgcalendar.js.
const GROUP = { space: ' ', comma: ',', dot: '.', none: '' };
const DECIMAL = { comma: ',', dot: '.' };

const current = { thousands: 'space', decimal: 'comma' };

export function setNumberStyle({ thousands, decimal } = {}) {
  if (thousands in GROUP) current.thousands = thousands;
  if (decimal in DECIMAL) current.decimal = decimal;
}

export function decimalMark() {
  return DECIMAL[current.decimal];
}

/**
 * 1234.5 → "1234,5", 12345.678 → "12 345,678".
 * With a space, digits are grouped from five digits on (9999, 10 000), which
 * is how it is written in Bulgarian; with a comma or a dot, from four (1,000).
 */
export function formatNumber(value, { decimals = 6, style = current } = {}) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '';
  if (Math.abs(number) >= 1e21) return String(number);
  let [whole, fraction = ''] = Math.abs(number).toFixed(decimals).split('.');
  fraction = fraction.replace(/0+$/, '');
  const sign = number < 0 && (Number(whole) !== 0 || fraction) ? '−' : '';
  const group = GROUP[style.thousands] ?? '';
  const from = style.thousands === 'space' ? 5 : 4;
  if (group && whole.length >= from) whole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, group);
  return `${sign}${whole}${fraction ? DECIMAL[style.decimal] + fraction : ''}`;
}

/**
 * What a person typed as a number, in their own way of writing or the other
 * one: "1 234,5", "1,234.5", "1234.5", "−3". null when it is no number.
 */
export function parseNumber(text, style = current) {
  let value = String(text ?? '')
    .trim()
    .replace(/[\s  ']/g, '')
    .replace(/[−–]/g, '-');
  if (!value) return null;
  const mark = DECIMAL[style.decimal];
  const other = mark === ',' ? '.' : ',';
  if (value.includes(mark) && value.includes(other)) {
    // Both signs: the one that comes last is the decimal sign.
    const decimal = value.lastIndexOf(mark) > value.lastIndexOf(other) ? mark : other;
    value = value.split(decimal === ',' ? '.' : ',').join('').replace(decimal, '.');
  } else if (value.includes(other)) {
    // Only the other sign. Groups of exactly three digits after each one
    // ("12.345.678", or "1.234" when that sign separates thousands) are
    // thousands; anything else is somebody used to the other decimal sign.
    const grouped = new RegExp(`^-?\\d{1,3}(\\${other}\\d{3})+$`).test(value);
    const isGroupSign = GROUP[style.thousands] === other || value.split(other).length > 2;
    value = grouped && isGroupSign ? value.split(other).join('') : value.replace(other, '.');
  } else {
    value = value.replace(mark, '.');
  }
  if (!/^-?(\d+\.?\d*|\.\d+)$/.test(value)) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
