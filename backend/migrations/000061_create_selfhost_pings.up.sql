-- Opt-in, anonymous self-host telemetry (TELEMETRY=true). Two halves of one
-- feature, because every instance runs the same migrations:
--
-- telemetry_instance is the SENDER side: one row holding the random id this
-- server reports under. Created on the first ping, so it stays empty on a
-- server that never opted in.
CREATE TABLE telemetry_instance (
    singleton   BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    instance_id TEXT NOT NULL
);

-- selfhost_pings is the RECEIVER side, only ever written on Chara Cloud. One
-- row per server, not per ping. No IP address or URL is stored here.
CREATE TABLE selfhost_pings (
    instance_id   TEXT PRIMARY KEY,
    version       TEXT NOT NULL,
    users         TEXT NOT NULL, -- a range such as "2-5", never an exact count
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
