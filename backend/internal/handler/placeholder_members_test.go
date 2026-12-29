//go:build integration

package handler_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/DowLucas/chara/testutil"
)

// addPlaceholder creates a by-name member through the API and returns its id.
func addPlaceholder(t *testing.T, env *testutil.Env, groupID, name, token string) string {
	t.Helper()
	rr := env.Do(t, env.AuthRequest(t, "POST", "/api/groups/"+groupID+"/members",
		fmt.Sprintf(`{"name":%q}`, name), token))
	require.Equal(t, http.StatusCreated, rr.Code, rr.Body.String())
	var m struct {
		ID      string  `json:"id"`
		UserID  *string `json:"user_id"`
		IsGhost bool    `json:"is_ghost"`
	}
	require.NoError(t, json.NewDecoder(rr.Body).Decode(&m))
	assert.True(t, m.IsGhost)
	assert.Nil(t, m.UserID)
	return m.ID
}

func previewPlaceholders(t *testing.T, env *testutil.Env, inviteToken string) []string {
	t.Helper()
	rr := env.Do(t, env.AuthRequest(t, "GET", "/api/invites/"+inviteToken+"/preview", "", ""))
	require.Equal(t, http.StatusOK, rr.Code)
	var body struct {
		Placeholders []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"placeholders"`
	}
	require.NoError(t, json.NewDecoder(rr.Body).Decode(&body))
	ids := make([]string, len(body.Placeholders))
	for i, p := range body.Placeholders {
		ids[i] = p.ID
	}
	return ids
}

// The point of the feature: the joiner takes over the placeholder's row, so
// what was logged against the name becomes theirs, and nobody shows up twice.
func TestPlaceholder_ClaimOnJoin_KeepsBalance(t *testing.T) {
	env := setupEnv(t)
	alice := testutil.CreateUser(t, env.Pool, "alice@example.com", "Alice")
	bob := testutil.CreateUser(t, env.Pool, "bob@example.com", "Bob Berg")
	carl := testutil.CreateUser(t, env.Pool, "carl@example.com", "Carl")
	group, owner := testutil.CreateGroup(t, env.Pool, "Trip", "SEK", alice.ID, "Alice")
	aliceToken := env.MintToken(t, alice.ID, alice.Email)
	bobToken := env.MintToken(t, bob.ID, bob.Email)

	bobSpot := addPlaceholder(t, env, group.ID, " Bob ", aliceToken)
	testutil.CreateExpense(t, env.Pool, group.ID, "Dinner", 20000, "SEK", owner.ID, alice.ID,
		[]string{owner.ID, bobSpot})
	assert.Equal(t, []string{bobSpot}, previewPlaceholders(t, env, group.InviteToken))

	joinPath := "/api/groups/join/" + group.InviteToken
	claim := fmt.Sprintf(`{"member_id":%q}`, bobSpot)
	rr := env.Do(t, env.AuthRequest(t, "POST", joinPath, claim, bobToken))
	require.Equal(t, http.StatusOK, rr.Code, rr.Body.String())

	members, err := env.Queries.ListGroupMembers(context.Background(), group.ID)
	require.NoError(t, err)
	require.Len(t, members, 2, "claiming must not add a second row")
	claimed, err := env.Queries.GetGroupMember(context.Background(), bobSpot)
	require.NoError(t, err)
	assert.Equal(t, bob.ID, claimed.UserID.String)
	assert.Equal(t, "Bob Berg", claimed.Name)
	assert.False(t, claimed.IsGhost)

	rr = env.Do(t, env.AuthRequest(t, "GET", "/api/me/balances", "", bobToken))
	require.Equal(t, http.StatusOK, rr.Code)
	assert.Contains(t, rr.Body.String(), "-100.00")

	// Taken: gone from the preview, and a second claim is 410 rather than the
	// 409 the app reads as "already a member". Nothing is created on failure.
	assert.Empty(t, previewPlaceholders(t, env, group.InviteToken))
	rr = env.Do(t, env.AuthRequest(t, "POST", joinPath, claim, env.MintToken(t, carl.ID, carl.Email)))
	assert.Equal(t, http.StatusGone, rr.Code)
	members, err = env.Queries.ListGroupMembers(context.Background(), group.ID)
	require.NoError(t, err)
	assert.Len(t, members, 2)
}

// Account deletion also produces is_ghost rows, keeping their old role.
// Claiming one would hand over a departed person's history, or the group.
func TestPlaceholder_ClaimRejectsRowsThatWereNeverPlaceholders(t *testing.T) {
	env := setupEnv(t)
	ctx := context.Background()
	alice := testutil.CreateUser(t, env.Pool, "alice@example.com", "Alice")
	bob := testutil.CreateUser(t, env.Pool, "bob@example.com", "Bob")
	eve := testutil.CreateUser(t, env.Pool, "eve@example.com", "Eve")
	group, ownerRow := testutil.CreateGroup(t, env.Pool, "Trip", "SEK", alice.ID, "Alice")
	other, _ := testutil.CreateGroup(t, env.Pool, "Other", "SEK", eve.ID, "Eve")
	eveToken := env.MintToken(t, eve.ID, eve.Email)
	foreign := addPlaceholder(t, env, other.ID, "Zed", eveToken)

	rr := env.Do(t, env.AuthRequest(t, "POST", "/api/groups/join/"+group.InviteToken, "",
		env.MintToken(t, bob.ID, bob.Email)))
	require.Equal(t, http.StatusOK, rr.Code)
	var bobRow string
	require.NoError(t, env.Pool.QueryRow(ctx,
		`SELECT id FROM group_members WHERE group_id = $1 AND user_id = $2`, group.ID, bob.ID).Scan(&bobRow))

	for _, u := range []struct{ id, email string }{{alice.ID, alice.Email}, {bob.ID, bob.Email}} {
		rr := env.Do(t, env.AuthRequest(t, "DELETE", "/api/me", "", env.MintToken(t, u.id, u.email)))
		require.Equal(t, http.StatusNoContent, rr.Code, rr.Body.String())
	}

	assert.Empty(t, previewPlaceholders(t, env, group.InviteToken))
	for name, id := range map[string]string{
		"deleted owner": ownerRow.ID, "deleted member": bobRow, "another group's placeholder": foreign,
	} {
		rr := env.Do(t, env.AuthRequest(t, "POST", "/api/groups/join/"+group.InviteToken,
			fmt.Sprintf(`{"member_id":%q}`, id), eveToken))
		assert.Equal(t, http.StatusGone, rr.Code, name)
	}
}

func TestPlaceholder_Add_Rejections(t *testing.T) {
	env := setupEnv(t)
	alice := testutil.CreateUser(t, env.Pool, "alice@example.com", "Alice")
	eve := testutil.CreateUser(t, env.Pool, "eve@example.com", "Eve")
	group, _ := testutil.CreateGroup(t, env.Pool, "Trip", "SEK", alice.ID, "Alice")
	aliceToken := env.MintToken(t, alice.ID, alice.Email)
	path := "/api/groups/" + group.ID + "/members"

	assert.Equal(t, http.StatusBadRequest,
		env.Do(t, env.AuthRequest(t, "POST", path, `{"name":"  "}`, aliceToken)).Code)
	assert.Equal(t, http.StatusConflict,
		env.Do(t, env.AuthRequest(t, "POST", path, `{"name":"aLiCe"}`, aliceToken)).Code)
	assert.Equal(t, http.StatusForbidden,
		env.Do(t, env.AuthRequest(t, "POST", path, `{"name":"Bob"}`, env.MintToken(t, eve.ID, eve.Email))).Code)
}

// A typo fix must not void the invite link that was already shared.
func TestPlaceholder_Remove_KeepsInviteLink(t *testing.T) {
	env := setupEnv(t)
	alice := testutil.CreateUser(t, env.Pool, "alice@example.com", "Alice")
	group, _ := testutil.CreateGroup(t, env.Pool, "Trip", "SEK", alice.ID, "Alice")
	aliceToken := env.MintToken(t, alice.ID, alice.Email)
	typo := addPlaceholder(t, env, group.ID, "Bbo", aliceToken)

	rr := env.Do(t, env.AuthRequest(t, "DELETE", "/api/groups/"+group.ID+"/members/"+typo, "", aliceToken))
	require.Equal(t, http.StatusNoContent, rr.Code)
	after, err := env.Queries.GetGroupByID(context.Background(), group.ID)
	require.NoError(t, err)
	assert.Equal(t, group.InviteToken, after.InviteToken)
}
