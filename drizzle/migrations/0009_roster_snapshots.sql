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
