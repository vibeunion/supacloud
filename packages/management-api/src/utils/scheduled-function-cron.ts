const MAX_CRON_EXPRESSION_LENGTH = 256;
const CRON_FIELD_BOUNDS = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
] as const;
const CRON_PART_PATTERN = /^(\*|([0-9]+)(?:-([0-9]+))?)(?:\/([0-9]+))?$/;

interface CronRange {
  start: number;
  end: number;
  step: number;
}

interface ParsedCron {
  fields: CronRange[][];
  dayOfMonthWildcard: boolean;
  dayOfWeekWildcard: boolean;
}

function boundedInteger(input: string, minimum: number, maximum: number): number | null {
  const parsed = Number(input);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum
    ? parsed
    : null;
}

function cronRange(part: string, minimum: number, maximum: number): CronRange | null {
  const match = CRON_PART_PATTERN.exec(part);
  if (!match) return null;
  const start = match[1] === "*" ? minimum : boundedInteger(match[2], minimum, maximum);
  const end = match[1] === "*"
    ? maximum
    : match[3] === undefined ? start : boundedInteger(match[3], minimum, maximum);
  const step = match[4] === undefined ? 1 : boundedInteger(match[4], 1, maximum - minimum + 1);
  if (start === null || end === null || step === null || start > end) return null;
  return { start, end, step };
}

function cronField(field: string, minimum: number, maximum: number): CronRange[] | null {
  const parts = field.split(",");
  if (parts.length > maximum - minimum + 1 || parts.some((part) => part.length === 0)) return null;
  const ranges = parts.map((part) => cronRange(part, minimum, maximum));
  return ranges.some((range) => range === null) ? null : ranges as CronRange[];
}

function parsedCron(expression: unknown): ParsedCron | null {
  if (typeof expression !== "string" || !expression || expression.length > MAX_CRON_EXPRESSION_LENGTH) return null;
  const rawFields = expression.trim().split(/\s+/);
  if (rawFields.length !== CRON_FIELD_BOUNDS.length) return null;
  const fields = rawFields.map((field, index) => {
    const [minimum, maximum] = CRON_FIELD_BOUNDS[index];
    return cronField(field, minimum, maximum);
  });
  if (fields.some((field) => field === null)) return null;
  return {
    fields: fields as CronRange[][],
    dayOfMonthWildcard: rawFields[2] === "*",
    dayOfWeekWildcard: rawFields[4] === "*",
  };
}

function fieldMatches(ranges: CronRange[], value: number): boolean {
  return ranges.some((range) => value >= range.start && value <= range.end
    && (value - range.start) % range.step === 0);
}

export function isValidScheduledFunctionCron(expression: unknown): boolean {
  return parsedCron(expression) !== null;
}

export const DEFAULT_SCHEDULE_TIMEZONE = "UTC";

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const DATE_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function timezoneFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = DATE_FORMATTERS.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
    });
    DATE_FORMATTERS.set(timeZone, formatter);
  }
  return formatter;
}

export function isValidScheduleTimezone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== "string" || !timeZone.trim() || timeZone.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timeZone.trim() });
    return true;
  } catch {
    return false;
  }
}

export function zonedDateParts(date: Date, timeZone = DEFAULT_SCHEDULE_TIMEZONE): {
  minute: number;
  hour: number;
  dayOfMonth: number;
  month: number;
  weekday: number;
} {
  if (timeZone === "UTC" || timeZone === "Etc/UTC") {
    return {
      minute: date.getUTCMinutes(),
      hour: date.getUTCHours(),
      dayOfMonth: date.getUTCDate(),
      month: date.getUTCMonth() + 1,
      weekday: date.getUTCDay(),
    };
  }
  const parts = timezoneFormatter(timeZone).formatToParts(date);
  let minute = 0;
  let hour = 0;
  let dayOfMonth = 1;
  let month = 1;
  let weekday = 0;
  for (const part of parts) {
    if (part.type === "minute") minute = Number.parseInt(part.value, 10);
    else if (part.type === "hour") hour = Number.parseInt(part.value, 10) % 24;
    else if (part.type === "day") dayOfMonth = Number.parseInt(part.value, 10);
    else if (part.type === "month") month = Number.parseInt(part.value, 10);
    else if (part.type === "weekday") weekday = WEEKDAY_MAP[part.value] ?? 0;
  }
  return { minute, hour, dayOfMonth, month, weekday };
}

function parsedCronMatches(cron: ParsedCron, date: Date, timeZone = DEFAULT_SCHEDULE_TIMEZONE): boolean {
  const [minuteField, hourField, dayOfMonthField, monthField, dayOfWeekField] = cron.fields;
  const parts = zonedDateParts(date, timeZone);
  const minuteMatches = fieldMatches(minuteField, parts.minute);
  const hourMatches = fieldMatches(hourField, parts.hour);
  const monthMatches = fieldMatches(monthField, parts.month);
  const dayOfMonthMatches = fieldMatches(dayOfMonthField, parts.dayOfMonth);
  const dayOfWeekMatches = fieldMatches(dayOfWeekField, parts.weekday)
    || (parts.weekday === 0 && fieldMatches(dayOfWeekField, 7));
  const dayMatches = !cron.dayOfMonthWildcard && !cron.dayOfWeekWildcard
    ? dayOfMonthMatches || dayOfWeekMatches
    : dayOfMonthMatches && dayOfWeekMatches;
  return minuteMatches && hourMatches && monthMatches && dayMatches;
}

export function scheduledFunctionCronMatches(
  expression: unknown,
  date: Date,
  timeZone = DEFAULT_SCHEDULE_TIMEZONE,
): boolean {
  const cron = parsedCron(expression);
  return cron ? parsedCronMatches(cron, date, timeZone) : false;
}

const MAX_NEXT_RUN_SEARCH_MINUTES = 60 * 24 * 366 * 5;

/**
 * Find the first matching minute strictly after `after`. Invalid expressions
 * return null. The bounded five-year search covers annual and leap-day cron
 * entries without allowing a malformed schedule to spin forever.
 */
export function nextScheduledFunctionRunAt(
  expression: unknown,
  after: Date,
  timeZone = DEFAULT_SCHEDULE_TIMEZONE,
): Date | null {
  const cron = parsedCron(expression);
  if (!cron) return null;
  let candidate = new Date(Math.floor(after.getTime() / 60_000) * 60_000 + 60_000);
  for (let index = 0; index < MAX_NEXT_RUN_SEARCH_MINUTES; index += 1) {
    if (parsedCronMatches(cron, candidate, timeZone)) return candidate;
    candidate = new Date(candidate.getTime() + 60_000);
  }
  return null;
}

export function listScheduledRunsBetween(
  expression: unknown,
  afterInclusive: Date,
  untilInclusive: Date,
  timeZone = DEFAULT_SCHEDULE_TIMEZONE,
  maxCount = 50,
): Date[] {
  const cron = parsedCron(expression);
  if (!cron || maxCount <= 0) return [];
  const startMs = Math.ceil(afterInclusive.getTime() / 60_000) * 60_000;
  const endMs = Math.floor(untilInclusive.getTime() / 60_000) * 60_000;
  if (endMs < startMs) return [];

  const results: Date[] = [];
  const maxSteps = Math.min(60 * 24 * 31, Math.floor((endMs - startMs) / 60_000) + 1);
  for (let step = 0; step < maxSteps && results.length < maxCount; step += 1) {
    const candidate = new Date(startMs + step * 60_000);
    if (parsedCronMatches(cron, candidate, timeZone)) {
      results.push(candidate);
    }
  }
  return results;
}
