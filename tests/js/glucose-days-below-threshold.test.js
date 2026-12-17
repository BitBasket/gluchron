'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '../..');
const script = path.join(root, 'bin/glucose-days-below-threshold.js');
const { summarize } = require(script);

function fail(message) {
    console.error(message);
    process.exit(1);
}

function assert(condition, message) {
    if (!condition) fail(message);
}

function assertClose(actual, expected, message) {
    if (Math.abs(actual - expected) > 1e-6) {
        fail(`${message}: expected ${expected}, got ${actual}`);
    }
}

function localOffsetMinutes(localDate) {
    return localDate <= '2026-10-28' ? 3 * 60 : -5 * 60;
}

function setReading(rows, localDate, minuteOfDay, value) {
    const [year, month, day] = localDate.split('-').map(Number);
    const offset = localOffsetMinutes(localDate);
    const utcMs = Date.UTC(year, month - 1, day, 0, minuteOfDay)
        - offset * 60 * 1000;
    const utc = new Date(utcMs);
    const utcDate = utc.toISOString().slice(0, 10).replace(/-/g, '');
    const utcMinute = utc.getUTCHours() * 60 + utc.getUTCMinutes();

    if (!rows.has(utcDate)) rows.set(utcDate, new Map());
    rows.get(utcDate).set(utcMinute, value);
}

function writeFixture(dir, name, rows) {
    const lines = [];
    for (const utcDate of [...rows.keys()].sort()) {
        const fields = Array(1440).fill('');
        for (const [minute, value] of rows.get(utcDate)) {
            fields[minute] = String(value);
        }
        lines.push([utcDate, ...fields].join(','));
    }
    const filename = path.join(dir, name);
    fs.writeFileSync(filename, `${lines.join('\n')}\n`);
    return filename;
}

function rowForDay(rows, date) {
    const row = rows.find((candidate) => candidate.date === date);
    assert(row, `missing report row for ${date}`);
    return row;
}

