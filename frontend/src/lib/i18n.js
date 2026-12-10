// The language of the interface. English is written in the code; other
// languages are tables from the English text to theirs (src/data/<lang>.json).
// The server puts the person's choice in <html lang>, so it is known before
// anything is drawn. Changing it reloads the page.
import bg from '../data/bg.json';

const TABLES = { bg };

export const LANGUAGES = [
  ['en', 'English'],
  ['bg', 'Български'],
];

const chosen = typeof document === 'undefined' ? 'en' : document.documentElement.lang;
export const language = chosen in TABLES ? chosen : 'en';
const table = TABLES[language] ?? null;

/**
 * t('Delete') → 'Изтриване'. Parts that change are named in braces:
 * t('{count} rows', { count: 3 }). A text without a translation stays English.
 */
export function t(text, values) {
  const found = table ? table[text] : undefined;
  const result = found === undefined || found === '' ? text : found;
  if (!values) return result;
  return result.replace(/\{(\w+)\}/g, (whole, name) => (name in values ? String(values[name]) : whole));
}

/** One of two texts by number: plural(3, '{count} row', '{count} rows'). */
export function plural(count, one, many) {
  return t(count === 1 ? one : many, { count });
}
