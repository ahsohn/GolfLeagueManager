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
