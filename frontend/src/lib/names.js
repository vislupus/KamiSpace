// The names of months and weekdays in the language of the interface.
import * as calendar from './bgcalendar.js';
import { t } from './i18n.js';

export const MONTHS = calendar.MONTHS.map((name) => t(name));
export const WEEKDAYS = calendar.WEEKDAYS.map((name) => t(name));
export const WEEKDAYS_LONG = calendar.WEEKDAYS_LONG.map((name) => t(name));
