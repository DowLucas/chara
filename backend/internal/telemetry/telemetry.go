// Package telemetry is the opt-in, anonymous "this server exists" ping that
// self-hosted instances send to Chara Cloud. It is off unless the operator
// sets TELEMETRY=true. The Ping struct is the complete payload, and
// deploy/README.md documents it to operators: change both together.
package telemetry

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"time"

	"github.com/DowLucas/chara/internal/db"
)

// DefaultURL is Chara Cloud's receiving endpoint.
const DefaultURL = "https://chara-api.lurkhuset.com/api/public/selfhost-ping"

const (
	pingInterval  = 7 * 24 * time.Hour
	retryInterval = 24 * time.Hour
)

// Version is the short commit the binary was built from, set with -ldflags in
// the Dockerfile.
var Version = "dev"

// Ping is everything a server reports about itself.
type Ping struct {
	InstanceID string `json:"instance_id"` // random, not derived from anything
	Version    string `json:"version"`
	Users      string `json:"users"` // a UserRange, never an exact count
}

var (
	instanceIDRe = regexp.MustCompile(`^[A-Z2-7]{26}$`) // the shape of rand.Text
	versionRe    = regexp.MustCompile(`^[A-Za-z0-9._-]{1,20}$`)
)

// Valid reports whether a received ping has the shape a real server sends.
func (p Ping) Valid() bool {
	switch p.Users {
	case "0-1", "2-5", "6-20", "21+":
	default:
		return false
	}
	return instanceIDRe.MatchString(p.InstanceID) && versionRe.MatchString(p.Version)
}

// UserRange coarsens a user count.
func UserRange(n int64) string {
	switch {
	case n <= 1:
		return "0-1"
	case n <= 5:
		return "2-5"
	case n <= 20:
		return "6-20"
	default:
		return "21+"
	}
}

// Pinger sends the ping. Only start it when the operator has opted in.
type Pinger struct {
	Queries *db.Queries
	URL     string
}

// SendOnce sends a single ping.
func (p *Pinger) SendOnce(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	id, err := p.Queries.EnsureTelemetryInstanceID(ctx, rand.Text())
	if err != nil {
		return fmt.Errorf("instance id: %w", err)
	}
	users, err := p.Queries.CountUsersForTelemetry(ctx)
	if err != nil {
		return fmt.Errorf("count users: %w", err)
	}
	body, err := json.Marshal(Ping{InstanceID: id, Version: Version, Users: UserRange(users)})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, p.URL, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		return fmt.Errorf("unexpected status %d", resp.StatusCode)
	}
	return nil
}

// Run blocks until ctx is cancelled: one ping at start, then weekly, or the
// next day after a failure. Failures never affect the server.
func (p *Pinger) Run(ctx context.Context) {
	for {
		wait := pingInterval
		if err := p.SendOnce(ctx); err != nil {
			slog.Info("telemetry: ping not sent", "error", err)
			wait = retryInterval
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}
