# Roster Analytics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add "what-if" roster analytics to `/analytics` — optimal-lineup standings, manager efficiency, points left on the bench, bench-golfer leaders, biggest single-week blunders, and an entered-vs-fetched score audit — driven by fetching every rostered golfer's score for every closed tournament.

**Architecture:** Two new tables (`golfer_tournament_scores` = ESPN scores for all golfers; `roster_snapshots` = who held each slot at each tournament, reconstructed from `waiver_log`). All derivations are pure functions in `src/lib/` fed by thin readers, mirroring the existing `standings-history.ts` pattern. A one-time script backfills both tables; an idempotent rebuild keeps them current on tournament close. A single bundled API route feeds the UI.

**Tech Stack:** Next.js 14 App Router, TypeScript, Neon Postgres (`@neondatabase/serverless`), Jest + Testing Library, Tailwind, Recharts, `tsx` for scripts.

**Reference spec:** `docs/superpowers/specs/2026-06-18-roster-analytics-design.md`

**Key constants:** lineup size = 4 starters/week; per-slot use cap = 8/season.

---

## Conventions for every task

- Tests run with: `npx jest <path> -v` (config maps `@/` → `src/`).
- Scripts run with: `npx tsx scripts/<name>.ts` (they load `.env.local` themselves; tsconfig `paths` resolves `@/` under tsx).
- Commit after each task with the message shown in its final step.
- Pure-logic files import only types from other modules where possible, so they stay unit-testable without a DB.

---

## Phase 1 — Database tables

### Task 1: Migration for `golfer_tournament_scores`

**Files:**
- Create: `drizzle/migrations/0008_golfer_tournament_scores.sql`
- Create: `scripts/run-sql.ts` (reusable migration runner)

- [ ] **Step 1: Write the migration SQL**

`drizzle/migrations/0008_golfer_tournament_scores.sql`:
```sql
-- ESPN source-of-truth scores for every rostered golfer per tournament,
-- independent of whether the golfer was started by any team.
-- Absence of a row => golfer did not play that event => treated as 0 points.

CREATE TABLE IF NOT EXISTS golfer_tournament_scores (
  golfer_id        INTEGER NOT NULL REFERENCES golfers(golfer_id),
  tournament_id    TEXT    NOT NULL REFERENCES tournaments(tournament_id),
  fedex_points     INTEGER NOT NULL,
  position_display TEXT,
  status           TEXT    NOT NULL CHECK (status IN ('played','missed_cut','withdrew')),
  PRIMARY KEY (golfer_id, tournament_id)
);

CREATE INDEX IF NOT EXISTS idx_gts_tournament ON golfer_tournament_scores(tournament_id);
```

- [ ] **Step 2: Write the migration runner**

`scripts/run-sql.ts`:
```ts
// Apply a .sql file to the database in .env.local.
// Usage: npx tsx scripts/run-sql.ts drizzle/migrations/0008_golfer_tournament_scores.sql
import { config } from 'dotenv';
config({ path: '.env.local' });
import { neon } from '@neondatabase/serverless';
import { readFileSync } from 'fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: tsx scripts/run-sql.ts <file.sql>');
  process.exit(1);
}

const stripComments = (s: string) =>
  s.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').trim();

const statements = readFileSync(file, 'utf8')
  .split(';')
  .map(stripComments)
  .filter(Boolean);

const sql = neon(process.env.DATABASE_URL!);

(async () => {
  for (const stmt of statements) {
    await sql.query(stmt);
    console.log('OK:', stmt.split('\n')[0].slice(0, 70));
  }
  console.log(`Done (${statements.length} statements).`);
})().catch((e) => {
  console.error('ERROR:', e.message);
  process.exit(1);
});
```

- [ ] **Step 3: Apply the migration**

Run: `npx tsx scripts/run-sql.ts drizzle/migrations/0008_golfer_tournament_scores.sql`
Expected: `OK: CREATE TABLE IF NOT EXISTS golfer_tournament_scores (` then `OK: CREATE INDEX ...` then `Done (2 statements).`

- [ ] **Step 4: Verify the table exists**

Run:
```bash
npx tsx -e "import('dotenv').then(d=>d.config({path:'.env.local'})).then(async()=>{const{neon}=await import('@neondatabase/serverless');const sql=neon(process.env.DATABASE_URL);console.log(await sql\`SELECT count(*)::int n FROM golfer_tournament_scores\`)})"
```
Expected: `[ { n: 0 } ]`

- [ ] **Step 5: Commit**

```bash
git add drizzle/migrations/0008_golfer_tournament_scores.sql scripts/run-sql.ts
git commit -m "feat(db): add golfer_tournament_scores table + run-sql migration helper"
```

---

### Task 2: Migration for `roster_snapshots`

**Files:**
- Create: `drizzle/migrations/0009_roster_snapshots.sql`

- [ ] **Step 1: Write the migration SQL**

`drizzle/migrations/0009_roster_snapshots.sql`:
```sql
-- Which golfer occupied each team slot as of each tournament's deadline,
-- reconstructed by rewinding waiver_log from the current rosters table.
-- Rebuilt wholesale by the analytics backfill / recalculate routine.

CREATE TABLE IF NOT EXISTS roster_snapshots (
  tournament_id TEXT    NOT NULL REFERENCES tournaments(tournament_id),
  team_id       INTEGER NOT NULL REFERENCES teams(team_id),
  slot          INTEGER NOT NULL,
  golfer_id     INTEGER NOT NULL REFERENCES golfers(golfer_id),
  PRIMARY KEY (tournament_id, team_id, slot)
);

CREATE INDEX IF NOT EXISTS idx_roster_snapshots_tournament ON roster_snapshots(tournament_id);
```

- [ ] **Step 2: Apply the migration**

Run: `npx tsx scripts/run-sql.ts drizzle/migrations/0009_roster_snapshots.sql`
Expected: two `OK:` lines then `Done (2 statements).`

- [ ] **Step 3: Verify the table exists**

Run:
```bash
npx tsx -e "import('dotenv').then(d=>d.config({path:'.env.local'})).then(async()=>{const{neon}=await import('@neondatabase/serverless');const sql=neon(process.env.DATABASE_URL);console.log(await sql\`SELECT count(*)::int n FROM roster_snapshots\`)})"
```
Expected: `[ { n: 0 } ]`

- [ ] **Step 4: Commit**

```bash
git add drizzle/migrations/0009_roster_snapshots.sql
git commit -m "feat(db): add roster_snapshots table"
```

---

## Phase 2 — Roster reconstruction (pure)

### Task 3: `reconstructRosters` waiver-rewind

**Files:**
- Create: `src/lib/roster-reconstruction.ts`
- Test: `src/lib/__tests__/roster-reconstruction.test.ts`

- [ ] **Step 1: Write the failing test**

`src/lib/__tests__/roster-reconstruction.test.ts`:
```ts
import { reconstructRosters, type CurrentRosterRow, type WaiverRow, type TournamentDeadline } from '@/lib/roster-reconstruction';

const tournaments: TournamentDeadline[] = [
  { tournament_id: 'T1', deadline: '2026-03-01T17:00:00Z' },
  { tournament_id: 'T2', deadline: '2026-04-01T17:00:00Z' },
  { tournament_id: 'T3', deadline: '2026-05-01T17:00:00Z' },
];

describe('reconstructRosters', () => {
  it('uses the current golfer for a slot that never had a waiver', () => {
    const current: CurrentRosterRow[] = [{ team_id: 1, slot: 5, golfer_name: 'Scottie Scheffler' }];
    const out = reconstructRosters(current, [], tournaments);
    expect(out).toHaveLength(3);
    expect(out.every((r) => r.golfer_name === 'Scottie Scheffler')).toBe(true);
  });

  it('rewinds a single waiver: original before the swap, added after', () => {
    const current: CurrentRosterRow[] = [{ team_id: 1, slot: 5, golfer_name: 'Rory McIlroy' }];
    const waivers: WaiverRow[] = [
      { team_id: 1, slot: 5, dropped_golfer: 'Jon Rahm', added_golfer: 'Rory McIlroy', timestamp: '2026-03-15T12:00:00Z' },
    ];
    const out = reconstructRosters(current, waivers, tournaments);
    const byT = Object.fromEntries(out.map((r) => [r.tournament_id, r.golfer_name]));
    expect(byT).toEqual({ T1: 'Jon Rahm', T2: 'Rory McIlroy', T3: 'Rory McIlroy' });
  });

  it('handles multiple waivers on one slot', () => {
    const current: CurrentRosterRow[] = [{ team_id: 1, slot: 5, golfer_name: 'Xander Schauffele' }];
    const waivers: WaiverRow[] = [
      { team_id: 1, slot: 5, dropped_golfer: 'Jon Rahm', added_golfer: 'Rory McIlroy', timestamp: '2026-03-15T12:00:00Z' },
      { team_id: 1, slot: 5, dropped_golfer: 'Rory McIlroy', added_golfer: 'Xander Schauffele', timestamp: '2026-04-15T12:00:00Z' },
    ];
    const out = reconstructRosters(current, waivers, tournaments);
    const byT = Object.fromEntries(out.map((r) => [r.tournament_id, r.golfer_name]));
    expect(byT).toEqual({ T1: 'Jon Rahm', T2: 'Rory McIlroy', T3: 'Xander Schauffele' });
  });

  it('treats a waiver exactly at the deadline as already in effect', () => {
    const current: CurrentRosterRow[] = [{ team_id: 1, slot: 5, golfer_name: 'Rory McIlroy' }];
    const waivers: WaiverRow[] = [
      { team_id: 1, slot: 5, dropped_golfer: 'Jon Rahm', added_golfer: 'Rory McIlroy', timestamp: '2026-04-01T17:00:00Z' },
    ];
    const out = reconstructRosters(current, waivers, tournaments);
    const byT = Object.fromEntries(out.map((r) => [r.tournament_id, r.golfer_name]));
    expect(byT).toEqual({ T1: 'Jon Rahm', T2: 'Rory McIlroy', T3: 'Rory McIlroy' });
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx jest src/lib/__tests__/roster-reconstruction.test.ts -v`
Expected: FAIL — cannot find module `@/lib/roster-reconstruction`.

- [ ] **Step 3: Implement**

