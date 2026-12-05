-- Team stat tracker: record stats from game video after the game (5 Dec 2026).
-- Run once: npx wrangler d1 execute hoops-portal --remote --file=migrate-2026-12-05-tracker-video.sql
-- match_id   BasketballConnect match id (live games started from the Coach button get it too)
-- mode       'live' (tapped at the game) or 'video' (recorded afterwards)
-- score_us / score_them  the final score from BasketballConnect, for video games
ALTER TABLE tracker_games ADD COLUMN match_id INTEGER;
ALTER TABLE tracker_games ADD COLUMN mode TEXT NOT NULL DEFAULT 'live';
ALTER TABLE tracker_games ADD COLUMN score_us INTEGER;
ALTER TABLE tracker_games ADD COLUMN score_them INTEGER;
CREATE INDEX IF NOT EXISTS tracker_games_match ON tracker_games (club, team, match_id);
