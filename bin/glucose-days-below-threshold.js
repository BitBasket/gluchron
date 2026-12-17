#!/usr/bin/env node
'use strict';

/*
 * Summarize glucose.csv (UTC rows of 1,440 one-minute readings) by local day.
 *
 * The data switches time zones after 28 Oct 2026:
 *   UTC dates <= 2026-10-28: UTC+3 (Egypt Summer Time)
 *   UTC dates >  2026-10-28: UTC-5 (Colombia)
 *
 * Readings have irregular sampling intervals. The time below the threshold is
 * computed from the elapsed time between consecutive valid readings, using
 * linear interpolation and solving threshold crossings analytically. Gaps
 * longer than the configured maximum gap (default 30 minutes) are not
 * interpolated, and nothing is extrapolated before the first or after the last
 * observation. Blank cells are missing readings, not low readings.
 *
 * A day is marked "100% >= threshold" when the day is fully covered by
 * observations (or supported interpolation between observations) and no
 * observed or supported interpolated time is below the threshold. Days with
 * missing observation coverage are left unmarked in that column because the
 * missing time cannot prove the reading stayed at or above the threshold.
 * A day is marked "went below" when a recorded reading is below the threshold
 * or observed or supported interpolated time below it is greater than zero.
 * Minutes are rounded for display only after the day's durations have been
 * aggregated.
 *
 * Known artifacts excluded from the report:
 *   2026-10-28 19:02 local: sensor knocked off and malfunctioned (98 mg/dL).
 *   2026-11-08 00:07-00:22 local: ER blood-pressure cuff artifact.
 */

const fs = require('fs');

const DEFAULT_FILE = 'glucose.csv';
const DEFAULT_THRESHOLD = 100;
const DEFAULT_MAX_GAP_MINUTES = 30;
const CUTOFF_UTC_DATE = '2026-10-28';
const OFFSET_BEFORE_MINUTES = 3 * 60;   // UTC+3
const OFFSET_AFTER_MINUTES = -5 * 60;   // UTC-5
const MINUTES_PER_DAY = 1440;
const BLOCK = '█'.repeat(8);

// Local dates to omit entirely (entire day has no valid readings).
const EXCLUDED_DATES = new Set();

// Local-time artifact windows to discount, in inclusive minutes of day.
const EXCLUDED_LOCAL_RANGES = [
    {
        date: '2026-10-28',
        startMinute: 19 * 60 + 2,
        endMinute: 19 * 60 + 2,
        reason: 'sensor knocked off and malfunctioned (98 mg/dL)',
    },
    {
        date: '2026-11-08',
        startMinute: 7,
        endMinute: 22,
        reason: 'ER blood-pressure cuff artifact (122 -> 91 -> 138)',
    },
];

function usage() {
    console.log('Usage: node bin/glucose-days-below-threshold.js [FILE.csv] [THRESHOLD] [--threshold=N]');
}

function parsePositiveOption(name, arg) {
    const value = Number(arg.slice(name.length));
    if (!Number.isFinite(value) || value <= 0) {
        throw new Error(`Invalid ${name.slice(0, -1)}: ${arg}`);
    }
    return value;
}

function parseArguments(argv) {
    let filename = DEFAULT_FILE;
    let threshold = DEFAULT_THRESHOLD;
    let maxGapMinutes = DEFAULT_MAX_GAP_MINUTES;
    const envMaxGap = process.env.GLUCHRON_MAX_GAP_MINUTES;
    if (envMaxGap !== undefined && envMaxGap.trim() !== '') {
        const value = Number(envMaxGap);
        if (!Number.isFinite(value) || value <= 0) {
            throw new Error(`Invalid GLUCHRON_MAX_GAP_MINUTES: ${envMaxGap}`);
        }
        maxGapMinutes = value;
    }
    let positionalCount = 0;

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];

        if (arg === '-h' || arg === '--help') {
            usage();
            process.exit(0);
        }

        if (arg.startsWith('--threshold=')) {
            const value = Number(arg.slice('--threshold='.length));
            if (!Number.isFinite(value)) {
                throw new Error(`Invalid threshold: ${arg}`);
            }
            threshold = value;
            continue;
        }

        if (arg.startsWith('--max-gap=')) {
            maxGapMinutes = parsePositiveOption('--max-gap=', arg);
            continue;
        }

        if (arg.startsWith('-')) {
            throw new Error(`Unknown option: ${arg}`);
        }

        if (positionalCount === 0) {
            filename = arg;
        } else if (positionalCount === 1) {
            const value = Number(arg);
            if (!Number.isFinite(value)) {
                throw new Error(`Invalid threshold: ${arg}`);
            }
            threshold = value;
        } else {
            throw new Error(`Unexpected argument: ${arg}`);
        }
        positionalCount++;
    }

    return { filename, threshold, maxGapMinutes };
}