`src/lib/roster-reconstruction.ts`:
```ts
export interface CurrentRosterRow {
  team_id: number;
  slot: number;
  golfer_name: string;
}

export interface WaiverRow {
  team_id: number;
  slot: number;
  dropped_golfer: string;
  added_golfer: string;
  timestamp: string; // ISO 8601
}

export interface TournamentDeadline {
  tournament_id: string;
  deadline: string; // ISO 8601
}

export interface ReconstructedSlot {
  tournament_id: string;
  team_id: number;
  slot: number;
  golfer_name: string;
}

const key = (teamId: number, slot: number) => `${teamId}:${slot}`;
const ms = (iso: string) => new Date(iso).getTime();

/**
 * Reconstruct each (team, slot)'s occupant as of every tournament's deadline by
 * rewinding the waiver log from the current roster. Validated against live data:
 * the waiver chain is gap-free, so this is exact.
 */
export function reconstructRosters(
  current: CurrentRosterRow[],
  waivers: WaiverRow[],
  tournaments: TournamentDeadline[],
): ReconstructedSlot[] {
  const waiversByKey = new Map<string, WaiverRow[]>();
  for (const w of waivers) {
    const k = key(w.team_id, w.slot);
    const list = waiversByKey.get(k) ?? [];
    list.push(w);
    waiversByKey.set(k, list);
  }
  for (const list of waiversByKey.values()) {
    list.sort((a, b) => ms(a.timestamp) - ms(b.timestamp));
  }

  const out: ReconstructedSlot[] = [];
  for (const t of tournaments) {
    const deadline = ms(t.deadline);
    for (const c of current) {
      const list = waiversByKey.get(key(c.team_id, c.slot)) ?? [];
      let occupant: string;
      if (list.length === 0) {
        occupant = c.golfer_name;
      } else {
        let latest: WaiverRow | null = null;
        for (const w of list) {
          if (ms(w.timestamp) <= deadline) latest = w;
          else break;
        }
        occupant = latest ? latest.added_golfer : list[0].dropped_golfer;
      }
      out.push({ tournament_id: t.tournament_id, team_id: c.team_id, slot: c.slot, golfer_name: occupant });
    }
  }
  return out;
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx jest src/lib/__tests__/roster-reconstruction.test.ts -v`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/lib/roster-reconstruction.ts src/lib/__tests__/roster-reconstruction.test.ts
git commit -m "feat(analytics): pure waiver-rewind roster reconstruction"
```

---

## Phase 3 — Analytics computation (pure)

All functions live in `src/lib/roster-analytics.ts`. Tasks 4–8 add one function group at a time with tests. **Define the shared types once in Task 4; later tasks import them.**

### Task 4: Shared types + `computeOptimal` (greedy, cap-aware)

**Files:**
- Create: `src/lib/roster-analytics.ts`
- Test: `src/lib/__tests__/roster-analytics.test.ts`

- [ ] **Step 1: Write the failing test**

`src/lib/__tests__/roster-analytics.test.ts`:
```ts
import {
  computeOptimal,
  type ScoreRow,
  type SnapshotRow,
  type TournamentRow,
} from '@/lib/roster-analytics';

// 3 tournaments, 1 team, 5 slots. Helpers to build fixtures compactly.
const tournaments: TournamentRow[] = [
  { tournament_id: 'T1', name: 'One', deadline: '2026-03-01T00:00:00Z' },
  { tournament_id: 'T2', name: 'Two', deadline: '2026-04-01T00:00:00Z' },
  { tournament_id: 'T3', name: 'Three', deadline: '2026-05-01T00:00:00Z' },
];

function snaps(team: number, slots: number[], tIds: string[]): SnapshotRow[] {
  const rows: SnapshotRow[] = [];
  for (const t of tIds) for (const s of slots) {
    rows.push({ tournament_id: t, team_id: team, slot: s, golfer_id: team * 100 + s, golfer_name: `G${team}-${s}` });
  }
  return rows;
}

