-- name: CreateGroupMember :one
INSERT INTO group_members (id, group_id, user_id, name, role, is_ghost)
VALUES ($1, $2, $3, $4, $5, $6)
RETURNING *;

-- name: GetGroupMember :one
-- Active members only — validators use this to reject removed members as
-- payers, split participants, or settlement parties. Use
-- GetGroupMemberIncludingRemoved to resolve historical references.
SELECT * FROM group_members WHERE id = $1 AND removed_at IS NULL;

-- name: GetGroupMemberIncludingRemoved :one
-- Historical lookup: resolves soft-deleted members too, e.g. the counterparty
-- of an existing settlement who has since left the group.
SELECT * FROM group_members WHERE id = $1;

-- name: GetGroupMemberByUserAndGroup :one
-- Active membership only — a removed member is no longer "in" the group, so
-- access checks (requireMember) and re-join must treat them as absent.
SELECT * FROM group_members
WHERE group_id = $1 AND user_id = $2 AND removed_at IS NULL;

-- name: ListGroupMembers :many
SELECT * FROM group_members
WHERE group_id = $1 AND removed_at IS NULL
ORDER BY joined_at ASC;

-- name: ListGroupMembersWithUser :many
-- Members joined against users so handlers can surface user-level fields
-- (phone for Swish deep-links, locale, etc.) without a second round-trip.
-- LEFT JOIN because ghost members have NULL user_id.
SELECT gm.*, u.phone AS user_phone
FROM group_members gm
LEFT JOIN users u ON u.id = gm.user_id
WHERE gm.group_id = $1 AND gm.removed_at IS NULL
ORDER BY gm.joined_at ASC;

-- name: UpdateGroupMemberName :one
UPDATE group_members SET name = $2 WHERE id = $1 RETURNING *;

-- name: UpdateGroupMemberNamesByUserID :exec
UPDATE group_members SET name = $2 WHERE user_id = $1;

-- name: DeleteGroupMember :exec
-- Soft delete: the row is preserved so historical expenses/settlements that
-- reference this member id still resolve (name, attribution). Active-roster
-- reads filter on removed_at IS NULL.
UPDATE group_members SET removed_at = NOW() WHERE id = $1;

-- name: ListClaimablePlaceholders :many
-- Members added by name that nobody has claimed yet, offered to people joining
-- by invite link. is_ghost alone is not enough: deleting an account also
-- ghosts its rows, keeping their role and name. Those are filtered out by role
-- (a deleted owner) and by the member_joined event a real member always has.
-- Keep the conditions in step with ClaimGhostMember.
SELECT gm.id, gm.name FROM group_members gm
WHERE gm.group_id = $1
  AND gm.is_ghost
  AND gm.role = 'member'
  AND gm.removed_at IS NULL
  AND NOT EXISTS (
      SELECT 1 FROM activity a
      WHERE a.group_id = gm.group_id
        AND a.event_type = 'member_joined'
        AND a.entity_id = gm.id
  )
ORDER BY gm.joined_at ASC;

-- name: ClaimGhostMember :one
-- Turns a placeholder into the joining user, keeping the row (and so every
-- expense, split and settlement that points at it). No row means it is not
-- claimable, or someone else got there first.
UPDATE group_members gm
SET user_id   = sqlc.arg(user_id),
    name      = COALESCE(NULLIF(sqlc.arg(name)::text, ''), gm.name),
    is_ghost  = FALSE,
    joined_at = NOW()
WHERE gm.id = sqlc.arg(id)
  AND gm.group_id = sqlc.arg(group_id)
  AND gm.is_ghost
  AND gm.role = 'member'
  AND gm.removed_at IS NULL
  AND NOT EXISTS (
      SELECT 1 FROM activity a
      WHERE a.group_id = gm.group_id
        AND a.event_type = 'member_joined'
        AND a.entity_id = gm.id
  )
RETURNING gm.*;
