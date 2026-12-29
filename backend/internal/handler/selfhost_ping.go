package handler

import (
	"encoding/json"
	"net/http"

	"github.com/DowLucas/chara/internal/db"
	"github.com/DowLucas/chara/internal/telemetry"
)

// SelfhostPingHandler receives the opt-in ping from self-hosted servers.
// Hosted-only. Unauthenticated by nature, so the numbers are indicative: a
// determined sender can invent servers.
type SelfhostPingHandler struct {
	queries *db.Queries
}

func NewSelfhostPingHandler(queries *db.Queries) *SelfhostPingHandler {
	return &SelfhostPingHandler{queries: queries}
}

// Receive handles POST /api/public/selfhost-ping.
func (h *SelfhostPingHandler) Receive(w http.ResponseWriter, r *http.Request) {
	var p telemetry.Ping
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&p); err != nil || !p.Valid() {
		writeError(w, http.StatusBadRequest, "invalid ping")
		return
	}
	if err := h.queries.UpsertSelfhostPing(r.Context(), db.UpsertSelfhostPingParams{
		InstanceID: p.InstanceID,
		Version:    p.Version,
		Users:      p.Users,
	}); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to record ping")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
