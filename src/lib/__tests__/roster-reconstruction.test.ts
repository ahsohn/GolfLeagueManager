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