describe('computeOptimal', () => {
  it('picks the 4 highest-scoring slots each week', () => {
    const snapshots = snaps(1, [1, 2, 3, 4, 5], ['T1']);
    // slot N scores N*10 in T1 -> top 4 are slots 5,4,3,2 = 140
    const scores: ScoreRow[] = [1, 2, 3, 4, 5].map((s) => ({
      golfer_id: 100 + s, tournament_id: 'T1', fedex_points: s * 10, position_display: null, status: 'played',
    }));
    const out = computeOptimal(snapshots, scores, tournaments.slice(0, 1), 8, 4);
    const team = out.find((o) => o.team_id === 1)!;
    expect(team.optimal_total).toBe(140); // 50+40+30+20
    expect(team.weeks[0].slots.sort((a, b) => a - b)).toEqual([2, 3, 4, 5]);
  });

  it('respects the per-slot use cap across the season', () => {
    // 1 slot (slot 1) scores huge every week; with cap=2 it can only be used twice.
    const tIds = ['T1', 'T2', 'T3'];
    const snapshots = snaps(1, [1, 2], tIds);
    const scores: ScoreRow[] = [];
    for (const t of tIds) {
      scores.push({ golfer_id: 101, tournament_id: t, fedex_points: 100, position_display: null, status: 'played' });
      scores.push({ golfer_id: 102, tournament_id: t, fedex_points: 10, position_display: null, status: 'played' });
    }
    // cap=2, lineupSize=1 -> slot 1 used T1,T2 (100+100), then capped so T3 uses slot 2 (10)
    const out = computeOptimal(snapshots, scores, tournaments, 2, 1);
    const team = out.find((o) => o.team_id === 1)!;
    expect(team.optimal_total).toBe(210);
    expect(team.weeks.map((w) => w.slots[0])).toEqual([1, 1, 2]);
  });

  it('treats a golfer with no score row as 0 points', () => {
    const snapshots = snaps(1, [1, 2], ['T1']);
    const scores: ScoreRow[] = [
      { golfer_id: 101, tournament_id: 'T1', fedex_points: 30, position_display: null, status: 'played' },
      // slot 2 (golfer 102) has no row -> 0
    ];
    const out = computeOptimal(snapshots, scores, tournaments.slice(0, 1), 8, 4);
    expect(out[0].optimal_total).toBe(30);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx jest src/lib/__tests__/roster-analytics.test.ts -v`
Expected: FAIL — cannot find module `@/lib/roster-analytics`.

- [ ] **Step 3: Implement**

`src/lib/roster-analytics.ts`:
```ts
// ---- Shared input row types (numbers already coerced by the caller) ----
export interface ScoreRow {
  golfer_id: number;
  tournament_id: string;
  fedex_points: number;
  position_display: string | null;
  status: string;
}

export interface SnapshotRow {
  tournament_id: string;
  team_id: number;
  slot: number;
  golfer_id: number;
  golfer_name: string;
}

export interface StartedRow {
  tournament_id: string;
  team_id: number;
  slot: number;
  entered_points: number | null; // from lineups.fedex_points
}

export interface TournamentRow {
  tournament_id: string;
  name: string;
  deadline: string;
}

export interface TeamRow {
  team_id: number;
  team_name: string;
}

export const USE_CAP = 8;
export const LINEUP_SIZE = 4;

// ---- internal helpers ----
const scoreKey = (golferId: number, tournamentId: string) => `${golferId}:${tournamentId}`;

/** Map of `${golfer_id}:${tournament_id}` -> fetched points. Missing => golfer didn't play. */
export function buildScoreMap(scores: ScoreRow[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const s of scores) m.set(scoreKey(s.golfer_id, s.tournament_id), s.fedex_points);
  return m;
}

const pointsFor = (m: Map<string, number>, golferId: number, tournamentId: string) =>
  m.get(scoreKey(golferId, tournamentId)) ?? 0;

// ---- optimal lineup (greedy, cap-aware) ----
export interface WeekPick {
  tournament_id: string;
  slots: number[];
  points: number;
}
export interface OptimalTeam {
  team_id: number;
  optimal_total: number;
  weeks: WeekPick[];
}

export function computeOptimal(
  snapshots: SnapshotRow[],
  scores: ScoreRow[],
  tournaments: TournamentRow[],
  cap: number = USE_CAP,
  lineupSize: number = LINEUP_SIZE,
): OptimalTeam[] {
  const scoreMap = buildScoreMap(scores);
  const orderedTournaments = [...tournaments].sort(
    (a, b) => new Date(a.deadline).getTime() - new Date(b.deadline).getTime(),
  );

  // snapshots indexed by `${team}:${tournament}` -> rows
  const byTeamTournament = new Map<string, SnapshotRow[]>();
  const teamIds = new Set<number>();
  for (const s of snapshots) {
    teamIds.add(s.team_id);
    const k = `${s.team_id}:${s.tournament_id}`;
    const list = byTeamTournament.get(k) ?? [];
    list.push(s);
    byTeamTournament.set(k, list);
  }

  const out: OptimalTeam[] = [];
  for (const teamId of Array.from(teamIds).sort((a, b) => a - b)) {
    const uses = new Map<number, number>(); // slot -> times used
    const weeks: WeekPick[] = [];
    let total = 0;

    for (const t of orderedTournaments) {
      const slotsThisWeek = byTeamTournament.get(`${teamId}:${t.tournament_id}`) ?? [];
      const candidates = slotsThisWeek
        .filter((s) => (uses.get(s.slot) ?? 0) < cap)
        .map((s) => ({ slot: s.slot, points: pointsFor(scoreMap, s.golfer_id, t.tournament_id) }))
        .sort((a, b) => (b.points - a.points) || (a.slot - b.slot)); // tie-break: lower slot first

      const picked = candidates.slice(0, lineupSize);
      let weekPoints = 0;
      for (const p of picked) {
        weekPoints += p.points;
        uses.set(p.slot, (uses.get(p.slot) ?? 0) + 1);
      }
      total += weekPoints;
      weeks.push({ tournament_id: t.tournament_id, slots: picked.map((p) => p.slot), points: weekPoints });
    }

    out.push({ team_id: teamId, optimal_total: total, weeks });
  }
  return out;
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx jest src/lib/__tests__/roster-analytics.test.ts -v`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/lib/roster-analytics.ts src/lib/__tests__/roster-analytics.test.ts
git commit -m "feat(analytics): greedy cap-aware optimal lineup engine"
```

---

### Task 5: `computeActual` (fetched-basis actual points)

**Files:**
- Modify: `src/lib/roster-analytics.ts`
- Test: `src/lib/__tests__/roster-analytics.test.ts`

- [ ] **Step 1: Add the failing test**

Append to `src/lib/__tests__/roster-analytics.test.ts`:
```ts
import { computeActual, type StartedRow } from '@/lib/roster-analytics';

describe('computeActual', () => {
  it('sums fetched points for the slots a team actually started', () => {
    const snapshots: SnapshotRow[] = [
      { tournament_id: 'T1', team_id: 1, slot: 1, golfer_id: 101, golfer_name: 'A' },
      { tournament_id: 'T1', team_id: 1, slot: 2, golfer_id: 102, golfer_name: 'B' },
      { tournament_id: 'T1', team_id: 1, slot: 3, golfer_id: 103, golfer_name: 'C' },
    ];
    const scores: ScoreRow[] = [
      { golfer_id: 101, tournament_id: 'T1', fedex_points: 50, position_display: null, status: 'played' },
      { golfer_id: 102, tournament_id: 'T1', fedex_points: 20, position_display: null, status: 'played' },
      { golfer_id: 103, tournament_id: 'T1', fedex_points: 99, position_display: null, status: 'played' },
    ];
    // started slots 1 and 2 only (note: uses FETCHED 50+20, ignores entered_points value)
    const started: StartedRow[] = [
      { tournament_id: 'T1', team_id: 1, slot: 1, entered_points: 999 },
      { tournament_id: 'T1', team_id: 1, slot: 2, entered_points: null },
    ];
    const out = computeActual(snapshots, scores, started);
    expect(out.get(1)).toBe(70);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx jest src/lib/__tests__/roster-analytics.test.ts -t computeActual -v`
Expected: FAIL — `computeActual` is not exported.

- [ ] **Step 3: Implement**

Append to `src/lib/roster-analytics.ts`:
```ts
// Index snapshots by `${tournament}:${team}:${slot}` -> golfer_id
function snapshotSlotIndex(snapshots: SnapshotRow[]): Map<string, SnapshotRow> {
  const m = new Map<string, SnapshotRow>();
  for (const s of snapshots) m.set(`${s.tournament_id}:${s.team_id}:${s.slot}`, s);
  return m;
}

/** Per-team actual season points, scored on the FETCHED basis (consistent with optimal/bench). */
export function computeActual(
  snapshots: SnapshotRow[],
  scores: ScoreRow[],
  started: StartedRow[],
): Map<number, number> {
  const scoreMap = buildScoreMap(scores);
  const slotIndex = snapshotSlotIndex(snapshots);
  const totals = new Map<number, number>();
  for (const row of started) {
    const snap = slotIndex.get(`${row.tournament_id}:${row.team_id}:${row.slot}`);
    if (!snap) continue; // started slot with no reconstructed golfer (shouldn't happen)
    const pts = pointsFor(scoreMap, snap.golfer_id, row.tournament_id);
    totals.set(row.team_id, (totals.get(row.team_id) ?? 0) + pts);
  }
  return totals;
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx jest src/lib/__tests__/roster-analytics.test.ts -t computeActual -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/roster-analytics.ts src/lib/__tests__/roster-analytics.test.ts
git commit -m "feat(analytics): fetched-basis actual points per team"
```

---

### Task 6: `computeBench` (views #3, #4, #5)

**Files:**
- Modify: `src/lib/roster-analytics.ts`
- Test: `src/lib/__tests__/roster-analytics.test.ts`

- [ ] **Step 1: Add the failing test**

Append to `src/lib/__tests__/roster-analytics.test.ts`:
```ts
import { computeBench } from '@/lib/roster-analytics';

describe('computeBench', () => {
  const snapshots: SnapshotRow[] = [
    { tournament_id: 'T1', team_id: 1, slot: 1, golfer_id: 101, golfer_name: 'Starter' },
    { tournament_id: 'T1', team_id: 1, slot: 2, golfer_id: 102, golfer_name: 'Bench Hi' },
    { tournament_id: 'T1', team_id: 1, slot: 3, golfer_id: 103, golfer_name: 'Bench Zero' },
  ];
  const scores: ScoreRow[] = [
    { golfer_id: 101, tournament_id: 'T1', fedex_points: 40, position_display: null, status: 'played' },
    { golfer_id: 102, tournament_id: 'T1', fedex_points: 75, position_display: 'T3', status: 'played' },
    { golfer_id: 103, tournament_id: 'T1', fedex_points: 0, position_display: 'MC', status: 'missed_cut' },
  ];
  const started: StartedRow[] = [{ tournament_id: 'T1', team_id: 1, slot: 1, entered_points: 40 }];
  const teams: TeamRow[] = [{ team_id: 1, team_name: 'Alpha' }];
  const tournaments2: TournamentRow[] = [{ tournament_id: 'T1', name: 'One', deadline: '2026-03-01T00:00:00Z' }];

  it('sums raw bench points per team (#3)', () => {
    const { perTeam } = computeBench(snapshots, scores, started, teams, tournaments2);
    expect(perTeam.get(1)).toBe(75); // 75 (Bench Hi) + 0 (Bench Zero)
  });

  it('aggregates bench points per golfer (#4)', () => {
    const { perGolfer } = computeBench(snapshots, scores, started, teams, tournaments2);
    expect(perGolfer).toContainEqual({ golfer_id: 102, golfer_name: 'Bench Hi', total_points: 75, appearances: 1 });
    // Bench Zero scored 0 -> still counts as a benched appearance but 0 points
    expect(perGolfer.find((g) => g.golfer_id === 103)?.total_points).toBe(0);
  });

  it('lists individual benched performances with points > 0 (#5)', () => {
    const { details } = computeBench(snapshots, scores, started, teams, tournaments2);
    expect(details).toEqual([
      { golfer_name: 'Bench Hi', team_name: 'Alpha', tournament_name: 'One', points: 75 },
    ]);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx jest src/lib/__tests__/roster-analytics.test.ts -t computeBench -v`
Expected: FAIL — `computeBench` not exported.

- [ ] **Step 3: Implement**

Append to `src/lib/roster-analytics.ts`:
```ts
export interface BenchGolferRow {
  golfer_id: number;
  golfer_name: string;
  total_points: number;
  appearances: number; // weeks benched (regardless of points)
}
export interface BenchPerfRow {
  golfer_name: string;
  team_name: string;
  tournament_name: string;
  points: number;
}
export interface BenchResult {
  perTeam: Map<number, number>;
  perGolfer: BenchGolferRow[];
  details: BenchPerfRow[];
}

export function computeBench(
  snapshots: SnapshotRow[],
  scores: ScoreRow[],
  started: StartedRow[],
  teams: TeamRow[],
  tournaments: TournamentRow[],
): BenchResult {
  const scoreMap = buildScoreMap(scores);
  const teamName = new Map(teams.map((t) => [t.team_id, t.team_name]));
  const tournamentName = new Map(tournaments.map((t) => [t.tournament_id, t.name]));
  const startedSet = new Set(started.map((s) => `${s.tournament_id}:${s.team_id}:${s.slot}`));

  const perTeam = new Map<number, number>();
  const perGolferMap = new Map<number, BenchGolferRow>();
  const details: BenchPerfRow[] = [];

  for (const snap of snapshots) {
    const wasStarted = startedSet.has(`${snap.tournament_id}:${snap.team_id}:${snap.slot}`);
    if (wasStarted) continue; // benched = rostered but not started
    const pts = pointsFor(scoreMap, snap.golfer_id, snap.tournament_id);

    perTeam.set(snap.team_id, (perTeam.get(snap.team_id) ?? 0) + pts);

    const g = perGolferMap.get(snap.golfer_id) ?? {
      golfer_id: snap.golfer_id,
      golfer_name: snap.golfer_name,
      total_points: 0,
      appearances: 0,
    };
    g.total_points += pts;
    g.appearances += 1;
    perGolferMap.set(snap.golfer_id, g);

    if (pts > 0) {
      details.push({
        golfer_name: snap.golfer_name,
        team_name: teamName.get(snap.team_id) ?? String(snap.team_id),
        tournament_name: tournamentName.get(snap.tournament_id) ?? snap.tournament_id,
        points: pts,
      });
    }
  }

  const perGolfer = Array.from(perGolferMap.values()).sort((a, b) => b.total_points - a.total_points);
  details.sort((a, b) => b.points - a.points);
  return { perTeam, perGolfer, details };
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx jest src/lib/__tests__/roster-analytics.test.ts -t computeBench -v`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/lib/roster-analytics.ts src/lib/__tests__/roster-analytics.test.ts
git commit -m "feat(analytics): bench points per team, per golfer, and detail rows"
```

---

### Task 7: `computeBlunders` (#6) and `computeDiscrepancies` (#7)

**Files:**
- Modify: `src/lib/roster-analytics.ts`
- Test: `src/lib/__tests__/roster-analytics.test.ts`

- [ ] **Step 1: Add the failing test**

Append to `src/lib/__tests__/roster-analytics.test.ts`:
```ts
import { computeBlunders, computeDiscrepancies } from '@/lib/roster-analytics';

describe('computeBlunders', () => {
  it('flags the worst start-vs-bench swap per team-week', () => {
    const snapshots: SnapshotRow[] = [
      { tournament_id: 'T1', team_id: 1, slot: 1, golfer_id: 101, golfer_name: 'StartedLow' },
      { tournament_id: 'T1', team_id: 1, slot: 2, golfer_id: 102, golfer_name: 'BenchedHigh' },
    ];
    const scores: ScoreRow[] = [
      { golfer_id: 101, tournament_id: 'T1', fedex_points: 5, position_display: null, status: 'played' },
      { golfer_id: 102, tournament_id: 'T1', fedex_points: 80, position_display: null, status: 'played' },
    ];
    const started: StartedRow[] = [{ tournament_id: 'T1', team_id: 1, slot: 1, entered_points: 5 }];
    const teams: TeamRow[] = [{ team_id: 1, team_name: 'Alpha' }];
    const tournaments2: TournamentRow[] = [{ tournament_id: 'T1', name: 'One', deadline: '2026-03-01T00:00:00Z' }];
    const out = computeBlunders(snapshots, scores, started, teams, tournaments2);
    expect(out).toEqual([
      {
        tournament_name: 'One', team_name: 'Alpha',
        started_golfer: 'StartedLow', started_points: 5,
        benched_golfer: 'BenchedHigh', benched_points: 80, swing: 75,
      },
    ]);
  });

  it('produces no blunder when the best bench did not beat the worst start', () => {
    const snapshots: SnapshotRow[] = [
      { tournament_id: 'T1', team_id: 1, slot: 1, golfer_id: 101, golfer_name: 'StartedHigh' },
      { tournament_id: 'T1', team_id: 1, slot: 2, golfer_id: 102, golfer_name: 'BenchedLow' },
    ];
    const scores: ScoreRow[] = [
      { golfer_id: 101, tournament_id: 'T1', fedex_points: 60, position_display: null, status: 'played' },
      { golfer_id: 102, tournament_id: 'T1', fedex_points: 10, position_display: null, status: 'played' },
    ];
    const started: StartedRow[] = [{ tournament_id: 'T1', team_id: 1, slot: 1, entered_points: 60 }];
    const teams: TeamRow[] = [{ team_id: 1, team_name: 'Alpha' }];
    const tournaments2: TournamentRow[] = [{ tournament_id: 'T1', name: 'One', deadline: '2026-03-01T00:00:00Z' }];
    expect(computeBlunders(snapshots, scores, started, teams, tournaments2)).toEqual([]);
  });
});

describe('computeDiscrepancies', () => {
  const snapshots: SnapshotRow[] = [
    { tournament_id: 'T1', team_id: 1, slot: 1, golfer_id: 101, golfer_name: 'Spaun' },
    { tournament_id: 'T1', team_id: 1, slot: 2, golfer_id: 102, golfer_name: 'Match' },
  ];
  const scores: ScoreRow[] = [
    { golfer_id: 101, tournament_id: 'T1', fedex_points: 267, position_display: 'T5', status: 'played' },
    { golfer_id: 102, tournament_id: 'T1', fedex_points: 30, position_display: null, status: 'played' },
  ];
  const teams: TeamRow[] = [{ team_id: 1, team_name: 'Alpha' }];
  const tournaments2: TournamentRow[] = [{ tournament_id: 'T1', name: 'One', deadline: '2026-03-01T00:00:00Z' }];

  it('flags started slots whose entered points differ from fetched', () => {
    const started: StartedRow[] = [
      { tournament_id: 'T1', team_id: 1, slot: 1, entered_points: 200 }, // entered 200, fetched 267
      { tournament_id: 'T1', team_id: 1, slot: 2, entered_points: 30 },  // matches -> no row
    ];
    const out = computeDiscrepancies(snapshots, scores, started, teams, tournaments2);
    expect(out).toEqual([
      {
        tournament_name: 'One', team_name: 'Alpha', slot: 1, golfer_name: 'Spaun',
        entered: 200, fetched: 267, delta: 67,
      },
    ]);
  });

  it('ignores started slots with no entered points yet', () => {
    const started: StartedRow[] = [{ tournament_id: 'T1', team_id: 1, slot: 1, entered_points: null }];
    expect(computeDiscrepancies(snapshots, scores, started, teams, tournaments2)).toEqual([]);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx jest src/lib/__tests__/roster-analytics.test.ts -t "computeBlunders|computeDiscrepancies" -v`
Expected: FAIL — functions not exported.

- [ ] **Step 3: Implement**

Append to `src/lib/roster-analytics.ts`:
```ts
export interface BlunderRow {
  tournament_name: string;
  team_name: string;
  started_golfer: string;
  started_points: number;
  benched_golfer: string;
  benched_points: number;
  swing: number;
}

export function computeBlunders(
  snapshots: SnapshotRow[],
  scores: ScoreRow[],
  started: StartedRow[],
  teams: TeamRow[],
  tournaments: TournamentRow[],
): BlunderRow[] {
  const scoreMap = buildScoreMap(scores);
  const teamName = new Map(teams.map((t) => [t.team_id, t.team_name]));
  const tournamentName = new Map(tournaments.map((t) => [t.tournament_id, t.name]));
  const startedSet = new Set(started.map((s) => `${s.tournament_id}:${s.team_id}:${s.slot}`));

  // group snapshots by team-week
  const groups = new Map<string, SnapshotRow[]>();
  for (const s of snapshots) {
    const k = `${s.tournament_id}:${s.team_id}`;
    const list = groups.get(k) ?? [];
    list.push(s);
    groups.set(k, list);
  }

  const out: BlunderRow[] = [];
  for (const [k, rows] of groups) {
    const [tournamentId, teamIdStr] = k.split(':');
    const teamId = Number(teamIdStr);
    const startedRows = rows.filter((r) => startedSet.has(`${r.tournament_id}:${r.team_id}:${r.slot}`));
    const benchedRows = rows.filter((r) => !startedSet.has(`${r.tournament_id}:${r.team_id}:${r.slot}`));
    if (startedRows.length === 0 || benchedRows.length === 0) continue;

    const withPts = (r: SnapshotRow) => ({ r, pts: pointsFor(scoreMap, r.golfer_id, r.tournament_id) });
    const worstStart = startedRows.map(withPts).sort((a, b) => a.pts - b.pts)[0];
    const bestBench = benchedRows.map(withPts).sort((a, b) => b.pts - a.pts)[0];

    if (bestBench.pts > worstStart.pts) {
      out.push({
        tournament_name: tournamentName.get(tournamentId) ?? tournamentId,
        team_name: teamName.get(teamId) ?? teamIdStr,
        started_golfer: worstStart.r.golfer_name,
        started_points: worstStart.pts,
        benched_golfer: bestBench.r.golfer_name,
        benched_points: bestBench.pts,
        swing: bestBench.pts - worstStart.pts,
      });
    }
  }
  out.sort((a, b) => b.swing - a.swing);
  return out;
}

export interface DiscrepancyRow {
  tournament_name: string;
  team_name: string;
  slot: number;
  golfer_name: string;
  entered: number;
  fetched: number;
  delta: number; // fetched - entered
}

export function computeDiscrepancies(
  snapshots: SnapshotRow[],
  scores: ScoreRow[],
  started: StartedRow[],
  teams: TeamRow[],
  tournaments: TournamentRow[],
): DiscrepancyRow[] {
  const scoreMap = buildScoreMap(scores);
  const slotIndex = snapshotSlotIndex(snapshots);
  const teamName = new Map(teams.map((t) => [t.team_id, t.team_name]));
  const tournamentName = new Map(tournaments.map((t) => [t.tournament_id, t.name]));

  const out: DiscrepancyRow[] = [];
  for (const row of started) {
    if (row.entered_points === null) continue;
    const snap = slotIndex.get(`${row.tournament_id}:${row.team_id}:${row.slot}`);
    if (!snap) continue;
    const fetched = pointsFor(scoreMap, snap.golfer_id, row.tournament_id);
    if (fetched === row.entered_points) continue;
    out.push({
      tournament_name: tournamentName.get(row.tournament_id) ?? row.tournament_id,
      team_name: teamName.get(row.team_id) ?? String(row.team_id),
      slot: row.slot,
      golfer_name: snap.golfer_name,
      entered: row.entered_points,
      fetched,
      delta: fetched - row.entered_points,
    });
  }
  out.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  return out;
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx jest src/lib/__tests__/roster-analytics.test.ts -t "computeBlunders|computeDiscrepancies" -v`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/lib/roster-analytics.ts src/lib/__tests__/roster-analytics.test.ts
git commit -m "feat(analytics): biggest blunders and entered-vs-fetched discrepancies"
```

---

### Task 8: `computeRosterAnalytics` aggregator (+ team leaderboard rows)

**Files:**
- Modify: `src/lib/roster-analytics.ts`
- Test: `src/lib/__tests__/roster-analytics.test.ts`

- [ ] **Step 1: Add the failing test**

Append to `src/lib/__tests__/roster-analytics.test.ts`:
```ts
import { computeRosterAnalytics } from '@/lib/roster-analytics';

describe('computeRosterAnalytics', () => {
  it('assembles all seven view payloads with team leaderboard + ranks', () => {
    const teams: TeamRow[] = [{ team_id: 1, team_name: 'Alpha' }, { team_id: 2, team_name: 'Beta' }];
    const tournaments2: TournamentRow[] = [{ tournament_id: 'T1', name: 'One', deadline: '2026-03-01T00:00:00Z' }];
    const snapshots: SnapshotRow[] = [
      { tournament_id: 'T1', team_id: 1, slot: 1, golfer_id: 101, golfer_name: 'A1' },
      { tournament_id: 'T1', team_id: 1, slot: 2, golfer_id: 102, golfer_name: 'A2' },
      { tournament_id: 'T1', team_id: 2, slot: 1, golfer_id: 201, golfer_name: 'B1' },
    ];
    const scores: ScoreRow[] = [
      { golfer_id: 101, tournament_id: 'T1', fedex_points: 10, position_display: null, status: 'played' },
      { golfer_id: 102, tournament_id: 'T1', fedex_points: 90, position_display: null, status: 'played' },
      { golfer_id: 201, tournament_id: 'T1', fedex_points: 50, position_display: null, status: 'played' },
    ];
    // Alpha started its weak slot (10), benching the 90. Beta started its 50.
    const started: StartedRow[] = [
      { tournament_id: 'T1', team_id: 1, slot: 1, entered_points: 10 },
      { tournament_id: 'T1', team_id: 2, slot: 1, entered_points: 50 },
    ];

    const result = computeRosterAnalytics({ snapshots, scores, started, teams, tournaments: tournaments2 });

    const alpha = result.teamAnalytics.find((t) => t.team_id === 1)!;
    expect(alpha.actual_points).toBe(10);
    expect(alpha.optimal_points).toBe(100); // 90 + 10, both slots fit under lineup size 4
    expect(alpha.bench_points).toBe(90);
    expect(alpha.efficiency).toBeCloseTo(0.1, 5);

    // Beta optimal == actual == 50, efficiency 1.0 -> Beta ranks #1 actual, Alpha #1 optimal
    const beta = result.teamAnalytics.find((t) => t.team_id === 2)!;
    expect(beta.actual_rank).toBe(1);
    expect(alpha.optimal_rank).toBe(1);

    expect(result.benchLeadersByGolfer[0].golfer_name).toBe('A2');
    expect(result.benchPerformances[0]).toMatchObject({ golfer_name: 'A2', points: 90 });
    expect(result.blunders[0]).toMatchObject({ started_golfer: 'A1', benched_golfer: 'A2', swing: 80 });
    expect(result.discrepancies).toEqual([]); // entered == fetched everywhere
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx jest src/lib/__tests__/roster-analytics.test.ts -t computeRosterAnalytics -v`
Expected: FAIL — `computeRosterAnalytics` not exported.

- [ ] **Step 3: Implement**

Append to `src/lib/roster-analytics.ts`:
```ts
export interface TeamAnalyticsRow {
  team_id: number;
  team_name: string;
  actual_points: number;
  optimal_points: number;
  efficiency: number;   // actual / optimal (0 when optimal is 0)
  bench_points: number; // raw points left on the bench
  actual_rank: number;
  optimal_rank: number;
}

export interface RosterAnalytics {
  teamAnalytics: TeamAnalyticsRow[];      // views #1, #2, #3
  benchLeadersByGolfer: BenchGolferRow[]; // view #4
  benchPerformances: BenchPerfRow[];      // view #5
  blunders: BlunderRow[];                 // view #6
  discrepancies: DiscrepancyRow[];        // view #7
}

export interface RosterAnalyticsInput {
  snapshots: SnapshotRow[];
  scores: ScoreRow[];
  started: StartedRow[];
  teams: TeamRow[];
  tournaments: TournamentRow[];
}

function rankBy<T>(items: T[], value: (t: T) => number): Map<T, number> {
  const sorted = [...items].sort((a, b) => value(b) - value(a));
  const ranks = new Map<T, number>();
  let rank = 1;
  sorted.forEach((item, idx) => {
    if (idx > 0 && value(item) < value(sorted[idx - 1])) rank = idx + 1;
    ranks.set(item, rank);
  });
  return ranks;
}

export function computeRosterAnalytics(input: RosterAnalyticsInput): RosterAnalytics {
  const { snapshots, scores, started, teams, tournaments } = input;

  const optimal = computeOptimal(snapshots, scores, tournaments);
  const optimalByTeam = new Map(optimal.map((o) => [o.team_id, o.optimal_total]));
  const actualByTeam = computeActual(snapshots, scores, started);
  const bench = computeBench(snapshots, scores, started, teams, tournaments);

  const rows: TeamAnalyticsRow[] = teams.map((t) => {
    const actual = actualByTeam.get(t.team_id) ?? 0;
    const opt = optimalByTeam.get(t.team_id) ?? 0;
    return {
      team_id: t.team_id,
      team_name: t.team_name,
      actual_points: actual,
      optimal_points: opt,
      efficiency: opt > 0 ? actual / opt : 0,
      bench_points: bench.perTeam.get(t.team_id) ?? 0,
      actual_rank: 0,
      optimal_rank: 0,
    };
  });

  const actualRanks = rankBy(rows, (r) => r.actual_points);
  const optimalRanks = rankBy(rows, (r) => r.optimal_points);
  for (const r of rows) {
    r.actual_rank = actualRanks.get(r)!;
    r.optimal_rank = optimalRanks.get(r)!;
  }
  rows.sort((a, b) => b.optimal_points - a.optimal_points);

  return {
    teamAnalytics: rows,
    benchLeadersByGolfer: bench.perGolfer,
    benchPerformances: bench.details,
    blunders: computeBlunders(snapshots, scores, started, teams, tournaments),
    discrepancies: computeDiscrepancies(snapshots, scores, started, teams, tournaments),
  };
}
```

- [ ] **Step 4: Run the full analytics suite**

Run: `npx jest src/lib/__tests__/roster-analytics.test.ts -v`
Expected: PASS (all tasks 4–8 tests green).

- [ ] **Step 5: Commit**

```bash
git add src/lib/roster-analytics.ts src/lib/__tests__/roster-analytics.test.ts
git commit -m "feat(analytics): roster-analytics aggregator with team leaderboard + ranks"
```

---

## Phase 4 — Backfill

### Task 9: Backfill script (populate both tables + discrepancy report)

**Files:**
- Create: `scripts/backfill-roster-analytics.ts`

This is a runnable script (not unit-tested); verification is running it against the live DB and checking row counts.

- [ ] **Step 1: Write the script**

`scripts/backfill-roster-analytics.ts`:
```ts
// One-time backfill for roster analytics. Rebuilds roster_snapshots (waiver rewind)
// and golfer_tournament_scores (ESPN), then prints the entered-vs-fetched report.
// Usage: npx tsx scripts/backfill-roster-analytics.ts
import { config } from 'dotenv';
config({ path: '.env.local' });
import { neon } from '@neondatabase/serverless';
import { reconstructRosters, type CurrentRosterRow, type WaiverRow, type TournamentDeadline } from '../src/lib/roster-reconstruction';
import { fetchAndCacheHistories, type CacheRowRecord } from '../src/lib/scoring/fetch-and-cache-histories';
import { findEventResult } from '../src/lib/scoring/find-event-result';
import { ESPNClient, type PlayerSeasonHistory } from '../src/lib/egolfapi';
import { computeDiscrepancies, type ScoreRow, type SnapshotRow, type StartedRow, type TeamRow, type TournamentRow } from '../src/lib/roster-analytics';

const sql = neon(process.env.DATABASE_URL!);

function deriveStatus(positionDisplay: string | null): 'played' | 'missed_cut' | 'withdrew' {
  const p = (positionDisplay || '').toUpperCase();
  if (p === 'MC') return 'missed_cut';
  if (p === 'WD' || p === 'DQ') return 'withdrew';
  return 'played';
}

async function main() {
  // ---- Load source data ----
  const closed = (await sql`
    SELECT tournament_id, name, deadline, espn_event_id, season
    FROM tournaments WHERE status = 'closed' ORDER BY deadline ASC
  `) as { tournament_id: string; name: string; deadline: string; espn_event_id: string; season: number }[];

  const teams = (await sql`SELECT team_id, team_name FROM teams`) as TeamRow[];

  const current = (await sql`
    SELECT r.team_id, r.slot, g.name AS golfer_name
    FROM rosters r JOIN golfers g USING (golfer_id)
  `) as CurrentRosterRow[];

  const waivers = (await sql`
    SELECT team_id, slot, dropped_golfer, added_golfer, timestamp FROM waiver_log
  `) as WaiverRow[];

  const golferRows = (await sql`SELECT golfer_id, name, espn_id FROM golfers`) as
    { golfer_id: number; name: string; espn_id: string | null }[];
  const idByName = new Map(golferRows.map((g) => [g.name, g.golfer_id]));
  const espnByGolferId = new Map(golferRows.map((g) => [g.golfer_id, g.espn_id]));

  // ---- 1. Reconstruct roster_snapshots ----
  const deadlines: TournamentDeadline[] = closed.map((t) => ({ tournament_id: t.tournament_id, deadline: t.deadline }));
  const reconstructed = reconstructRosters(current, waivers, deadlines);
  const snapshotInserts = reconstructed
    .map((r) => ({ ...r, golfer_id: idByName.get(r.golfer_name) }))
    .filter((r): r is typeof r & { golfer_id: number } => r.golfer_id !== undefined);

  const unresolved = reconstructed.length - snapshotInserts.length;
  if (unresolved > 0) console.warn(`WARNING: ${unresolved} reconstructed slots had unresolvable golfer names`);

  await sql`TRUNCATE roster_snapshots`;
  for (const r of snapshotInserts) {
    await sql`
      INSERT INTO roster_snapshots (tournament_id, team_id, slot, golfer_id)
      VALUES (${r.tournament_id}, ${r.team_id}, ${r.slot}, ${r.golfer_id})
      ON CONFLICT (tournament_id, team_id, slot) DO UPDATE SET golfer_id = EXCLUDED.golfer_id
    `;
  }
  console.log(`roster_snapshots: ${snapshotInserts.length} rows`);

  // ---- 2. Fetch ESPN scores for every rostered golfer ----
  const golferIds = Array.from(new Set(snapshotInserts.map((r) => r.golfer_id)));
  const espnIds = Array.from(new Set(
    golferIds.map((id) => espnByGolferId.get(id)).filter((x): x is string => !!x),
  ));
  const season = closed[0]?.season ?? new Date().getUTCFullYear();

  const io = {
    async cacheRead(ids: string[], s: number): Promise<CacheRowRecord[]> {
      const rows = (await sql`
        SELECT espn_id, season, fetched_at, payload FROM player_history_cache
        WHERE espn_id = ANY(${ids}::text[]) AND season = ${s}
      `) as { espn_id: string; season: number; fetched_at: string; payload: PlayerSeasonHistory }[];
      return rows.map((r) => ({ espn_id: r.espn_id, season: r.season, fetched_at: new Date(r.fetched_at), payload: r.payload }));
    },
    async cacheUpsert(espnId: string, s: number, payload: PlayerSeasonHistory) {
      await sql`
        INSERT INTO player_history_cache (espn_id, season, payload, fetched_at)
        VALUES (${espnId}, ${s}, ${JSON.stringify(payload)}::jsonb, NOW())
        ON CONFLICT (espn_id, season) DO UPDATE SET payload = EXCLUDED.payload, fetched_at = NOW()
      `;
    },
  };

  const client = new ESPNClient({ delayMs: 500 });
  console.log(`Fetching histories for ${espnIds.length} golfers (~${Math.round(espnIds.length * 0.5)}s)...`);
  const histories = await fetchAndCacheHistories(espnIds, season, io, client);

  // ---- 3. Populate golfer_tournament_scores ----
  const espnIdByGolferId = espnByGolferId;
  let scoreRows = 0;
  const unpublished: string[] = [];
  await sql`TRUNCATE golfer_tournament_scores`;
  for (const golferId of golferIds) {
    const espnId = espnIdByGolferId.get(golferId);
    if (!espnId) continue;
    const history = histories.get(espnId) ?? null;
    for (const t of closed) {
      const result = findEventResult(history, t.espn_event_id);
      if (!result) continue; // did not play
      if (result.fedexPoints === null) { unpublished.push(`${golferId}@${t.tournament_id}`); continue; }
      await sql`
        INSERT INTO golfer_tournament_scores (golfer_id, tournament_id, fedex_points, position_display, status)
        VALUES (${golferId}, ${t.tournament_id}, ${result.fedexPoints}, ${result.positionDisplay ?? null}, ${deriveStatus(result.positionDisplay)})
        ON CONFLICT (golfer_id, tournament_id) DO UPDATE
          SET fedex_points = EXCLUDED.fedex_points, position_display = EXCLUDED.position_display, status = EXCLUDED.status
      `;
      scoreRows++;
    }
  }
  console.log(`golfer_tournament_scores: ${scoreRows} rows`);
  if (unpublished.length) console.warn(`WARNING: ${unpublished.length} (golfer,event) results unpublished by ESPN, skipped`);

  // ---- 4. Discrepancy report (entered vs fetched) ----
  const scores = (await sql`SELECT golfer_id, tournament_id, fedex_points, position_display, status FROM golfer_tournament_scores`) as ScoreRow[];
  const snapshots = (await sql`
    SELECT s.tournament_id, s.team_id, s.slot, s.golfer_id, g.name AS golfer_name
    FROM roster_snapshots s JOIN golfers g USING (golfer_id)
  `) as SnapshotRow[];
  const started = (await sql`
    SELECT tournament_id, team_id, slot, fedex_points AS entered_points FROM lineups
  `) as StartedRow[];
  const tournaments: TournamentRow[] = closed.map((t) => ({ tournament_id: t.tournament_id, name: t.name, deadline: t.deadline }));

  const discrepancies = computeDiscrepancies(snapshots, scores, started, teams, tournaments);
  console.log(`\n=== Entered-vs-fetched discrepancies: ${discrepancies.length} ===`);
  for (const d of discrepancies) {
    console.log(`${d.tournament_name} | ${d.team_name} slot ${d.slot} | ${d.golfer_name}: entered ${d.entered} vs fetched ${d.fetched} (Δ ${d.delta})`);
  }

  console.log('\nBackfill complete.');
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
```

- [ ] **Step 2: Run the backfill**

Run: `npx tsx scripts/backfill-roster-analytics.ts`
Expected: logs `roster_snapshots: ~1950 rows`, `golfer_tournament_scores: ~1500-2000 rows`, then the discrepancy list (possibly empty), then `Backfill complete.`
If `@/`-alias imports fail under tsx, re-run with: `npx tsx --tsconfig tsconfig.json scripts/backfill-roster-analytics.ts`.

- [ ] **Step 3: Sanity-check the data**

Run:
```bash
npx tsx -e "import('dotenv').then(d=>d.config({path:'.env.local'})).then(async()=>{const{neon}=await import('@neondatabase/serverless');const sql=neon(process.env.DATABASE_URL);console.log('snapshots',await sql\`SELECT count(*)::int n FROM roster_snapshots\`);console.log('scores',await sql\`SELECT count(*)::int n FROM golfer_tournament_scores\`)})"
```
Expected: snapshots `n` ≈ 1950 (closed_tournaments × 13 × 10), scores `n` in the low thousands, both > 0.

- [ ] **Step 4: Commit**

```bash
git add scripts/backfill-roster-analytics.ts
git commit -m "feat(analytics): one-time backfill for snapshots + golfer scores"
```

---

## Phase 5 — API

### Task 10: `/api/analytics/roster` bundled endpoint

**Files:**
- Create: `src/app/api/analytics/roster/route.ts`

- [ ] **Step 1: Write the route**

`src/app/api/analytics/roster/route.ts`:
```ts
import { NextResponse } from 'next/server';
import { unstable_noStore as noStore } from 'next/cache';
import { sql } from '@/lib/db';
import {
  computeRosterAnalytics,
  type ScoreRow,
  type SnapshotRow,
  type StartedRow,
  type TeamRow,
  type TournamentRow,
} from '@/lib/roster-analytics';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function GET() {
  noStore();
  try {
    const teams = (await sql`SELECT team_id, team_name FROM teams ORDER BY team_id`) as TeamRow[];

    const tournaments = (await sql`
      SELECT tournament_id, name, deadline FROM tournaments
      WHERE status = 'closed' ORDER BY deadline ASC
    `) as TournamentRow[];

    const snapshots = (await sql`
      SELECT s.tournament_id, s.team_id, s.slot, s.golfer_id, g.name AS golfer_name
      FROM roster_snapshots s JOIN golfers g USING (golfer_id)
    `) as SnapshotRow[];

    const scores = (await sql`
      SELECT golfer_id, tournament_id, fedex_points, position_display, status
      FROM golfer_tournament_scores
    `) as ScoreRow[];

    const started = (await sql`
      SELECT tournament_id, team_id, slot, fedex_points AS entered_points FROM lineups
    `) as StartedRow[];

    const result = computeRosterAnalytics({ snapshots, scores, started, teams, tournaments });
    return NextResponse.json(result);
  } catch (error) {
    console.error('Roster analytics error:', error);
    return NextResponse.json({ error: 'Server error' }, { status: 500 });
  }
}
```

- [ ] **Step 2: Smoke-test the endpoint**

Run (in one terminal): `npm run dev`
Then: `curl -s http://localhost:3000/api/analytics/roster | npx tsx -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);console.log('teamAnalytics',j.teamAnalytics?.length,'benchLeaders',j.benchLeadersByGolfer?.length,'blunders',j.blunders?.length,'discrepancies',j.discrepancies?.length)})"`
Expected: `teamAnalytics 13 benchLeaders <n> blunders <n> discrepancies <n>` with teamAnalytics = 13.

- [ ] **Step 3: Commit**

```bash
git add src/app/api/analytics/roster/route.ts
git commit -m "feat(api): bundled /api/analytics/roster endpoint"
```

---

## Phase 6 — Keep-in-sync

### Task 11: `recalculate-analytics` rebuild + hook into results flow

**Files:**
- Create: `src/lib/analytics-rebuild.ts` (shared rebuild used by route + future callers)
- Create: `src/app/api/admin/recalculate-analytics/route.ts`
- Modify: `src/app/api/admin/results/route.ts`

The rebuild logic mirrors the backfill's table-population steps but lives in `src/lib` so the server can call it. It is DB-bound (not a pure function), so it takes the `sql` client.

- [ ] **Step 1: Write the rebuild module**

`src/lib/analytics-rebuild.ts`:
```ts
import { reconstructRosters, type CurrentRosterRow, type WaiverRow, type TournamentDeadline } from './roster-reconstruction';
import { fetchAndCacheHistories, type CacheRowRecord } from './scoring/fetch-and-cache-histories';
import { findEventResult } from './scoring/find-event-result';
import { ESPNClient, type PlayerSeasonHistory } from './egolfapi';

type Sql = typeof import('./db').sql;

function deriveStatus(positionDisplay: string | null): 'played' | 'missed_cut' | 'withdrew' {
  const p = (positionDisplay || '').toUpperCase();
  if (p === 'MC') return 'missed_cut';
  if (p === 'WD' || p === 'DQ') return 'withdrew';
  return 'played';
}

/** Rebuild roster_snapshots + golfer_tournament_scores for all closed tournaments. Idempotent. */
export async function rebuildRosterAnalytics(sql: Sql): Promise<{ snapshots: number; scores: number }> {
  const closed = (await sql`
    SELECT tournament_id, name, deadline, espn_event_id, season
    FROM tournaments WHERE status = 'closed' ORDER BY deadline ASC
  `) as { tournament_id: string; deadline: string; espn_event_id: string; season: number }[];

  const current = (await sql`
    SELECT r.team_id, r.slot, g.name AS golfer_name FROM rosters r JOIN golfers g USING (golfer_id)
  `) as CurrentRosterRow[];
  const waivers = (await sql`SELECT team_id, slot, dropped_golfer, added_golfer, timestamp FROM waiver_log`) as WaiverRow[];
  const golferRows = (await sql`SELECT golfer_id, name, espn_id FROM golfers`) as
    { golfer_id: number; name: string; espn_id: string | null }[];
  const idByName = new Map(golferRows.map((g) => [g.name, g.golfer_id]));
  const espnByGolferId = new Map(golferRows.map((g) => [g.golfer_id, g.espn_id]));

  // snapshots
  const deadlines: TournamentDeadline[] = closed.map((t) => ({ tournament_id: t.tournament_id, deadline: t.deadline }));
  const snaps = reconstructRosters(current, waivers, deadlines)
    .map((r) => ({ ...r, golfer_id: idByName.get(r.golfer_name) }))
    .filter((r): r is typeof r & { golfer_id: number } => r.golfer_id !== undefined);
  await sql`TRUNCATE roster_snapshots`;
  for (const r of snaps) {
    await sql`INSERT INTO roster_snapshots (tournament_id, team_id, slot, golfer_id)
      VALUES (${r.tournament_id}, ${r.team_id}, ${r.slot}, ${r.golfer_id})
      ON CONFLICT (tournament_id, team_id, slot) DO UPDATE SET golfer_id = EXCLUDED.golfer_id`;
  }

  // scores
  const golferIds = Array.from(new Set(snaps.map((r) => r.golfer_id)));
  const espnIds = Array.from(new Set(golferIds.map((id) => espnByGolferId.get(id)).filter((x): x is string => !!x)));
  const season = closed[0]?.season ?? new Date().getUTCFullYear();

  const io = {
    async cacheRead(ids: string[], s: number): Promise<CacheRowRecord[]> {
      const rows = (await sql`SELECT espn_id, season, fetched_at, payload FROM player_history_cache
        WHERE espn_id = ANY(${ids}::text[]) AND season = ${s}`) as
        { espn_id: string; season: number; fetched_at: string; payload: PlayerSeasonHistory }[];
      return rows.map((r) => ({ espn_id: r.espn_id, season: r.season, fetched_at: new Date(r.fetched_at), payload: r.payload }));
    },
    async cacheUpsert(espnId: string, s: number, payload: PlayerSeasonHistory) {
      await sql`INSERT INTO player_history_cache (espn_id, season, payload, fetched_at)
        VALUES (${espnId}, ${s}, ${JSON.stringify(payload)}::jsonb, NOW())
        ON CONFLICT (espn_id, season) DO UPDATE SET payload = EXCLUDED.payload, fetched_at = NOW()`;
    },
  };

  const histories = await fetchAndCacheHistories(espnIds, season, io, new ESPNClient({ delayMs: 500 }));

  let scoreCount = 0;
  await sql`TRUNCATE golfer_tournament_scores`;
  for (const golferId of golferIds) {
    const espnId = espnByGolferId.get(golferId);
    if (!espnId) continue;
    const history = histories.get(espnId) ?? null;
    for (const t of closed) {
      const result = findEventResult(history, t.espn_event_id);
      if (!result || result.fedexPoints === null) continue;
      await sql`INSERT INTO golfer_tournament_scores (golfer_id, tournament_id, fedex_points, position_display, status)
        VALUES (${golferId}, ${t.tournament_id}, ${result.fedexPoints}, ${result.positionDisplay ?? null}, ${deriveStatus(result.positionDisplay)})
        ON CONFLICT (golfer_id, tournament_id) DO UPDATE
          SET fedex_points = EXCLUDED.fedex_points, position_display = EXCLUDED.position_display, status = EXCLUDED.status`;
      scoreCount++;
    }
  }

  return { snapshots: snaps.length, scores: scoreCount };
}
```

- [ ] **Step 2: Write the admin route**

`src/app/api/admin/recalculate-analytics/route.ts`:
```ts
import { NextResponse } from 'next/server';
import { sql } from '@/lib/db';
import { rebuildRosterAnalytics } from '@/lib/analytics-rebuild';

export const dynamic = 'force-dynamic';
export const maxDuration = 300; // ESPN fetch can take ~80s+

export async function POST() {
  try {
    const counts = await rebuildRosterAnalytics(sql);
    return NextResponse.json({ success: true, ...counts });
  } catch (error) {
    console.error('recalculate-analytics error:', error);
    return NextResponse.json({ error: 'Server error' }, { status: 500 });
  }
}
```

- [ ] **Step 3: Hook into the results flow (fire-and-forget after standings update)**

In `src/app/api/admin/results/route.ts`, add the import at the top (after the existing `sql` import):
```ts
import { rebuildRosterAnalytics } from '@/lib/analytics-rebuild';
```
Then, immediately before `return NextResponse.json({ success: true });` (currently line 79), add:
```ts
    // Refresh roster analytics so optimal/bench/discrepancy views reflect the new scores.
    // Best-effort: don't fail the results submission if the ESPN refresh hiccups.
    try {
      await rebuildRosterAnalytics(sql);
    } catch (e) {
      console.error('roster analytics rebuild after results failed (non-fatal):', e);
    }
```

- [ ] **Step 4: Verify the build compiles**

Run: `npm run build`
Expected: build succeeds with no TypeScript errors in the new/modified files.

- [ ] **Step 5: Commit**

```bash
git add src/lib/analytics-rebuild.ts src/app/api/admin/recalculate-analytics/route.ts src/app/api/admin/results/route.ts
git commit -m "feat(analytics): idempotent rebuild + recalc endpoint + results-flow hook"
```

---

## Phase 7 — UI

### Task 12: Team analytics table component (views #1, #2, #3)

**Files:**
- Create: `src/components/TeamAnalyticsTable.tsx`
- Test: `src/components/__tests__/TeamAnalyticsTable.test.tsx`

- [ ] **Step 1: Write the failing test**

`src/components/__tests__/TeamAnalyticsTable.test.tsx`:
```tsx
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import TeamAnalyticsTable from '../TeamAnalyticsTable';
import type { TeamAnalyticsRow } from '@/lib/roster-analytics';

const rows: TeamAnalyticsRow[] = [
  { team_id: 1, team_name: 'Alpha', actual_points: 100, optimal_points: 200, efficiency: 0.5, bench_points: 90, actual_rank: 2, optimal_rank: 1 },
  { team_id: 2, team_name: 'Beta', actual_points: 150, optimal_points: 160, efficiency: 0.9375, bench_points: 20, actual_rank: 1, optimal_rank: 2 },
];

describe('TeamAnalyticsTable', () => {
  it('renders a row per team with actual, optimal, efficiency %, and bench points', () => {
    render(<TeamAnalyticsTable rows={rows} />);
    expect(screen.getByText('Alpha')).toBeInTheDocument();
    expect(screen.getByText('Beta')).toBeInTheDocument();
    expect(screen.getByText('50%')).toBeInTheDocument();   // Alpha efficiency
    expect(screen.getByText('94%')).toBeInTheDocument();    // Beta efficiency rounded
    expect(screen.getByText('90')).toBeInTheDocument();     // Alpha bench points
  });

  it('renders the empty state when no rows', () => {
    render(<TeamAnalyticsTable rows={[]} />);
    expect(screen.getByText(/No analytics yet/i)).toBeInTheDocument();
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx jest src/components/__tests__/TeamAnalyticsTable.test.tsx -v`
Expected: FAIL — cannot find module `../TeamAnalyticsTable`.

- [ ] **Step 3: Implement**

`src/components/TeamAnalyticsTable.tsx`:
```tsx
'use client';

import Link from 'next/link';
import type { TeamAnalyticsRow } from '@/lib/roster-analytics';

interface Props {
  rows: TeamAnalyticsRow[];
}

export default function TeamAnalyticsTable({ rows }: Props) {
  if (rows.length === 0) {
    return <p className="text-charcoal-light italic text-center py-8">No analytics yet — available after the first tournament closes.</p>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="standings-table w-full">
        <thead>
          <tr>
            <th className="w-12 text-left">#</th>
            <th className="text-left">Team</th>
            <th className="text-right">Actual</th>
            <th className="text-right">Optimal</th>
            <th className="text-right">Efficiency</th>
            <th className="text-right">Bench Pts</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.team_id}>
              <td className="font-semibold text-charcoal-light">{r.optimal_rank}</td>
              <td>
                <Link href={`/team/${r.team_id}`} className="font-medium hover:text-masters-green transition-colors">
                  {r.team_name}
                </Link>
              </td>
              <td className="text-right tabular-nums">{r.actual_points.toLocaleString()}</td>
              <td className="text-right tabular-nums">{r.optimal_points.toLocaleString()}</td>
              <td className="text-right tabular-nums">{Math.round(r.efficiency * 100)}%</td>
              <td className="text-right tabular-nums">{r.bench_points.toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx jest src/components/__tests__/TeamAnalyticsTable.test.tsx -v`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add src/components/TeamAnalyticsTable.tsx src/components/__tests__/TeamAnalyticsTable.test.tsx
git commit -m "feat(analytics): team analytics table (optimal, efficiency, bench)"
```

---

### Task 13: Bench-golfer + blunders + discrepancy table components

**Files:**
- Create: `src/components/BenchGolfersTable.tsx`
- Create: `src/components/BlundersTable.tsx`
- Create: `src/components/DiscrepancyTable.tsx`
- Test: `src/components/__tests__/AnalyticsTables.test.tsx`

- [ ] **Step 1: Write the failing test**

`src/components/__tests__/AnalyticsTables.test.tsx`:
```tsx
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import BenchGolfersTable from '../BenchGolfersTable';
import BlundersTable from '../BlundersTable';
import DiscrepancyTable from '../DiscrepancyTable';
import type { BenchGolferRow, BlunderRow, DiscrepancyRow } from '@/lib/roster-analytics';

describe('BenchGolfersTable', () => {
  it('lists golfers with their total bench points', () => {
    const rows: BenchGolferRow[] = [{ golfer_id: 1, golfer_name: 'Bench Hero', total_points: 320, appearances: 4 }];
    render(<BenchGolfersTable rows={rows} />);
    expect(screen.getByText('Bench Hero')).toBeInTheDocument();
    expect(screen.getByText('320')).toBeInTheDocument();
  });
});

describe('BlundersTable', () => {
  it('shows the started and benched golfer with the swing', () => {
    const rows: BlunderRow[] = [{
      tournament_name: 'Masters', team_name: 'Alpha',
      started_golfer: 'Dud', started_points: 5, benched_golfer: 'Star', benched_points: 90, swing: 85,
    }];
    render(<BlundersTable rows={rows} />);
    expect(screen.getByText('Dud')).toBeInTheDocument();
    expect(screen.getByText('Star')).toBeInTheDocument();
    expect(screen.getByText('85')).toBeInTheDocument();
  });
});

describe('DiscrepancyTable', () => {
  it('shows a count badge and the rows when discrepancies exist', () => {
    const rows: DiscrepancyRow[] = [{
      tournament_name: 'Masters', team_name: 'Alpha', slot: 3, golfer_name: 'Spaun',
      entered: 200, fetched: 267, delta: 67,
    }];
    render(<DiscrepancyTable rows={rows} />);
    expect(screen.getByText(/1 discrepancy/i)).toBeInTheDocument();
    expect(screen.getByText('Spaun')).toBeInTheDocument();
  });

  it('shows an all-clear message when there are none', () => {
    render(<DiscrepancyTable rows={[]} />);
    expect(screen.getByText(/no discrepancies/i)).toBeInTheDocument();
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx jest src/components/__tests__/AnalyticsTables.test.tsx -v`
Expected: FAIL — cannot find the three modules.

- [ ] **Step 3: Implement the three components**

`src/components/BenchGolfersTable.tsx`:
```tsx
'use client';

import type { BenchGolferRow } from '@/lib/roster-analytics';

export default function BenchGolfersTable({ rows }: { rows: BenchGolferRow[] }) {
  if (rows.length === 0) {
    return <p className="text-charcoal-light italic text-center py-8">No bench data yet.</p>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="standings-table w-full">
        <thead>
          <tr>
            <th className="w-12 text-left">#</th>
            <th className="text-left">Golfer</th>
            <th className="hidden sm:table-cell text-right w-24">Benched</th>
            <th className="text-right">Bench Pts</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r.golfer_id} className={i === 0 ? 'rank-1' : i === 1 ? 'rank-2' : i === 2 ? 'rank-3' : ''}>
              <td className="font-semibold text-charcoal-light">{i + 1}</td>
              <td className="font-medium">{r.golfer_name}</td>
              <td className="hidden sm:table-cell text-right tabular-nums">{r.appearances}</td>
              <td className="text-right tabular-nums">{r.total_points.toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
```

`src/components/BlundersTable.tsx`:
```tsx
'use client';

import type { BlunderRow } from '@/lib/roster-analytics';

export default function BlundersTable({ rows }: { rows: BlunderRow[] }) {
  if (rows.length === 0) {
    return <p className="text-charcoal-light italic text-center py-8">No blunders found — every team started its best available golfers.</p>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="standings-table w-full">
        <thead>
          <tr>
            <th className="text-left">Tournament</th>
            <th className="text-left">Team</th>
            <th className="text-left">Started</th>
            <th className="text-left">Should&apos;ve Started</th>
            <th className="text-right">Swing</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={`${r.tournament_name}-${r.team_name}-${i}`}>
              <td>{r.tournament_name}</td>
              <td className="font-medium">{r.team_name}</td>
              <td className="text-charcoal-light">{r.started_golfer} <span className="tabular-nums">({r.started_points})</span></td>
              <td>{r.benched_golfer} <span className="tabular-nums">({r.benched_points})</span></td>
              <td className="text-right font-semibold tabular-nums text-masters-green">{r.swing.toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
```

`src/components/DiscrepancyTable.tsx`:
```tsx
'use client';

import type { DiscrepancyRow } from '@/lib/roster-analytics';

export default function DiscrepancyTable({ rows }: { rows: DiscrepancyRow[] }) {
  if (rows.length === 0) {
    return (
      <p className="text-charcoal-light italic text-center py-8">
        No discrepancies — every entered score matches ESPN.
      </p>
    );
  }
  return (
    <div>
      <div className="mb-4 inline-flex items-center gap-2 rounded-full bg-red-100 text-red-800 px-3 py-1 text-sm font-semibold">
        <span className="inline-block w-2 h-2 rounded-full bg-red-600" />
        {rows.length} {rows.length === 1 ? 'discrepancy' : 'discrepancies'} found
      </div>
      <div className="overflow-x-auto">
        <table className="standings-table w-full">
          <thead>
            <tr>
              <th className="text-left">Tournament</th>
              <th className="text-left">Team</th>
              <th className="text-left">Golfer</th>
              <th className="text-right">Entered</th>
              <th className="text-right">ESPN</th>
              <th className="text-right">Δ</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={`${r.tournament_name}-${r.team_name}-${r.slot}-${i}`}>
                <td>{r.tournament_name}</td>
                <td className="font-medium">{r.team_name}</td>
                <td>{r.golfer_name}</td>
                <td className="text-right tabular-nums">{r.entered.toLocaleString()}</td>
                <td className="text-right tabular-nums">{r.fetched.toLocaleString()}</td>
                <td className={`text-right font-semibold tabular-nums ${r.delta < 0 ? 'text-red-600' : 'text-masters-green'}`}>
                  {r.delta > 0 ? '+' : ''}{r.delta.toLocaleString()}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx jest src/components/__tests__/AnalyticsTables.test.tsx -v`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/components/BenchGolfersTable.tsx src/components/BlundersTable.tsx src/components/DiscrepancyTable.tsx src/components/__tests__/AnalyticsTables.test.tsx
git commit -m "feat(analytics): bench-golfer, blunders, and discrepancy tables"
```

---

### Task 14: Bench performances detail table (view #5)

**Files:**
- Create: `src/components/BenchPerformancesTable.tsx`
- Test: `src/components/__tests__/BenchPerformancesTable.test.tsx`

- [ ] **Step 1: Write the failing test**

`src/components/__tests__/BenchPerformancesTable.test.tsx`:
```tsx
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import BenchPerformancesTable from '../BenchPerformancesTable';
import type { BenchPerfRow } from '@/lib/roster-analytics';

describe('BenchPerformancesTable', () => {
  it('renders golfer, team, tournament, and points per row', () => {
    const rows: BenchPerfRow[] = [
      { golfer_name: 'Star', team_name: 'Alpha', tournament_name: 'Masters', points: 120 },
    ];
    render(<BenchPerformancesTable rows={rows} />);
    expect(screen.getByText('Star')).toBeInTheDocument();
    expect(screen.getByText('Alpha')).toBeInTheDocument();
    expect(screen.getByText('Masters')).toBeInTheDocument();
    expect(screen.getByText('120')).toBeInTheDocument();
  });

  it('renders an empty state with no rows', () => {
    render(<BenchPerformancesTable rows={[]} />);
    expect(screen.getByText(/no benched scoring/i)).toBeInTheDocument();
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx jest src/components/__tests__/BenchPerformancesTable.test.tsx -v`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

`src/components/BenchPerformancesTable.tsx`:
```tsx
'use client';

import type { BenchPerfRow } from '@/lib/roster-analytics';

export default function BenchPerformancesTable({ rows }: { rows: BenchPerfRow[] }) {
  if (rows.length === 0) {
    return <p className="text-charcoal-light italic text-center py-8">No benched scoring performances yet.</p>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="standings-table w-full">
        <thead>
          <tr>
            <th className="text-left">Golfer</th>
            <th className="text-left">Team</th>
            <th className="text-left">Tournament</th>
            <th className="text-right">Points</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={`${r.golfer_name}-${r.tournament_name}-${i}`}>
              <td className="font-medium">{r.golfer_name}</td>
              <td>{r.team_name}</td>
              <td>{r.tournament_name}</td>
              <td className="text-right tabular-nums">{r.points.toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx jest src/components/__tests__/BenchPerformancesTable.test.tsx -v`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add src/components/BenchPerformancesTable.tsx src/components/__tests__/BenchPerformancesTable.test.tsx
git commit -m "feat(analytics): benched performances detail table"
```

---

### Task 15: Wire the sections into the analytics page

**Files:**
- Create: `src/components/RosterAnalyticsSections.tsx` (client component: fetches the bundled route, renders the 6 tables)
- Modify: `src/app/analytics/page.tsx`

- [ ] **Step 1: Write the client section wrapper**

`src/components/RosterAnalyticsSections.tsx`:
```tsx
'use client';

import { useEffect, useState } from 'react';
import type { RosterAnalytics } from '@/lib/roster-analytics';
import TeamAnalyticsTable from './TeamAnalyticsTable';
import BenchGolfersTable from './BenchGolfersTable';
import BenchPerformancesTable from './BenchPerformancesTable';
import BlundersTable from './BlundersTable';
import DiscrepancyTable from './DiscrepancyTable';

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="card mb-8">
      <h2 className="font-display text-xl font-bold text-charcoal mb-6">{title}</h2>
      {children}
    </div>
  );
}

export default function RosterAnalyticsSections() {
  const [data, setData] = useState<RosterAnalytics | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    fetch('/api/analytics/roster')
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then(setData)
      .catch(() => setError(true));
  }, []);

  if (error) return <p className="text-charcoal-light italic text-center py-8">Could not load roster analytics.</p>;
  if (!data) return <p className="text-charcoal-light italic text-center py-8">Loading roster analytics…</p>;

  return (
    <>
      <Card title="Team Management — Actual vs Optimal">
        <TeamAnalyticsTable rows={data.teamAnalytics} />
      </Card>
      <Card title="Most Points Left on the Bench (by Golfer)">
        <BenchGolfersTable rows={data.benchLeadersByGolfer} />
      </Card>
      <Card title="Benched Scoring Performances">
        <BenchPerformancesTable rows={data.benchPerformances} />
      </Card>
      <Card title="Biggest Lineup Blunders">
        <BlundersTable rows={data.blunders} />
      </Card>
      <Card title="Score Audit — Entered vs ESPN">
        <DiscrepancyTable rows={data.discrepancies} />
      </Card>
    </>
  );
}
```

- [ ] **Step 2: Add the wrapper to the analytics page**

In `src/app/analytics/page.tsx`, add the import alongside the existing component imports:
```tsx
import RosterAnalyticsSections from '@/components/RosterAnalyticsSections';
```
Then render `<RosterAnalyticsSections />` after the existing "Top 20 Slots" card (place it as the last child of the page's main content container, before the closing wrapper element).

- [ ] **Step 3: Verify the build + full test suite**

Run: `npm run build && npx jest -v`
Expected: build succeeds; all analytics tests pass. (Pre-existing unrelated failure in `lineup-validator.test.ts` may remain — see Final Verification.)

- [ ] **Step 4: Visually confirm in the browser**

Run: `npm run dev`, open `http://localhost:3000/analytics`.
Expected: the five new cards render with populated tables; the Score Audit card shows either the all-clear message or a red discrepancy badge.

- [ ] **Step 5: Commit**

```bash
git add src/components/RosterAnalyticsSections.tsx src/app/analytics/page.tsx
git commit -m "feat(analytics): wire roster analytics sections into /analytics page"
```

---

### Task 16 (optional): Optimal-vs-actual overlay on StandingsGraph

This task realizes the spec's "reuse StandingsGraph to overlay an optimal cumulative line." It is isolated and can be skipped without affecting the other views (the Team Analytics table already shows actual vs optimal numerically).

**Files:**
- Modify: `src/components/StandingsGraph.tsx`
- Modify: `src/app/api/analytics/roster/route.ts` (add per-tournament cumulative optimal/actual series)
- Modify: `src/lib/roster-analytics.ts` (expose per-tournament cumulative series)

- [ ] **Step 1:** Add a `cumulativeOptimal`/`cumulativeActual` series per team to the analytics result (derive from `OptimalTeam.weeks` and a parallel actual-by-week computation), tested in `roster-analytics.test.ts` with a two-tournament fixture asserting monotonic non-decreasing arrays of length = tournaments.
- [ ] **Step 2:** Add an optional `optimalSeries` prop to `StandingsGraph` that renders a second dashed `Line` per team; default undefined preserves current behavior. Test that passing it renders the extra lines.
- [ ] **Step 3:** Render the graph in a new card at the top of `RosterAnalyticsSections`.
- [ ] **Step 4:** `npm run build && npx jest -v`.
- [ ] **Step 5:** Commit `feat(analytics): optimal-vs-actual cumulative overlay`.

---

## Final Verification

- [ ] Run the full suite: `npx jest -v`. Confirm all new tests pass. The only acceptable failure is the pre-existing `src/lib/__tests__/lineup-validator.test.ts:52` case (unrelated to this work; present on `main`).
- [ ] Run `npm run build` and confirm a clean production build.
- [ ] Confirm `/analytics` renders all sections against real backfilled data.
- [ ] Confirm the discrepancy report from Task 9's backfill matches what the Score Audit card shows.

---

## Self-Review Notes (coverage map)

- Spec view #1 (points left on table) → `bench_points` column in Task 12.
- Spec view #2 (optimal standings) → `optimal_points`/`optimal_rank` in Tasks 4, 8, 12; chart overlay in Task 16.
- Spec view #3 (most points when not started) → Tasks 6, 13 (`BenchGolfersTable`).
- Spec view #4 (benched performances detail) → Tasks 6, 14 (`BenchPerformancesTable`).
- Spec view #6 (manager efficiency) → `efficiency` column in Tasks 8, 12.
- Spec view #7 (biggest blunders) → Tasks 7, 13 (`BlundersTable`).
- Spec discrepancy audit → Tasks 7, 13 (`DiscrepancyTable`) + Task 9 console report.
- Spec data layer → Tasks 1, 2 (tables), 3 (rewind), 9 (backfill), 11 (sync).
- Spec API → Task 10.

> Note: spec numbered the views 1–7 with "manager efficiency" as #6 and "blunders" as #7 in one place and the reverse in the presentation section; this plan implements all seven regardless of numbering. No view is dropped.
