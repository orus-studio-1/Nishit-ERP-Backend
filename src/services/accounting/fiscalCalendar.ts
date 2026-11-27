// Fiscal years and periods are calendar days in the business's time zone (India: 1 Apr – 31 Mar).
// Boundaries are stored as UTC timestamps of the calendar day: a year runs from YYYY-04-01T00:00Z
// to (YYYY+1)-03-31T23:59:59.999Z, and each period covers whole calendar months the same way.
//
// A posting is matched by its calendar day in the business time zone, not by its raw timestamp,
// so an invoice created at 9 PM on 31 March in India belongs to March (old year), and nothing
// depends on the time zone of the server or of the machine that created the year.

export const BUSINESS_TIME_ZONE = process.env.APP_TIMEZONE || 'Asia/Kolkata';
const DAY_MS = 86_400_000;

/** "YYYY-MM-DD" of a timestamp in the business time zone. */
export function businessDay(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

/** The posting's calendar day as a UTC-midnight Date, comparable with fiscal year / period boundaries. */
export function postingDayKey(date: Date): Date {
  return new Date(`${businessDay(date)}T00:00:00.000Z`);
}

/** Parses a "YYYY-MM-DD" (or full ISO) date to the UTC midnight of that calendar day. */
export function calendarDayStart(value: string | Date): Date {
  const text = typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10);
  const date = new Date(`${text}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid date "${value}"`);
  return date;
}

/** Last instant (23:59:59.999Z) of the calendar day. */
export function calendarDayEnd(value: string | Date): Date {
  return new Date(calendarDayStart(value).getTime() + DAY_MS - 1);
}

/** Monthly periods covering [start, end] (both calendar-day boundaries). */
export function monthlyPeriods(start: Date, end: Date) {
  const periods: Array<{ name: string; startDate: Date; endDate: Date }> = [];
  let cursor = new Date(start);
  while (cursor <= end) {
    const nextMonth = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
    const periodEnd = new Date(Math.min(nextMonth.getTime() - 1, end.getTime()));
    periods.push({
      name: cursor.toLocaleString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' }),
      startDate: new Date(cursor),
      endDate: periodEnd,
    });
    cursor = nextMonth;
  }
  return periods;
}

/** The Indian financial year (1 Apr – 31 Mar) that contains the posting's calendar day. */
export function indianFiscalYearFor(date: Date) {
  const day = postingDayKey(date);
  const startYear = day.getUTCMonth() >= 3 ? day.getUTCFullYear() : day.getUTCFullYear() - 1;
  const startDate = new Date(Date.UTC(startYear, 3, 1));
  const endDate = new Date(Date.UTC(startYear + 1, 3, 1) - 1);
  return { name: `FY ${startYear}-${String(startYear + 1).slice(-2)}`, startDate, endDate };
}
