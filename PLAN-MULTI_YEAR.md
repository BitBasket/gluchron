# Multi-year history: tier past years into IndexedDB

Today every reading a browser has ever seen lives in one `localStorage`
string, `gluchron.h.csv` (`HISTORY_CSV_KEY`). That is a ~5 MB origin-wide
ceiling shared with `current`, `settings`, and every other key — roughly a
year of dense data. This plan moves **past UTC years** into IndexedDB and
keeps only the **current year hot** in `localStorage`.

The archive is cold. The user selects a past year to load it into the chart;
nothing past is decoded on a normal page load.

This is PWA-only work in `gluchron-core/pwa`. No PHP, no relay change, no
new server endpoint. The dense CSV format is unchanged — a year is just the
subset of lines whose `YYYYMMDD` prefix starts with that year.

Do not start coding until this file exists. Mark each commit `[x]` only
after its validation passes. Every commit heading is past tense.

```markdown
## [ ] Commit N — <past-tense commit message>
```

---

# Checked against the tree (do not regress these)

- `app.js` is one IIFE. `storageKey(name)` (line 11) prefixes `gluchron.` with
  `gluchron.<tenantId>.` when the URL is `/t/<22-char-id>/`. The archive must
  use the same tenant scoping, or two dashboards in one browser share years.
- `pgp.js` is the existing IndexedDB precedent: DB `gluchron-pgp`, store
  `keys`, keyed `device` or `tenant:<id>`. Mirror that shape; do not invent a
  second scoping scheme.
- The hot store is `HISTORY_CSV_KEY = storageKey('h.csv')` (line 150).
- `persistHistory(readings, force)` (line 425) has an **append-only fast path**
  that keeps closed days as a string prefix. It relies on `csvPrefix`
  (`rememberCsvParts`, line 370) plus `persistedCount` / `persistedFirstT` /
  `persistedLastT` (`rememberPersisted`, line 385). **These invariants assume
  `readings` is the complete, contiguous, growing series.** Evicting a year
  invalidates them; they must be re-derived from the hot set only.
- `historyUnchanged` (line 392) and `loadPersistedHistory` (line 412) read the
  same hot series.
- Consumers that currently treat `allReadings` / `storedHistory()` as "all
  history": `visibleWindowReadings` (line 532), `historyForExport` (line 516),
  `renderChart` (line 1802), `rewindForRestore` (line 867).
- `encodeHistoryCsv` (line 320) already groups by UTC day via `groupByUtcDay`
  (line 302) and `ymdUtc` (line 275). A year split is `line.slice(0, 4)`.
- `importHistoryFile` (line 703) merges into `storedHistory()` and calls
  `persistHistory(readings, true)`, which rewrites `h.csv`. Unrouted, an
  imported 2019 would be written straight back into `localStorage`.
- `MAX_BACKFILL_BUCKETS` (line 35) caps cold-start relay fetches at ~30 days.
  The poller prunes old buckets, so **the archive is the only copy of a past
  year.** Export and verification matter more than usual here.
- `b.idx`, `bucket`, `bucketSeconds` are relay sync checkpoints. They are not
  history and do not move to IndexedDB.
- JS tests are plain Node scripts under `tests/js/` that extract functions
  with `vm` and print `<name>: ok`. Follow that harness; there is no browser
  test runner.

---

# Product flow

1. Page loads. `app.js` reads `h.csv` as today.
2. On load, any day line whose UTC year is not the current year is offered to
   the archive (see migration). `h.csv` is rewritten with the current year
   only; the archive holds the rest.
3. The chart behaves exactly as today for the current year.
4. A **year picker** lists every year the archive holds, each with a one-line
   rollup (days, coverage, mean, TIR, GMI) read from an IndexedDB summary
   store — no raw CSV decode just to list them.
5. Selecting a year loads that year's CSV from IndexedDB into memory as
   **display-only** readings and redraws. Deselecting drops it.
