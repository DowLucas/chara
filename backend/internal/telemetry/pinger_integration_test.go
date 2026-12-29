//go:build integration

package telemetry_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/DowLucas/chara/internal/telemetry"
	"github.com/DowLucas/chara/testutil"
)

func TestSendOnce_SendsOnlyTheDocumentedFieldsUnderAStableID(t *testing.T) {
	env := testutil.NewEnv(t)
	testutil.CreateUser(t, env.Pool, "ping-a@example.com", "A")
	testutil.CreateUser(t, env.Pool, "ping-b@example.com", "B")

	var got []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		assert.NoError(t, json.NewDecoder(r.Body).Decode(&body))
		got = append(got, body)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	p := &telemetry.Pinger{Queries: env.Queries, URL: srv.URL}
	require.NoError(t, p.SendOnce(context.Background()))
	require.NoError(t, p.SendOnce(context.Background()))

	require.Len(t, got, 2)
	// Exact match on purpose: a new field must fail here, because the setup
	// prompt and deploy/README.md promise this list is complete.
	assert.Equal(t, map[string]any{
		"instance_id": got[0]["instance_id"], "version": "dev", "users": "2-5",
	}, got[0])
	assert.Len(t, got[0]["instance_id"], 26)
	assert.Equal(t, got[0], got[1])
}

func TestSendOnce_ReportsARejectedPing(t *testing.T) {
	env := testutil.NewEnv(t)
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()

	p := &telemetry.Pinger{Queries: env.Queries, URL: srv.URL}
	assert.Error(t, p.SendOnce(context.Background()))
}
