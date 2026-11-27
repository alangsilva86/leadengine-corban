/**
 * Horário de contato para mensagens que iniciam conversa (checagem 5 de docs/outreach-guardrails.md).
 *
 * Tudo é calculado no fuso informado (do contato, senão do tenant) com Intl — sem dependências. Fechado aos
 * domingos, feriados nacionais (incluindo os pontos facultativos de Carnaval, Sexta-feira Santa e Corpus Christi,
 * por conservadorismo) e datas extras do tenant.
 */

export type TimeWindow = readonly [start: string, end: string];

export type ContactHours = {
  /** Segunda a sexta. */
  weekdays: TimeWindow;
  /** Sábado; `null` = fechado. */
  saturday: TimeWindow | null;
};

export const DEFAULT_TIMEZONE = 'America/Sao_Paulo';

export const DEFAULT_CONTACT_HOURS: ContactHours = Object.freeze({
  weekdays: ['09:00', '18:00'] as const,
  saturday: ['09:00', '13:00'] as const,
});

const DAY_MS = 86_400_000;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const parseTimeOfDay = (value: string): number | null => {
  const match = TIME_PATTERN.exec(value);
  if (!match) {
    return null;
  }
  return Number(match[1]) * 60 + Number(match[2]);
};

export const isValidTimeZone = (timeZone: string): boolean => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
};

export const resolveTimeZone = (...candidates: Array<string | null | undefined>): string => {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0 && isValidTimeZone(candidate.trim())) {
      return candidate.trim();
    }
  }
  return DEFAULT_TIMEZONE;
};

export type ZonedParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = domingo … 6 = sábado. */
  weekday: number;
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

const getFormatter = (timeZone: string): Intl.DateTimeFormat => {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
};

export const getZonedParts = (date: Date, timeZone: string): ZonedParts => {
  const parts = getFormatter(timeZone).formatToParts(date);
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const part = parts.find((entry) => entry.type === type);
    return part ? Number(part.value) : 0;
  };
  const year = read('year');
  const month = read('month');
  const day = read('day');
  return {
    year,
    month,
    day,
    hour: read('hour') % 24,
    minute: read('minute'),
    second: read('second'),
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  };
};

