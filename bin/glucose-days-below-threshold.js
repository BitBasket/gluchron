#!/usr/bin/env node
'use strict';

/*
 * Summarize glucose.csv (UTC rows of 1,440 one-minute readings) by local day.
 *
 * The data switches time zones after 28 Oct 2026:
 *   UTC dates <= 2026-10-28: UTC+3 (Egypt Summer Time)
 *   UTC dates >  2026-10-28: UTC-5 (Colombia)
 *
 * A day is marked "100% >= threshold" when every recorded reading that local
 * day is at or above the threshold. A day is marked "went below" when at least
 * one recorded reading is below it. Each reading occupies one minute column, so
 * the minutes-below count is the number of below-threshold readings that day.
 * Blank cells are missing readings, not low readings.
 *
 * Known artifacts excluded from the report:
 *   2026-10-28 19:02 local: sensor knocked off and malfunctioned (98 mg/dL).
 *   2026-11-08 00:07-00:22 local: ER blood-pressure cuff artifact.
 */

const fs = require('fs');

const DEFAULT_FILE = 'glucose.csv';
const DEFAULT_THRESHOLD = 100;
const CUTOFF_UTC_DATE = '2026-10-28';
const OFFSET_BEFORE_MINUTES = 3 * 60;   // UTC+3
const OFFSET_AFTER_MINUTES = -5 * 60;   // UTC-5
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

function parseArguments(argv) {
    let filename = DEFAULT_FILE;
    let threshold = DEFAULT_THRESHOLD;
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

    return { filename, threshold };
}

function localDateTimeForReading(utcDate, minute) {
    const year = Number(utcDate.slice(0, 4));
    const month = Number(utcDate.slice(4, 6));
    const day = Number(utcDate.slice(6, 8));

    let timestamp = Date.UTC(year, month - 1, day, 0, minute);
    const utcIsoDate = `${utcDate.slice(0, 4)}-${utcDate.slice(4, 6)}-${utcDate.slice(6, 8)}`;
    const offsetMinutes =
        utcIsoDate <= CUTOFF_UTC_DATE ? OFFSET_BEFORE_MINUTES : OFFSET_AFTER_MINUTES;

    timestamp += offsetMinutes * 60 * 1000;
    const local = new Date(timestamp);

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

function summarize(filename, threshold) {
    const content = fs.readFileSync(filename, 'utf8');
    const lines = content.split(/\r?\n/);
    const days = new Map();

    for (let lineNumber = 0; lineNumber < lines.length; lineNumber++) {
        const line = lines[lineNumber];
        if (line.trim() === '') continue;

        const columns = line.split(',');
        const utcDate = columns[0].trim();
        if (!/^\d{8}$/.test(utcDate)) continue;

        for (let minute = 0; minute < 1440; minute++) {
            const raw = columns[minute + 1];
            if (raw === undefined || raw.trim() === '') continue;

            const value = Number(raw);
            if (!Number.isFinite(value)) continue;

            const { date: localDate, minuteOfDay } =
                localDateTimeForReading(utcDate, minute);
            if (isExcluded(localDate, minuteOfDay)) continue;

            let entry = days.get(localDate);

            if (!entry) {
                entry = { readings: 0, below: 0 };
                days.set(localDate, entry);
            }

            entry.readings++;
            if (value < threshold) entry.below++;
        }
    }

    return [...days.entries()]
        .filter(([, entry]) => entry.readings > 0)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, entry]) => ({
            date,
            allAtOrAbove: entry.below === 0,
            anyBelow: entry.below > 0,
            minutesBelow: entry.below,
        }));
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
        String(row.minutesBelow),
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

try {
    const { filename, threshold } = parseArguments(process.argv.slice(2));
    const rows = summarize(filename, threshold);
    console.log(renderTable(rows, threshold));
} catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
}
