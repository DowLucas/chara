-- Opt-in self-host telemetry. See internal/telemetry.

-- name: EnsureTelemetryInstanceID :one
-- Stores the candidate id on first use and returns whichever id is stored.
INSERT INTO telemetry_instance (instance_id)
VALUES ($1)
ON CONFLICT (singleton) DO UPDATE SET instance_id = telemetry_instance.instance_id
RETURNING instance_id;

-- name: CountUsersForTelemetry :one
SELECT COUNT(*) FROM users WHERE deleted_at IS NULL;

-- name: UpsertSelfhostPing :exec
INSERT INTO selfhost_pings (instance_id, version, users)
VALUES ($1, $2, $3)
ON CONFLICT (instance_id) DO UPDATE
SET version = EXCLUDED.version, users = EXCLUDED.users, last_seen_at = NOW();
