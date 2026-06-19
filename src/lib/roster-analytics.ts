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

// Index snapshots by `${tournament}:${team}:${slot}` -> row
function snapshotSlotIndex(snapshots: SnapshotRow[]): Map<string, SnapshotRow> {
  const m = new Map<string, SnapshotRow>();
  for (const s of snapshots) m.set(`${s.tournament_id}:${s.team_id}:${s.slot}`, s);
  return m;
}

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
    const uses = new Map<number, number>();
    const weeks: WeekPick[] = [];
    let total = 0;

    for (const t of orderedTournaments) {
      const slotsThisWeek = byTeamTournament.get(`${teamId}:${t.tournament_id}`) ?? [];
      const candidates = slotsThisWeek
        .filter((s) => (uses.get(s.slot) ?? 0) < cap)
        .map((s) => ({ slot: s.slot, points: pointsFor(scoreMap, s.golfer_id, t.tournament_id) }))
        .sort((a, b) => (b.points - a.points) || (a.slot - b.slot));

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

// ---- actual points (fetched basis) ----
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
    if (!snap) continue;
    const pts = pointsFor(scoreMap, snap.golfer_id, row.tournament_id);
    totals.set(row.team_id, (totals.get(row.team_id) ?? 0) + pts);
  }
  return totals;
}

// ---- bench points (views #3, #4, #5) ----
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
    if (wasStarted) continue;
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

// ---- biggest blunders (view #6) ----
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

// ---- entered-vs-fetched discrepancies (view #7) ----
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

// ---- aggregator (views #1, #2, #3 leaderboard + the rest) ----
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
