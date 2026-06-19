import {
  computeOptimal,
  computeActual,
  computeBench,
  computeBlunders,
  computeDiscrepancies,
  computeRosterAnalytics,
  type ScoreRow,
  type SnapshotRow,
  type StartedRow,
  type TournamentRow,
  type TeamRow,
} from '@/lib/roster-analytics';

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

// ---------------- Task 4: computeOptimal ----------------
describe('computeOptimal', () => {
  it('picks the 4 highest-scoring slots each week', () => {
    const snapshots = snaps(1, [1, 2, 3, 4, 5], ['T1']);
    const scores: ScoreRow[] = [1, 2, 3, 4, 5].map((s) => ({
      golfer_id: 100 + s, tournament_id: 'T1', fedex_points: s * 10, position_display: null, status: 'played',
    }));
    const out = computeOptimal(snapshots, scores, tournaments.slice(0, 1), 8, 4);
    const team = out.find((o) => o.team_id === 1)!;
    expect(team.optimal_total).toBe(140); // 50+40+30+20
    expect(team.weeks[0].slots.sort((a, b) => a - b)).toEqual([2, 3, 4, 5]);
  });

  it('respects the per-slot use cap across the season', () => {
    const tIds = ['T1', 'T2', 'T3'];
    const snapshots = snaps(1, [1, 2], tIds);
    const scores: ScoreRow[] = [];
    for (const t of tIds) {
      scores.push({ golfer_id: 101, tournament_id: t, fedex_points: 100, position_display: null, status: 'played' });
      scores.push({ golfer_id: 102, tournament_id: t, fedex_points: 10, position_display: null, status: 'played' });
    }
    const out = computeOptimal(snapshots, scores, tournaments, 2, 1);
    const team = out.find((o) => o.team_id === 1)!;
    expect(team.optimal_total).toBe(210);
    expect(team.weeks.map((w) => w.slots[0])).toEqual([1, 1, 2]);
  });

  it('treats a golfer with no score row as 0 points', () => {
    const snapshots = snaps(1, [1, 2], ['T1']);
    const scores: ScoreRow[] = [
      { golfer_id: 101, tournament_id: 'T1', fedex_points: 30, position_display: null, status: 'played' },
    ];
    const out = computeOptimal(snapshots, scores, tournaments.slice(0, 1), 8, 4);
    expect(out[0].optimal_total).toBe(30);
  });
});

// ---------------- Task 5: computeActual ----------------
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
    const started: StartedRow[] = [
      { tournament_id: 'T1', team_id: 1, slot: 1, entered_points: 999 },
      { tournament_id: 'T1', team_id: 1, slot: 2, entered_points: null },
    ];
    const out = computeActual(snapshots, scores, started);
    expect(out.get(1)).toBe(70);
  });
});

// ---------------- Task 6: computeBench ----------------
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
    expect(perTeam.get(1)).toBe(75);
  });

  it('aggregates bench points per golfer (#4)', () => {
    const { perGolfer } = computeBench(snapshots, scores, started, teams, tournaments2);
    expect(perGolfer).toContainEqual({ golfer_id: 102, golfer_name: 'Bench Hi', total_points: 75, appearances: 1 });
    expect(perGolfer.find((g) => g.golfer_id === 103)?.total_points).toBe(0);
  });

  it('lists individual benched performances with points > 0 (#5)', () => {
    const { details } = computeBench(snapshots, scores, started, teams, tournaments2);
    expect(details).toEqual([
      { golfer_name: 'Bench Hi', team_name: 'Alpha', tournament_name: 'One', points: 75 },
    ]);
  });
});

// ---------------- Task 7: computeBlunders + computeDiscrepancies ----------------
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
      { tournament_id: 'T1', team_id: 1, slot: 1, entered_points: 200 },
      { tournament_id: 'T1', team_id: 1, slot: 2, entered_points: 30 },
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

// ---------------- Task 8: computeRosterAnalytics ----------------
describe('computeRosterAnalytics', () => {
  it('assembles all view payloads with team leaderboard + ranks', () => {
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
    const started: StartedRow[] = [
      { tournament_id: 'T1', team_id: 1, slot: 1, entered_points: 10 },
      { tournament_id: 'T1', team_id: 2, slot: 1, entered_points: 50 },
    ];

    const result = computeRosterAnalytics({ snapshots, scores, started, teams, tournaments: tournaments2 });

    const alpha = result.teamAnalytics.find((t) => t.team_id === 1)!;
    expect(alpha.actual_points).toBe(10);
    expect(alpha.optimal_points).toBe(100);
    expect(alpha.bench_points).toBe(90);
    expect(alpha.efficiency).toBeCloseTo(0.1, 5);

    const beta = result.teamAnalytics.find((t) => t.team_id === 2)!;
    expect(beta.actual_rank).toBe(1);
    expect(alpha.optimal_rank).toBe(1);

    expect(result.benchLeadersByGolfer[0].golfer_name).toBe('A2');
    expect(result.benchPerformances[0]).toMatchObject({ golfer_name: 'A2', points: 90 });
    expect(result.blunders[0]).toMatchObject({ started_golfer: 'A1', benched_golfer: 'A2', swing: 80 });
    expect(result.discrepancies).toEqual([]);
  });
});