/** Diferença (ms) entre o relógio local no fuso e UTC naquele instante. */
const timeZoneOffsetMs = (instantMs: number, timeZone: string): number => {
  const parts = getZonedParts(new Date(instantMs), timeZone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - Math.floor(instantMs / 1000) * 1000;
};

/** Instante UTC de uma data/hora local no fuso (duas passadas para acertar transições de horário de verão). */
export const zonedTimeToUtc = (
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): Date => {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const firstOffset = timeZoneOffsetMs(guess, timeZone);
  let result = guess - firstOffset;
  const secondOffset = timeZoneOffsetMs(result, timeZone);
  if (secondOffset !== firstOffset) {
    result = guess - secondOffset;
  }
  return new Date(result);
};

const pad2 = (value: number): string => String(value).padStart(2, '0');

export const toDateKey = (year: number, month: number, day: number): string =>
  `${year}-${pad2(month)}-${pad2(day)}`;

/** Domingo de Páscoa (algoritmo anônimo gregoriano / Meeus-Jones-Butcher). */
export const easterSunday = (year: number): { month: number; day: number } => {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return { month, day };
};

const shiftDateKey = (year: number, month: number, day: number, deltaDays: number): string => {
  const shifted = new Date(Date.UTC(year, month - 1, day) + deltaDays * DAY_MS);
  return toDateKey(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate());
};

/**
 * Feriados nacionais (Lei 662/1949, Lei 6.802/1980, Lei 14.759/2023 — Consciência Negra) e os pontos facultativos
 * móveis tratados como fechados: Carnaval (segunda e terça), Sexta-feira Santa e Corpus Christi.
 */
export const brazilNationalHolidays = (year: number): Map<string, string> => {
  const holidays = new Map<string, string>([
    [toDateKey(year, 1, 1), 'Confraternização Universal'],
    [toDateKey(year, 4, 21), 'Tiradentes'],
    [toDateKey(year, 5, 1), 'Dia do Trabalho'],
    [toDateKey(year, 9, 7), 'Independência do Brasil'],
    [toDateKey(year, 10, 12), 'Nossa Senhora Aparecida'],
    [toDateKey(year, 11, 2), 'Finados'],
    [toDateKey(year, 11, 15), 'Proclamação da República'],
    [toDateKey(year, 12, 25), 'Natal'],
  ]);
  if (year >= 2024) {
    holidays.set(toDateKey(year, 11, 20), 'Dia Nacional de Zumbi e da Consciência Negra');
  }
  const easter = easterSunday(year);
  holidays.set(shiftDateKey(year, easter.month, easter.day, -48), 'Carnaval (segunda-feira)');
  holidays.set(shiftDateKey(year, easter.month, easter.day, -47), 'Carnaval (terça-feira)');
  holidays.set(shiftDateKey(year, easter.month, easter.day, -2), 'Sexta-feira Santa');
  holidays.set(shiftDateKey(year, easter.month, easter.day, 60), 'Corpus Christi');
  return holidays;
};

const holidayCache = new Map<number, Map<string, string>>();

export const holidayName = (dateKey: string): string | null => {
  const year = Number(dateKey.slice(0, 4));
  if (!Number.isFinite(year)) {
    return null;
  }
  let holidays = holidayCache.get(year);
  if (!holidays) {
    holidays = brazilNationalHolidays(year);
    holidayCache.set(year, holidays);
  }
  return holidays.get(dateKey) ?? null;
};

export const normalizeClosedDates = (values: readonly unknown[] | null | undefined): string[] =>
  Array.isArray(values)
    ? [...new Set(values.filter((value): value is string => typeof value === 'string' && DATE_KEY_PATTERN.test(value)))]
    : [];

export type ContactHoursEvaluation = {
  open: boolean;
  /** Próxima abertura (UTC) quando fechado; `null` se nenhuma janela nos próximos 30 dias. */
  nextWindowAt: Date | null;
  timeZone: string;
  /** Motivo do fechamento no momento avaliado. */
  closedReason: 'OUTSIDE_HOURS' | 'SUNDAY' | 'HOLIDAY' | 'EXTRA_CLOSED_DATE' | 'SATURDAY_CLOSED' | null;
};

const windowForWeekday = (weekday: number, hours: ContactHours): TimeWindow | null => {
  if (weekday === 0) return null;
  if (weekday === 6) return hours.saturday;
  return hours.weekdays;
};

/** Avalia se `now` está dentro do horário de contato e, se não, quando abre a próxima janela. */
export const evaluateContactHours = ({
  now,
  timeZone,
  hours = DEFAULT_CONTACT_HOURS,
  extraClosedDates = [],
}: {
  now: Date;
  timeZone: string;
  hours?: ContactHours;
  extraClosedDates?: readonly string[];
}): ContactHoursEvaluation => {
  const extra = new Set(extraClosedDates);
  const local = getZonedParts(now, timeZone);
  const nowMinutes = local.hour * 60 + local.minute;
  let closedReason: ContactHoursEvaluation['closedReason'] = null;

  for (let offset = 0; offset <= 30; offset += 1) {
    const dayDate = new Date(Date.UTC(local.year, local.month - 1, local.day) + offset * DAY_MS);
    const year = dayDate.getUTCFullYear();
    const month = dayDate.getUTCMonth() + 1;
    const day = dayDate.getUTCDate();
    const weekday = dayDate.getUTCDay();
    const key = toDateKey(year, month, day);
    const window = windowForWeekday(weekday, hours);

    let dayClosedReason: ContactHoursEvaluation['closedReason'] = null;
    if (weekday === 0) dayClosedReason = 'SUNDAY';
    else if (holidayName(key)) dayClosedReason = 'HOLIDAY';
    else if (extra.has(key)) dayClosedReason = 'EXTRA_CLOSED_DATE';
    else if (!window) dayClosedReason = 'SATURDAY_CLOSED';

    const start = window ? parseTimeOfDay(window[0]) : null;
    const end = window ? parseTimeOfDay(window[1]) : null;

    if (offset === 0) {
      if (dayClosedReason) {
        closedReason = dayClosedReason;
      } else if (start !== null && end !== null && nowMinutes >= start && nowMinutes < end) {
        return { open: true, nextWindowAt: null, timeZone, closedReason: null };
      } else {
        closedReason = 'OUTSIDE_HOURS';
        if (start !== null && nowMinutes < start) {
          return {
            open: false,
            nextWindowAt: zonedTimeToUtc(year, month, day, Math.floor(start / 60), start % 60, timeZone),
            timeZone,
            closedReason,
          };
        }
      }
      continue;
    }

    if (!dayClosedReason && start !== null) {
      return {
        open: false,
        nextWindowAt: zonedTimeToUtc(year, month, day, Math.floor(start / 60), start % 60, timeZone),
        timeZone,
        closedReason,
      };
    }
  }

  return { open: false, nextWindowAt: null, timeZone, closedReason };
};

/** Início do dia local (00:00 no fuso) e o próximo início de dia, ambos em UTC. */
export const localDayBounds = (now: Date, timeZone: string): { start: Date; end: Date } => {
  const local = getZonedParts(now, timeZone);
  const start = zonedTimeToUtc(local.year, local.month, local.day, 0, 0, timeZone);
  const next = new Date(Date.UTC(local.year, local.month - 1, local.day) + DAY_MS);
  const end = zonedTimeToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, timeZone);
  return { start, end };
};
