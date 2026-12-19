/**
 * Parses an ISO date or offset timestamp and returns its UTC business date at
 * midnight. Date-only inputs are interpreted as UTC calendar dates; timestamps
 * are first converted to UTC before their calendar date is selected.
 */
export function parseInvoiceDueDate(value: string | Date): Date {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error("Invoice due date must be a valid date");
    }

    return utcDateAtMidnight(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate());
  }

  const parsed = parseIsoDateInput(value);
  const date = parsed.dateOnly ? new Date(`${value}T00:00:00.000Z`) : new Date(value);
  return utcDateAtMidnight(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/**
 * Parses a funding deadline as an instant. Bare dates mean the end of that
 * UTC calendar day; timestamp inputs must include an explicit timezone.
 */
export function parseInvoiceFundingDeadline(value: string | Date): Date {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error("Funding deadline must be a valid date");
    }
    return new Date(value.getTime());
  }

  const parsed = parseIsoDateInput(value);
  if (parsed.dateOnly) {
    return new Date(`${value}T23:59:59.999Z`);
  }
  return new Date(value);
}

function parseIsoDateInput(value: string): { dateOnly: boolean } {
  const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const timestampMatch =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/.exec(
      value
    );
  const match = dateOnlyMatch ?? timestampMatch;

  if (!match) {
    throw new Error("Date must be YYYY-MM-DD or an ISO timestamp with an explicit timezone");
  }

  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const calendarDate = new Date(0);
  calendarDate.setUTCHours(0, 0, 0, 0);
  calendarDate.setUTCFullYear(year, month - 1, day);

  if (
    calendarDate.getUTCFullYear() !== year ||
    calendarDate.getUTCMonth() !== month - 1 ||
    calendarDate.getUTCDate() !== day
  ) {
    throw new Error("Date must be a valid calendar date");
  }

  if (timestampMatch) {
    const [, , , hourText, minuteText, secondText, , , , offsetHourText, offsetMinuteText] =
      timestampMatch;
    const hour = Number(hourText);
    const minute = Number(minuteText);
    const second = secondText === undefined ? 0 : Number(secondText);
    const offsetHour = offsetHourText === undefined ? 0 : Number(offsetHourText);
    const offsetMinute = offsetMinuteText === undefined ? 0 : Number(offsetMinuteText);
    const invalidOffset =
      offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0);

    if (
      hour > 23 ||
      minute > 59 ||
      second > 59 ||
      invalidOffset ||
      Number.isNaN(new Date(value).getTime())
    ) {
      throw new Error("Timestamp contains an invalid time or timezone offset");
    }
  }

  return { dateOnly: Boolean(dateOnlyMatch) };
}

function utcDateAtMidnight(year: number, month: number, day: number): Date {
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month, day);
  return date;
}

/**
 * Resolves a "date" column value (e.g. "2026-10-17") to the end of that
 * calendar day in UTC (23:59:59.999Z), since Postgres `date` columns carry
 * no time component and TypeORM returns them as bare YYYY-MM-DD strings.
 * A value that already carries a time component is returned unchanged.
 */
export function endOfDayUTC(dueDate: Date | string): Date {
  if (typeof dueDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
    return new Date(`${dueDate}T23:59:59.999Z`);
  }

  const date = new Date(dueDate);
  const isMidnightUTC =
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0;

  if (isMidnightUTC) {
    date.setUTCHours(23, 59, 59, 999);
  }

  return date;
}

/**
 * Checks whether a due date has passed, treating a date-only value as
 * expiring at the end of that day (UTC) rather than at its start.
 */
export function isPastDueDate(dueDate: Date | string, referenceDate: Date = new Date()): boolean {
  return endOfDayUTC(dueDate).getTime() < referenceDate.getTime();
}

/**
 * Resolves a date-only due date (e.g. "2026-10-17", or a Date) to the start
 * of that calendar day in UTC (00:00:00.000Z). Only the UTC calendar date of
 * a Date value is used.
 */
export function startOfDayUTC(dueDate: Date | string): Date {
  if (typeof dueDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
    return new Date(`${dueDate}T00:00:00.000Z`);
  }
  const date = new Date(dueDate);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/**
 * Secondary market trading cutoff for an invoice (issue #747): trading stops
 * when the maturity day begins, 00:00:00.000Z on the due date. Fractions are
 * tradable while `now < cutoff`; at the cutoff itself they are not.
 *
 * This is the rule listing creation, purchase, relisting and the depth book
 * all apply, and the latest instant a listing may expire. It is earlier than
 * primary investment eligibility (`isPastDueDate`, end of the due day)
 * because a secondary trade must settle before the invoice does.
 */
export function secondaryTradingCutoff(dueDate: Date | string): Date {
  return startOfDayUTC(dueDate);
}

/** Whether secondary trading in an invoice with this due date has closed. */
export function isPastSecondaryTradingCutoff(
  dueDate: Date | string | null | undefined,
  now: Date
): boolean {
  if (!dueDate) return false;
  return now.getTime() >= secondaryTradingCutoff(dueDate).getTime();
}