function readingTimestampMinutes(utcDate, minute) {
    const year = Number(utcDate.slice(0, 4));
    const month = Number(utcDate.slice(4, 6));
    const day = Number(utcDate.slice(6, 8));

    return Date.UTC(year, month - 1, day, 0, minute) / 60000;
}

function offsetForEpochMinute(epochMinute) {
    const utcIsoDate = new Date(epochMinute * 60000).toISOString().slice(0, 10);
    return utcIsoDate <= CUTOFF_UTC_DATE ? OFFSET_BEFORE_MINUTES : OFFSET_AFTER_MINUTES;
}

function localDateTimeForReading(utcDate, minute) {
    const timestamp = readingTimestampMinutes(utcDate, minute);
    const offsetMinutes = offsetForEpochMinute(timestamp);
    const local = new Date((timestamp + offsetMinutes) * 60000);

    return {
        date: local.toISOString().slice(0, 10),
        minuteOfDay: local.getUTCHours() * 60 + local.getUTCMinutes(),
    };
}

function isExcluded(localDate, minuteOfDay) {
    if (EXCLUDED_DATES.has(localDate)) return true;

    return EXCLUDED_LOCAL_RANGES.some(
        (range) =>
            range.date === localDate
            && minuteOfDay >= range.startMinute
            && minuteOfDay <= range.endMinute
    );
}

function belowDurationForSegment(startValue, endValue, durationMinutes, threshold) {
    const startBelow = startValue < threshold;
    const endBelow = endValue < threshold;

    if (startBelow && endBelow) return durationMinutes;
    if (!startBelow && !endBelow) return 0;
    if (startValue === endValue) return 0;

    const crossingFraction =
        (threshold - startValue) / (endValue - startValue);
    const clampedFraction = Math.min(1, Math.max(0, crossingFraction));

    return startBelow
        ? clampedFraction * durationMinutes
        : (1 - clampedFraction) * durationMinutes;
}

function ensureDay(days, date) {
    let entry = days.get(date);
    if (!entry) {
        entry = { readings: 0, observedBelow: false, belowMinutes: 0, coverage: [] };
        days.set(date, entry);
    }
    return entry;
}

function addCoverage(days, date, startMinute, endMinute) {
    if (endMinute <= startMinute) return;
    const entry = ensureDay(days, date);
    entry.coverage.push([
        Math.max(0, startMinute),
        Math.min(MINUTES_PER_DAY, endMinute),
    ]);
}

function coveredMinutes(coverage) {
    if (coverage.length === 0) return 0;

    const sorted = coverage
        .slice()
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let total = 0;
    let currentStart = sorted[0][0];
    let currentEnd = sorted[0][1];

    for (let i = 1; i < sorted.length; i++) {
        const [start, end] = sorted[i];
        if (start <= currentEnd) {
            if (end > currentEnd) currentEnd = end;
        } else {
            total += currentEnd - currentStart;
            currentStart = start;
            currentEnd = end;
        }
    }
    total += currentEnd - currentStart;
    return total;
}

function interpolate(valueStart, valueEnd, fraction) {
    return valueStart + (valueEnd - valueStart) * fraction;
}

function accumulateInterval(days, first, second, threshold, maxGapMinutes) {
    const gap = second.time - first.time;
    if (gap <= 0 || gap > maxGapMinutes) return;

    const valueAt = (time) =>
        interpolate(first.value, second.value, (time - first.time) / gap);

    let cursor = first.time;
    let guard = 0;

    while (cursor < second.time - 1e-9 && guard < 10000) {
        guard++;
        const offsetMinutes = offsetForEpochMinute(cursor);
        const nextUtcMidnight = (Math.floor(cursor / MINUTES_PER_DAY) + 1) * MINUTES_PER_DAY;
        const utcSegmentEnd = Math.min(second.time, nextUtcMidnight);

        const localCursor = cursor + offsetMinutes;
        const localDayStart = Math.floor(localCursor / MINUTES_PER_DAY) * MINUTES_PER_DAY;
        const nextLocalMidnight = localDayStart + MINUTES_PER_DAY - offsetMinutes;
        const segmentEnd = Math.min(utcSegmentEnd, nextLocalMidnight);

        if (segmentEnd <= cursor + 1e-9) {
            cursor = Math.max(cursor, Math.min(segmentEnd, second.time));
            if (segmentEnd <= cursor) break;
            continue;
        }

        const localDate = new Date(localDayStart * 60000).toISOString().slice(0, 10);
        const startMinute = localCursor - localDayStart;
        const endMinute = startMinute + (segmentEnd - cursor);
        const startValue = valueAt(cursor);
        const endValue = valueAt(segmentEnd);
        const duration = segmentEnd - cursor;

        const entry = ensureDay(days, localDate);
        entry.belowMinutes += belowDurationForSegment(
            startValue,
            endValue,
            duration,
            threshold
        );
        addCoverage(days, localDate, startMinute, endMinute);

        cursor = segmentEnd;
    }
}

