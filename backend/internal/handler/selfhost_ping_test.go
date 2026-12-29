//go:build integration

package handler_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/DowLucas/chara/internal/server"
	"github.com/DowLucas/chara/testutil"
)

func postPing(t *testing.T, mode, body string) (*testutil.Env, func(string) int) {
	t.Helper()
	env := testutil.NewEnv(t)
	env.Config.InstanceMode = mode
	env.Router = server.New(env.Config, env.Pool, env.Queries, env.JWT, nil, nil)
	return env, func(b string) int {
		if b == "" {
			b = body
		}
		return env.Do(t, httptest.NewRequest(http.MethodPost, "/api/public/selfhost-ping", strings.NewReader(b))).Code
	}
}

const validPing = `{"instance_id":"ABCDEFGHIJKLMNOPQRSTUVWXYZ","version":"10cf7bb","users":"0-1"}`

func TestSelfhostPing_KeepsOneRowPerServer(t *testing.T) {
	env, post := postPing(t, "hosted", validPing)
	require.Equal(t, http.StatusNoContent, post(""))
	require.Equal(t, http.StatusNoContent, post(`{"instance_id":"ABCDEFGHIJKLMNOPQRSTUVWXYZ","version":"abcdef0","users":"2-5"}`))

	var n int
	var version, users string
	var seenAgain bool
	require.NoError(t, env.Pool.QueryRow(context.Background(),
		`SELECT COUNT(*) OVER (), version, users, last_seen_at > first_seen_at FROM selfhost_pings`).
		Scan(&n, &version, &users, &seenAgain))
	assert.Equal(t, 1, n)
	assert.Equal(t, "abcdef0", version)
	assert.Equal(t, "2-5", users)
	assert.True(t, seenAgain)
}

func TestSelfhostPing_RejectsBadBodies(t *testing.T) {
	_, post := postPing(t, "hosted", validPing)
	assert.Equal(t, http.StatusBadRequest, post(`not json`))
	assert.Equal(t, http.StatusBadRequest, post(`{"instance_id":"x","version":"1","users":"0-1"}`))
	assert.Equal(t, http.StatusBadRequest, post(`{"version":"`+strings.Repeat("a", 5000)+`"}`))
}

func TestSelfhostPing_NotServedBySelfHostedInstances(t *testing.T) {
	_, post := postPing(t, "selfhost", validPing)
	assert.Equal(t, http.StatusNotFound, post(""))
}