function runCli(args) {
    const result = spawnSync(process.execPath, [script, ...args], {
        cwd: root,
        encoding: 'utf8',
    });
    assert(result.status === 0, `CLI exited ${result.status}: ${result.stderr}`);
    return result.stdout;
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gluchron-threshold-'));

try {
    // 1. Uniform one-minute sampling.
    {
        const rows = new Map();
        for (let minute = 0; minute < 1440; minute++) {
            setReading(rows, '2026-12-01', minute, 160);
        }
        const file = writeFixture(dir, 'uniform-1m.csv', rows);
        const day = rowForDay(summarize(file, 150), '2026-12-01');
        assertClose(day.minutesBelow, 0, 'uniform one-minute below minutes');
        assert(day.allAtOrAbove, 'uniform one-minute day should be marked 100% above');
        assert(!day.anyBelow, 'uniform one-minute day should not be marked below');
    }

    // 2. Uniform 20-minute sampling.
    {
        const rows = new Map();
        for (let minute = 0; minute < 1440; minute += 20) {
            setReading(rows, '2026-12-01', minute, 160);
        }
        setReading(rows, '2026-12-02', 0, 160);
        const file = writeFixture(dir, 'uniform-20m.csv', rows);
        const day = rowForDay(summarize(file, 150), '2026-12-01');
        assertClose(day.minutesBelow, 0, 'uniform 20-minute below minutes');
        assert(day.allAtOrAbove, 'uniform 20-minute day should be marked 100% above');
    }

    // 3. Mixed sampling intervals.
    {
        const rows = new Map();
        setReading(rows, '2026-12-01', 0, 160);
        setReading(rows, '2026-12-01', 5, 140);
        setReading(rows, '2026-12-01', 20, 160);
        const file = writeFixture(dir, 'mixed.csv', rows);
        const day = rowForDay(summarize(file, 150), '2026-12-01');
        // 0:00->0:05: below from 0:02:30 to 0:05 = 2.5 min.
        // 0:05->0:20: below from 0:05 to 0:12:30 = 7.5 min.
        assertClose(day.minutesBelow, 10, 'mixed sampling below minutes');
    }

    // 4. Threshold crossings in both directions, plus the mathematical test.
    {
        const rows = new Map();
        setReading(rows, '2026-12-01', 0, 160);
        setReading(rows, '2026-12-01', 15, 140);
        setReading(rows, '2026-12-01', 30, 160);
        const file = writeFixture(dir, 'both-directions.csv', rows);
        const day = rowForDay(summarize(file, 150), '2026-12-01');
        assertClose(day.minutesBelow, 15, 'bidirectional crossings below minutes');
        assert(day.anyBelow, 'bidirectional crossings should mark went below');
    }
    {
        const rows = new Map();
        setReading(rows, '2026-12-01', 0, 160);
        setReading(rows, '2026-12-01', 15, 140);
        const file = writeFixture(dir, 'math.csv', rows);
        const day = rowForDay(summarize(file, 150), '2026-12-01');
        assertClose(day.minutesBelow, 7.5, '00:00 160 -> 00:15 140 below 150');
        assert(!day.allAtOrAbove, 'fixture with interpolated below time must not claim 100% above');
    }

    // 4b. Sparse coverage with no below-threshold time still counts as 100% above.
    {
        const rows = new Map();
        setReading(rows, '2026-12-01', 6, 160);
        const file = writeFixture(dir, 'sparse-above.csv', rows);
        const day = rowForDay(summarize(file, 150), '2026-12-01');
        assertClose(day.minutesBelow, 0, 'sparse above fixture below minutes');
        assert(!day.complete, 'sparse above fixture should have incomplete coverage');
        assert(day.allAtOrAbove, 'sparse above fixture should be marked 100% above');
        assert(!day.anyBelow, 'sparse above fixture should not be marked below');
    }

    // 5. Missing observations and long gaps.
    {
        const rows = new Map();
        setReading(rows, '2026-12-01', 0, 160);
        setReading(rows, '2026-12-01', 15, 140);
        setReading(rows, '2026-12-01', 75, 160);
        const file = writeFixture(dir, 'long-gap.csv', rows);
        const day = rowForDay(summarize(file, 150), '2026-12-01');
        assertClose(day.minutesBelow, 7.5, 'long gap must not be interpolated');
        assert(day.anyBelow, 'observed/interpolated below time should mark went below');
        assert(!day.allAtOrAbove, 'day with below time must not claim 100% above');
    }
    {
        const rows = new Map();
        setReading(rows, '2026-12-01', 0, 160);
        setReading(rows, '2026-12-01', 60, 140);
        const file = writeFixture(dir, 'isolated-below.csv', rows);
        const day = rowForDay(summarize(file, 150), '2026-12-01');
        assertClose(day.minutesBelow, 0, 'unsupported gap contributes no duration');
        assert(day.anyBelow, 'observed below reading still counts as went below');
        assert(!day.allAtOrAbove, 'day with missing observations is not 100% above');

        const configured = rowForDay(summarize(file, 150, 60), '2026-12-01');
        assertClose(configured.minutesBelow, 30, 'max gap should be configurable');
    }

    // 6. Local midnight crossings.
    {
        const rows = new Map();
        setReading(rows, '2026-12-01', 23 * 60 + 30, 160);
        setReading(rows, '2026-12-02', 0, 140);
        setReading(rows, '2026-12-02', 30, 160);
        const file = writeFixture(dir, 'midnight.csv', rows);
        const summary = summarize(file, 150);
        const before = rowForDay(summary, '2026-12-01');
        const after = rowForDay(summary, '2026-12-02');
        assertClose(before.minutesBelow, 15, 'midnight crossing before midnight');
        assertClose(after.minutesBelow, 15, 'midnight crossing after midnight');
    }

    // 7. Readings exactly equal to the threshold.
    {
        const rows = new Map();
        setReading(rows, '2026-12-01', 0, 150);
        setReading(rows, '2026-12-01', 15, 140);
        setReading(rows, '2026-12-01', 30, 150);
        setReading(rows, '2026-12-01', 45, 160);
        setReading(rows, '2026-12-01', 60, 150);
        setReading(rows, '2026-12-01', 75, 150);
        const file = writeFixture(dir, 'equal-threshold.csv', rows);
        const day = rowForDay(summarize(file, 150), '2026-12-01');
        assertClose(day.minutesBelow, 30, 'threshold-equality crossing durations');
        assert(day.anyBelow, 'threshold-equality day went below');

        const equalRows = new Map();
        for (let minute = 0; minute < 1440; minute++) {
            setReading(equalRows, '2026-12-01', minute, 150);
        }
        const equalFile = writeFixture(dir, 'all-equal.csv', equalRows);
        const equalDay = rowForDay(summarize(equalFile, 150), '2026-12-01');
        assertClose(equalDay.minutesBelow, 0, 'equal-to-threshold is not below');
        assert(equalDay.allAtOrAbove, 'all equal-to-threshold day is 100% >= threshold');
    }

    // 8. Existing report formatting and CLI argument compatibility.
    {
        const rows = new Map();
        setReading(rows, '2026-12-01', 0, 160);
        setReading(rows, '2026-12-01', 15, 140);
        const file = writeFixture(dir, 'format.csv', rows);
        const output = runCli([file, '150']);
        const expected = [
            'Day        | 100% >= 150 | Went below 150 | Minutes < 150',
            '───────────┼─────────────┼────────────────┼──────────────',
            '2026-12-01 |             | ████████       |             8',
        ].join('\n') + '\n';
        assert(
            output === expected,
            `report formatting changed.\nExpected:\n${expected}\nActual:\n${output}`
        );
        assert(!output.includes('7.5'), 'report must display whole minutes');
        assert(runCli([file, '--threshold=150']) === output, '--threshold= must still work');

        const configurable = runCli([file, '150', '--max-gap=60']);
        assert(configurable === output, '--max-gap must be accepted');
    }

    console.log('glucose-days-below-threshold.test.js: ok');
} finally {
    fs.rmSync(dir, { recursive: true, force: true });
}