function summarize(filename, threshold, maxGapMinutes = DEFAULT_MAX_GAP_MINUTES) {
    const content = fs.readFileSync(filename, 'utf8');
    const lines = content.split(/\r?\n/);
    const days = new Map();
    const readings = [];

    for (let lineNumber = 0; lineNumber < lines.length; lineNumber++) {
        const line = lines[lineNumber];
        if (line.trim() === '') continue;

        const columns = line.split(',');
        const utcDate = columns[0].trim();
        if (!/^\d{8}$/.test(utcDate)) continue;

        for (let minute = 0; minute < MINUTES_PER_DAY; minute++) {
            const raw = columns[minute + 1];
            if (raw === undefined || raw.trim() === '') continue;

            const value = Number(raw);
            if (!Number.isFinite(value)) continue;

            const { date: localDate, minuteOfDay } =
                localDateTimeForReading(utcDate, minute);
            if (isExcluded(localDate, minuteOfDay)) continue;

            readings.push({
                time: readingTimestampMinutes(utcDate, minute),
                value,
                date: localDate,
                minuteOfDay,
            });
        }
    }

    readings.sort((a, b) => a.time - b.time);

    for (const reading of readings) {
        const entry = ensureDay(days, reading.date);
        entry.readings++;
        if (reading.value < threshold) entry.observedBelow = true;
        addCoverage(days, reading.date, reading.minuteOfDay, reading.minuteOfDay + 1);
    }

    for (let i = 1; i < readings.length; i++) {
        accumulateInterval(
            days,
            readings[i - 1],
            readings[i],
            threshold,
            maxGapMinutes
        );
    }

    return [...days.entries()]
        .filter(([, entry]) => entry.readings > 0)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, entry]) => {
            const complete =
                coveredMinutes(entry.coverage) >= MINUTES_PER_DAY - 1e-9;
            const anyBelow = entry.observedBelow || entry.belowMinutes > 1e-9;
            return {
                date,
                allAtOrAbove: complete && !anyBelow,
                anyBelow,
                minutesBelow: entry.belowMinutes,
                complete,
            };
        });
}

function renderTable(rows, threshold) {
    const headers = [
        'Day',
        `100% >= ${threshold}`,
        `Went below ${threshold}`,
        `Minutes < ${threshold}`,
    ];
    const widths = [
        headers[0].length,
        headers[1].length,
        headers[2].length,
        headers[3].length,
    ];

    const tableRows = rows.map((row) => [
        row.date,
        row.allAtOrAbove ? BLOCK : '',
        row.anyBelow ? BLOCK : '',
        String(Math.round(row.minutesBelow)),
    ]);

    for (const cells of tableRows) {
        for (let i = 0; i < cells.length; i++) {
            widths[i] = Math.max(widths[i], cells[i].length);
        }
    }

    const pad = (text, width, right = false) =>
        right ? text.padStart(width) : text.padEnd(width);

    const lines = [];
    lines.push(
        headers
            .map((header, i) => pad(header, widths[i], i === 3))
            .join(' | ')
    );
    lines.push(
        widths.map((width) => '─'.repeat(width)).join('─┼─')
    );

    for (const cells of tableRows) {
        lines.push(
            cells
                .map((cell, i) => pad(cell, widths[i], i === 3))
                .join(' | ')
        );
    }

    return lines.join('\n');
}

if (require.main === module) {
    try {
        const { filename, threshold, maxGapMinutes } = parseArguments(process.argv.slice(2));
        const rows = summarize(filename, threshold, maxGapMinutes);
        console.log(renderTable(rows, threshold));
    } catch (error) {
        console.error(`Error: ${error.message}`);
        process.exit(1);
    }
}

module.exports = {
    DEFAULT_MAX_GAP_MINUTES,
    parseArguments,
    localDateTimeForReading,
    isExcluded,
    belowDurationForSegment,
    summarize,
    renderTable,
};
