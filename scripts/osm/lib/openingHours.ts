import { openingHoursSchema } from '../../../src/schemas/restaurantSchema';
import type { OpeningHours } from '../../../src/utils/openingHours';

// OSM opening_hours → our weekly JSON ({ mon: [['10:00', '22:00']], ... }), or null when we cannot read it.
// The OSM syntax is large (months, holidays, sunrise, "week 1-53"...). We read the common subset and give up on the
// rest: null means "not orderable" in our schema, and an owner sets the real hours when they claim the restaurant.
//
// Read:  "24/7" · "10:00-22:00" · "Mo-Fr 08:00-22:00; Sa,Su 10:00-23:00" · "Mo-Fr 11:00-15:00,18:00-23:00"
//        "Su off" · "PH off" (holiday rules are skipped) · "Mo-Fr 10:00-22:00, Sa 12:00-20:00" (comma between rules)
// Closing after midnight ("18:00-02:00") is cut at 23:59: our ranges stay inside one day.

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
const OSM_DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const END_OF_DAY = '23:59';

type Range = [string, string];

// "9:00" → "09:00"; "24:00" → END_OF_DAY; null when it is not a time
function time(text: string): string | null {
    const m = /^(\d{1,2}):(\d{2})$/.exec(text);
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (min > 59 || h > 24 || (h === 24 && min > 0)) return null;
    if (h === 24) return END_OF_DAY;
    return `${String(h).padStart(2, '0')}:${m[2]}`;
}

function parseTimes(text: string): Range[] | null {
    const ranges: Range[] = [];
    for (const part of text.split(',')) {
        const m = /^\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\s*$/.exec(part);
        if (!m) return null;
        const open = time(m[1]);
        let close = time(m[2]);
        if (!open || !close) return null;
        if (close === '00:00' || close <= open) {
            close = END_OF_DAY;   // closes at or after midnight
        }
        if (open >= close) return null;
        ranges.push([open, close]);
    }
    return ranges;
}

// "Mo-Fr,Su" → [0, 1, 2, 3, 4, 6]; "Fr-Mo" wraps; null when it is not a plain list of days
function parseDays(text: string): number[] | null {
    const days = new Set<number>();
    for (const part of text.split(',')) {
        const [from, to] = part.trim().split('-');
        const a = OSM_DAYS.indexOf(from);
        const b = to === undefined ? a : OSM_DAYS.indexOf(to);
        if (a < 0 || b < 0) return null;
        for (let d = a; ; d = (d + 1) % 7) {
            days.add(d);
            if (d === b) break;
        }
    }
    return [...days];
}

function parseOsmOpeningHours(raw: string | null): OpeningHours | null {
    if (!raw) return null;
    const text = raw.trim();
    if (text === '24/7') {
        return Object.fromEntries(DAYS.map((d) => [d, [['00:00', END_OF_DAY]]]));
    }

    const week: Range[][] = DAYS.map(() => []);
    // rules: split on ';' and on a comma between a time and the next day list
    const rules = text.split(/;|(?<=\d)\s*,\s*(?=(?:Mo|Tu|We|Th|Fr|Sa|Su|PH)\b)/).map((r) => r?.trim()).filter(Boolean);
    if (rules.length === 0) return null;

    for (const rule of rules) {
        if (/^(PH|SH)\b/.test(rule)) continue;   // public / school holidays: not modelled

        const m = /^((?:Mo|Tu|We|Th|Fr|Sa|Su)[A-Za-z,\- ]*?)?\s*(off|closed|[\d:,\- ]+)$/.exec(rule);
        if (!m) return null;
        const days = m[1] ? parseDays(m[1].replace(/\s+/g, '')) : [0, 1, 2, 3, 4, 5, 6];
        if (!days) return null;

        const closed = m[2] === 'off' || m[2] === 'closed';
        const ranges = closed ? [] : parseTimes(m[2]);
        if (!ranges) return null;
        for (const d of days) {
            week[d] = ranges;   // a later rule replaces the earlier one for its days (OSM semantics)
        }
    }

    const hours: OpeningHours = {};
    week.forEach((ranges, d) => {
        if (ranges.length > 0) {
            hours[DAYS[d]] = [...ranges].sort((x, y) => x[0].localeCompare(y[0]));
        }
    });
    if (Object.keys(hours).length === 0) return null;

    // the API's own rules (max 3 ranges a day, in order, no overlap): what fails them is dropped, not stored
    return openingHoursSchema.safeParse(hours).success ? hours : null;
}

// Demo restaurants (the ones the import gives a demo owner): long hours every day, so they can be tested at any time
function demoOpeningHours(): OpeningHours {
    return Object.fromEntries(DAYS.map((d) => [d, [['08:00', END_OF_DAY]]]));
}

export { parseOsmOpeningHours, demoOpeningHours };
