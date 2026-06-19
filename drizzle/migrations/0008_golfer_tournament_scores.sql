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