6. Export and import span **all years** (hot + archived) by default.

A one-year grace window (current year plus the immediately previous year) is
acceptable if it feels better in early January; the default in this plan is
**current year only**, with the picker one click away.

---

# Data model

IndexedDB database `gluchron-history` (mirrors `pgp.js`):

- Store `years` — key `${scope}:${year}`, value `{ csv, updatedAt }` where
  `csv` is that year's day-lines, newline-joined, exactly the `h.csv` shape.
  `scope` is `device` or `tenant:<id>`.
- Store `rollups` — key `${scope}:${year}`, value a small summary object:
  `{ year, days, readings, coverage, min, max, mean, tbr, tir, gmi }`.

One record per year. **Do not** shred into per-minute records — that loses the
compact single read and the append math. A full year is ~1.3 MB, well within
quota; compression is not needed.

In `app.js`, the conceptual split that everything else hangs on:

- `hotReadings` — current UTC year, the **only** thing `persistHistory` writes
  to `h.csv`.
- `loadedYears` — `Map<year, readings>` pulled from IndexedDB, **display-only**,
  never persisted back to `localStorage`.
- `displayReadings()` — `hotReadings` merged with `loadedYears`, for the chart,
  visible-window stats, and export.

---

# Files

gluchron-core:

- `pwa/idb-history.js` — new `window.HistoryArchive`
- `pwa/app.js` — hot/display split, migration, picker wiring, export/import
  routing, rollups
- `pwa/index.html` — year picker control
- `pwa/service-worker.js` — cache bump, precache `idb-history.js`
- `tests/js/history-archive.test.js` — archive CRUD, year split
- `tests/js/history-migrate.test.js` — migration + invariants
- `docs/data-format.md` — document the archive tier and keys

this plan.

---

# Commits

## [ ] Commit 1 — Added a tenant-scoped IndexedDB year archive module

### Goal

`window.HistoryArchive` stores whole years (CSV text) and their rollups in
IndexedDB, scoped the same way `PgpVault` is.

### Changes

- `pwa/idb-history.js`: `useTenant(id)`, `openDb()`, `putYear(year, csv)`,
  `getYear(year)`, `listYears()`, `deleteYear(year)`, `putRollup`,
  `getRollups`. DB `gluchron-history`; stores `years`, `rollups`; keys
  `${scope}:${year}`. Reject on `request.onerror` so a blocked/private-mode
  origin surfaces instead of failing silently.
- `tests/js/history-archive.test.js`: put/get/list/delete against a fake
  `indexedDB`; key scoping `device` vs `tenant:<id>`.

### Validation

- [ ] `node tests/js/history-archive.test.js` prints `history-archive: ok`
- [ ] Year value round-trips byte-for-byte (same string in, same string out)
- [ ] Two tenants' keys do not collide; `listYears()` sees only its own scope

## [ ] Commit 2 — Split current-year hot history from display history

### Goal

Separate "what `h.csv` holds" from "what the chart shows", with **no behavior
change** yet. `loadedYears` is empty, so the app renders exactly as today.

### Changes

- `app.js`: introduce `hotReadings`, `loadedYears`, `displayReadings()`.
  `storedHistory()` and `renderChart`/`visibleWindowReadings` read
  `displayReadings()`; `persistHistory`, `historyUnchanged`, and
  `rememberPersisted` operate on `hotReadings` only.
- Guard the append-only path: it stays valid because it now reasons about the
  hot series alone.

### Validation

- [ ] Existing `node tests/js/history-buckets.test.js`, `brush-hit.test.js`,
  `pgp-import.test.js` still print `ok`
- [ ] `persistHistory` writes only hot readings (assert with a stub that
  records the argument)
- [ ] Chart, stats row, and ranges are pixel-identical to pre-split

## [ ] Commit 3 — Archived past years on load, write-then-delete

### Goal

On load, move every non-current year out of `h.csv` into the archive and leave
only the current year hot.

### Changes

