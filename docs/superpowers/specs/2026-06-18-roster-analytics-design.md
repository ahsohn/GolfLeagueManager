# Roster Analytics: Optimal Lineups, Bench Points & Score Audit

**Date:** 2026-06-18
**Status:** Approved

## Summary

Add a suite of "what-if" roster analytics to `/analytics`, driven by fetching every rostered golfer's actual score for every closed tournament this season (not just the golfers who were started). This unlocks views comparing what each team *did* against what they *could have* done, surfaces the value sitting on benches, and audits manually-entered scores against ESPN.

Two new tables are introduced — `golfer_tournament_scores` (ESPN scores for all golfers, roster-independent) and `roster_snapshots` (which golfer held each slot at each tournament's deadline, reconstructed from the waiver log). All views are pure functions over these two tables.

## Motivation

Today, scores are only stored for golfers a team actually *started* (`lineups.fedex_points`, max 4 per team per tournament). There is no record of how a rostered-but-benched golfer scored. That makes it impossible to answer questions like "how many points did I leave on my bench?" or "what would the standings look like if everyone played their best legal lineup?"

The data to answer these is fully available: ESPN's per-player season history (already cached per `(espn_id, season)`) contains every golfer's result for every event, and the `waiver_log` is a validated, gap-free audit trail that lets us reconstruct any team's roster as of any past tournament.

## Decisions (locked during brainstorming)

| Decision | Choice |
|---|---|
| Storage shape | New normalized table (`golfer_tournament_scores`), not JSONB-on-read |
| Roster basis | Historical roster-at-time, reconstructed via waiver-log rewind |
| Optimal lineup definition | Per-week best 4, 8-use-per-slot cap applied greedily, processed chronologically |
| "Points left on the table" | Raw bench points (total points of rostered-but-not-started golfers) |
| Score source for analytics | ESPN-fetched, used uniformly for all golfers (started and benched) |
| Entered-vs-fetched mismatches | Surfaced as a first-class audit view + echoed during backfill |

## Data Reconstruction Feasibility (validated)

A read-only check against the live database (`scripts/validate-reconstruction.ts`) confirmed the historical-roster approach is exact:

- 214 golfers, **214 distinct names, 0 duplicates** → name→`golfer_id` resolution is unambiguous.
- **214/214 golfers have `espn_id`** → zero manual entries; everything is auto-fetchable.
- **0 unresolvable** waiver-log names.
- Waiver-chain consistency: 31 slots had waivers, **0 adjacent chain breaks, 0 final-vs-current mismatches** → rewinding from current roster state is deterministic and lossless.
- Universe: **15 closed tournaments, 13 teams, 158 unique golfers ever rostered** (130 current + 28 dropped).

## Data Architecture

### Table A: `golfer_tournament_scores`

ESPN source-of-truth scores, independent of any roster.

```sql
CREATE TABLE golfer_tournament_scores (
  golfer_id        INTEGER NOT NULL REFERENCES golfers(golfer_id),
  tournament_id    TEXT    NOT NULL REFERENCES tournaments(tournament_id),
  fedex_points     INTEGER NOT NULL,          -- fetched from ESPN
  position_display TEXT,                       -- "T5", "MC", "WD"
  status           TEXT    NOT NULL,           -- 'played' | 'missed_cut' | 'withdrew'
  PRIMARY KEY (golfer_id, tournament_id)
);
CREATE INDEX idx_gts_tournament ON golfer_tournament_scores(tournament_id);
```

One row per golfer per tournament **they appeared in the field**. Absence of a row means the golfer did not play that event ⇒ treated as 0 points / not selectable in optimal lineups. `fedex_points` is `NOT NULL` (missed cut = 0); the "not published yet" `null` state from ESPN is resolved before insert (see Backfill).

### Table B: `roster_snapshots`

Who held each slot at each tournament's deadline.

```sql
CREATE TABLE roster_snapshots (
  tournament_id TEXT    NOT NULL REFERENCES tournaments(tournament_id),
  team_id       INTEGER NOT NULL REFERENCES teams(team_id),
  slot          INTEGER NOT NULL,
  golfer_id     INTEGER NOT NULL REFERENCES golfers(golfer_id),
  PRIMARY KEY (tournament_id, team_id, slot)
);
```

13 teams × 10 slots × 15 tournaments = up to 1,950 rows.

### Pure computation library: `src/lib/roster-analytics.ts`

All derivations are pure functions over the two tables' rows, mirroring how `src/lib/standings-history.ts` is a pure transform fed by a thin route. No DB access inside the lib — it receives plain arrays and returns the view payloads. This keeps every algorithm unit-testable without a database.

## Algorithms

### Roster reconstruction (waiver rewind)

Builds `roster_snapshots` from current `rosters` + `waiver_log`.

For each `(team_id, slot)`:
1. Order that slot's waivers by `timestamp` ascending.
2. The slot's **original (draft) golfer** = the `dropped_golfer` of the first waiver; if the slot never had a waiver, the original = the current roster occupant.
3. For each tournament (with its `deadline`): the occupant = the `added_golfer` of the latest waiver whose `timestamp <= deadline`; if no such waiver, the original golfer.
4. Resolve golfer names → `golfer_id` via the `golfers` table (unambiguous, validated).

Determinism is guaranteed by the validated 0 chain-breaks / 0 mismatches result.

### Optimal lineup (greedy, cap-aware)

Per team, produce the counterfactual "best legal season":
1. Initialize a per-slot use counter at 0 (cap = 8).
2. Process tournaments **chronologically** by deadline.
3. For each tournament, look up each of the team's 10 slots' golfer (from `roster_snapshots`) and that golfer's points (from `golfer_tournament_scores`; missing ⇒ 0).
4. Among slots with remaining uses (`uses < 8`), pick the 4 highest-scoring. Ties broken deterministically (e.g. by slot number) for reproducibility.
5. Increment those 4 slots' use counters; record the optimal 4 and their points for that tournament.

This is legal-by-construction and deterministic. It is not guaranteed globally optimal (a known property of the greedy choice), which matches the agreed definition.

## Views

Seven views, all rendered on `/analytics`.

**Team leaderboards**
1. **Optimal-lineup standings** — each team's greedy-capped best-4/week season total, ranked, displayed next to actual standings.
2. **Manager efficiency** — `actual_points / optimal_points` as a percentage, ranked. Reuses the optimal engine.
3. **Points left on the table** — per team, summed across tournaments: total fetched points of rostered golfers **not** started that week (raw bench points).

**Golfer spotlights**
4. **Most points when not started** — bench points aggregated per golfer across all teams/weeks, ranked.
5. **Benched golfer performances (detail)** — the rows behind #4: `(golfer, team, tournament, points)` where a benched golfer scored. Sortable.

**Highlights & audit**
6. **Biggest single-week blunders** — the largest individual started-X / benched-Y point swings (started a golfer who scored less than an available benched golfer that week). Reuses the optimal engine.
7. **Entered-vs-fetched audit** — `(tournament, team, slot, golfer, entered, fetched, Δ)` for every started slot where `lineups.fedex_points` differs from `golfer_tournament_scores.fedex_points`, sorted by largest `|Δ|`. Renders a visible callout/badge when any mismatch exists.

### Definitions used across views

- **Started** = a `(tournament, team, slot)` present in `lineups`.
- **Benched** = a slot present in `roster_snapshots` for that tournament/team but **not** in `lineups`, whose golfer has a `golfer_tournament_scores` row (i.e. actually played and scored).
- **Actual points** (for efficiency #2) = sum of the team's started golfers' **fetched** scores (not entered — keeps started vs benched on the same basis). The entered values are used only by the audit view #7.

## Presentation

Extends the existing `src/app/analytics/page.tsx` (which already hosts the top-slots widget and the points graph). No new route page.

- **Three sections** in the order above: Team leaderboards, Golfer spotlights, Highlights & audit.
- **Optimal vs. actual** (#1) reuses `StandingsGraph` with an added "optimal" cumulative line overlaid on actual, leveraging its existing `metric` prop / multi-select. All other views are sortable tables in the existing card style.
- The **audit view (#7)** shows a prominent badge/count when discrepancies exist.

## API

One new route returns the entire bundled payload (data is small; one round-trip beats per-view routes):

```
GET /api/analytics/roster
→ {
    optimalStandings: [...],     // #1
    managerEfficiency: [...],    // #2
    pointsLeftOnTable: [...],    // #3
    benchLeadersByGolfer: [...], // #4
    benchPerformances: [...],    // #5
    blunders: [...],             // #6
    discrepancies: [...],        // #7
  }
```

The route reads the two tables (+ `lineups` for the audit), calls `src/lib/roster-analytics.ts`, and returns the result. It follows the mandatory caching guard from CLAUDE.md: `export const dynamic = 'force-dynamic'`, `export const revalidate = 0`, and `noStore()` at the top of the handler.

## Backfill & Sync

### One-time backfill (`scripts/backfill-roster-analytics.ts`)

A Node script (no Vercel timeout) that:
1. Reconstructs `roster_snapshots` for all closed tournaments (pure computation, no API).
2. Collects the 158 unique rostered golfers' `espn_id`s and calls `fetchAndCacheHistories` (reusing the existing rate-limited client; ~80s). Golfers whose ESPN score is still unpublished (`null`) are skipped and reported, not inserted as 0.
3. For each `(golfer, closed tournament)`, uses `findEventResult` to populate `golfer_tournament_scores`.
4. Prints a summary including the **entered-vs-fetched discrepancy report** so mismatches are visible immediately.

Both table builds are idempotent (truncate-and-rebuild or upsert).

### Going forward

A single idempotent `recalculate-analytics` routine rebuilds both tables for a tournament. It is invoked when a tournament is closed (alongside the existing `/api/admin/results` flow). At this scale a wholesale rebuild is cheap, so no incremental logic is needed.

## Testing

**Pure lib (`src/lib/__tests__/roster-analytics.test.ts`)** — the bulk of testing, no DB:
- Waiver rewind: synthetic current roster + waiver log → assert the occupant at a given deadline; cover a slot with multiple waivers, a never-waivered slot, and a waiver exactly on the deadline boundary.
- Greedy optimal: assert the 8-use cap is respected (a slot scoring high every week is capped at 8 selections), exactly 4 picked per week, deterministic tie-breaking, and missing scores treated as 0.
- Bench points (#3) and per-golfer aggregation (#4) from synthetic snapshots + scores.
- Manager efficiency (#2) = actual/optimal on a known fixture.
- Blunders (#6): a constructed case where a low-scoring started golfer sat above a high-scoring benched golfer.
- Discrepancy detection (#7): entered ≠ fetched produces a flagged row with correct Δ; equal values produce none.

**API** — `/api/analytics/roster` returns all seven keys with correct shapes from a synthetic dataset.

**Component** — the optimal-vs-actual overlay renders both lines; the audit section shows its badge when discrepancies are present and hides it when none.

## Files Touched

| File | Change |
|---|---|
| `drizzle/migrations/0008_golfer_tournament_scores.sql` | New table A |
| `drizzle/migrations/0009_roster_snapshots.sql` | New table B |
| `src/lib/roster-analytics.ts` | New — pure computation for all 7 views + rewind + greedy optimal |
| `src/lib/__tests__/roster-analytics.test.ts` | New — unit tests |
| `scripts/backfill-roster-analytics.ts` | New — one-time backfill + discrepancy report |
| `src/app/api/analytics/roster/route.ts` | New — bundled analytics endpoint |
| `src/app/api/admin/recalculate-analytics/route.ts` | New — idempotent rebuild, called on tournament close |
| `src/app/api/admin/results/route.ts` | Hook in the recalculate-analytics rebuild on close |
| `src/components/StandingsGraph.tsx` | Add optional "optimal" overlay line |
| `src/components/` (new table components) | Render the 7 views |
| `src/app/analytics/page.tsx` | Add the three analytics sections |

## Out of Scope

- Standings delta (actual rank vs optimal rank), slot value/usage, and golfer ROI/start-rate views (deferred).
- Recoverable points (optimal − actual) as a view — `#3` uses raw bench points per the decision.
- Globally-optimal (non-greedy) lineup optimization.
- Changing `waiver_log`/`rosters` schema for going-forward tracking (not needed for this backfill).
- Correcting `lineups.fedex_points` from fetched scores — the audit view only *flags*; correction stays a manual admin decision.
- Golfers never rostered by anyone (analytics are scoped to rostered golfers).