- `archivePastYears()`: read `h.csv`; group lines by `line.slice(0, 4)`;
  for each cold year `await HistoryArchive.putYear(...)`, `getYear` to
  **verify**, then drop it. Rewrite `h.csv` with hot lines and call
  `rememberCsvParts` / `rememberPersisted` on the trimmed series.
- Abort-safe: if IndexedDB is unavailable or verification fails, **do not**
  remove the year from `localStorage`.
- Idempotent: an already-archived, identical year is skipped.
- Recompute rollups for archived years here.

### Validation

- [ ] After a load with past years present, `h.csv` contains the current year
  only and `listYears()` names the rest
- [ ] Deleting the DB (or blocking IndexedDB) leaves `h.csv` untouched
- [ ] Running twice does not duplicate or alter archived years
- [ ] A corrupt/mismatched year aborts that year and keeps it in `h.csv`

## [ ] Commit 4 — Loaded past years from a year picker

### Goal

The user chooses past years to view; selected years merge into the chart.

### Changes

- `index.html` + `app.js`: a year picker listing `listYears()` with each year's
  rollup line. Toggling a year loads `getYear(...)` into `loadedYears` (decode
  via `decodeHistoryCsv`), redraws through `renderChart(displayReadings())`,
  and drops it on deselect. Loading a year is read-only.
- `pwa/service-worker.js`: bump cache; precache `idb-history.js`.

### Validation

- [ ] Picker lists archived years with rollup stats, decoded without loading
  raw CSV
- [ ] Selecting a year extends the chart range; deselecting restores it
- [ ] Selecting a year never writes to `localStorage`
- [ ] Current-year live polling still updates while a past year is loaded

## [ ] Commit 5 — Export and import across all years

### Goal

Backup and restore cover the archive, not just the current year.

### Changes

- `historyForExport()` / `exportHistory()` (line 516): union `hotReadings` with
  every archived year (read from IndexedDB), sorted; export the same dense CSV.
- `importHistoryFile` (line 703): split imported readings by UTC year. Current
  year merges into hot and `persistHistory`; past years upsert into the archive
  and refresh their rollups. Render `displayReadings()`.

### Validation

- [ ] Exporting then re-importing into an empty origin restores every year
- [ ] Importing a past-year file does **not** grow `h.csv`
- [ ] Importing the current year still merges by UTC minute, later value wins

## [ ] Commit 6 — Kept tabs consistent across a migration

### Goal

A second tab holding the old year in memory must not rewrite it into
`h.csv` after another tab migrated.

### Changes

- Write a small marker key on migration; `window.addEventListener('storage', …)`
  reloads the hot series (and drops removed years from `loadedYears`) when
  `h.csv` or the marker changes.
- Before `persistHistory`, re-read `h.csv` if the marker moved.

### Validation

- [ ] Two tabs: migrating in tab A does not re-inflate `h.csv` from tab B
- [ ] A tab that was backgrounded during migration sees the trimmed hot set on
  focus without a manual reload

## [ ] Commit 7 — Documented the archive in data-format.md

### Goal

`docs/data-format.md` describes the third storage tier.

### Changes

- Add the IndexedDB `gluchron-history` schema, the `device`/`tenant:<id>`
  scoping, the current-year-only rule for `h.csv`, and the year picker.

### Validation

- [ ] `docs/data-format.md` key table matches the code

---

# Order

Commit 2 unlocks everything and must be behavior-neutral. 1 → 2 → 3 makes the
migration real; 4 makes it usable; 5 protects data; 6 hardens it. 7 is docs.

---

# Not this plan

- Shredding the CSV into per-minute IndexedDB records
- Compression (`CompressionStream`) of archived years
- Server-side pruning/archival of relay buckets
- Raising `MAX_BACKFILL_BUCKETS`
- Cross-year synthetic stats beyond the per-year rollups
- Migrating `current`, `settings`, `bucket`, `b.idx`, or PGP keys
