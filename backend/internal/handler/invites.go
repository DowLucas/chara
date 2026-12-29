package handler

import (
	"bytes"
	"context"
	"embed"
	"errors"
	"fmt"
	"html/template"
	"net/http"
	"net/url"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/DowLucas/chara/internal/config"
	"github.com/DowLucas/chara/internal/db"
)

//go:embed templates/invite.html
var inviteTemplateFS embed.FS

// inviteTemplate is parsed once at package init. html/template auto-escapes
// every {{.Field}} expansion, so user-controlled fields (GroupName,
// InviterName, ServerHost) cannot break out of the surrounding HTML.
var inviteTemplate = template.Must(
	template.ParseFS(inviteTemplateFS, "templates/invite.html"),
)

// InviteHandler serves the two public invite-deep-link endpoints:
//
//	GET /i/{token}                       — HTML landing page (state-aware)
//	GET /api/invites/{token}/preview     — JSON preview (state-aware)
//
// Both are unauthenticated. The token is the bearer credential for joining,
// so anything the join would expose is fair game here (group name, member
// count, inviter display name). All responses set X-Robots-Tag: noindex.
//
// See docs/superpowers/specs/2026-05-24-invite-deep-links-design.md
// "Three landing-page states" and "Preview endpoint response shape".
type InviteHandler struct {
	queries *db.Queries
	pool    *pgxpool.Pool
	cfg     *config.Config
}

func NewInviteHandler(pool *pgxpool.Pool, queries *db.Queries, cfg *config.Config) *InviteHandler {
	return &InviteHandler{queries: queries, pool: pool, cfg: cfg}
}

// invitePreviewState is the in-band discriminator returned by the preview
// endpoint. The landing page also branches on it. "ok" and "locked" carry
// the full preview blob; "archived" and "invalid" are minimal so the landing
// page can render generic copy without leaking which case it is.
type invitePreviewState string

const (
	stateOK       invitePreviewState = "ok"
	stateLocked   invitePreviewState = "locked"
	stateArchived invitePreviewState = "archived"
	stateInvalid  invitePreviewState = "invalid"
)

// hostedServerDisplayName is the friendly name shown for the official hosted
// instance instead of its raw API host. Self-hosted instances keep showing
// their own host so the recipient can see exactly which server the group lives
// on. Keyed on InstanceMode == "hosted" (cfg.IsHosted()), so only the hosted
// deployment ("Chara Cloud") is rebranded.
const hostedServerDisplayName = "Chara Cloud"

// previewResolved is the internal struct populated by resolveInvite and
// consumed by both Preview (serialised to JSON) and Landing (rendered into
// the HTML template). Fields that don't apply to a state stay zero — the
// state-aware JSON marshaller and the template's state branch ignore them.
type previewResolved struct {
	State       invitePreviewState
	GroupName   string
	MemberCount int64
	InviterName string // empty when invite_token_created_by_user_id is NULL or user lookup failed
	ServerName  string
	ServerHost  string
	Token       string // only set for ok/locked, used by landing-page chara:// link
	// Placeholders are the unclaimed by-name members, so the joiner can say
	// which one they are. JSON only; the landing page does not render names.
	Placeholders []db.ListClaimablePlaceholdersRow
}

// resolveInvite looks up the group by invite token and returns the resolved
// preview state. Distinguishes invalid (no row) from archived (row exists
// but is_archived=true) by querying with GetGroupByInviteTokenAny rather than
// GetGroupByInviteToken (which filters archived out).
func (h *InviteHandler) resolveInvite(ctx context.Context, token string) (previewResolved, error) {
	out := previewResolved{
		ServerHost: extractHost(h.cfg.BaseURL),
		Token:      token,
	}
	// The hosted instance is branded "Chara Cloud"; self-hosted instances show
	// their own host so the recipient can see which server the group lives on.
	if h.cfg.IsHosted() {
		out.ServerName = hostedServerDisplayName
	} else {
		out.ServerName = out.ServerHost
	}

	if token == "" {
		out.State = stateInvalid
		return out, nil
	}

	group, err := h.queries.GetGroupByInviteTokenAny(ctx, token)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			out.State = stateInvalid
			return out, nil
		}
		return out, fmt.Errorf("get group by invite token: %w", err)
	}

	if group.IsArchived {
		out.State = stateArchived
		return out, nil
	}

	out.GroupName = group.Name

	count, err := h.queries.CountGroupMembers(ctx, group.ID)
	if err != nil {
		return out, fmt.Errorf("count group members: %w", err)
	}
	out.MemberCount = count

	out.Placeholders, err = h.queries.ListClaimablePlaceholders(ctx, group.ID)
	if err != nil {
		return out, fmt.Errorf("list claimable placeholders: %w", err)
	}

	if group.InviteTokenCreatedByUserID.Valid {
		// Best effort — if the creator has been deleted (ON DELETE SET NULL
		// races with our read, or the column has stale data) we just omit
		// the inviter name. Empty InviterName → template falls back to the
		// generic "You're invited to …" copy.
		if u, uerr := h.queries.GetUserByID(ctx, group.InviteTokenCreatedByUserID.String); uerr == nil {
			out.InviterName = u.DisplayName
		}
	}

	if group.IsLocked {
		out.State = stateLocked
	} else {
		out.State = stateOK
	}
	return out, nil
}

// writeInvitePrivacyHeaders applies the common privacy posture for the
// invite endpoints: never index, never cache.
func writeInvitePrivacyHeaders(w http.ResponseWriter) {
	w.Header().Set("X-Robots-Tag", "noindex, nofollow")
	w.Header().Set("Cache-Control", "no-store")
}

// Preview is GET /api/invites/{token}/preview. Always returns HTTP 200 with
// a `state` discriminator; using HTTP error codes for not-ok states would
// force the landing page to swallow the error or do a separate request to
// learn the distinction. Rate-limited by InviteRateLimit middleware.
func (h *InviteHandler) Preview(w http.ResponseWriter, r *http.Request) {
	token := chi.URLParam(r, "token")
	resolved, err := h.resolveInvite(r.Context(), token)
	if err != nil {
		writeInvitePrivacyHeaders(w)
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	writeInvitePrivacyHeaders(w)

	switch resolved.State {
	case stateOK, stateLocked:
		body := map[string]any{
			"state":       string(resolved.State),
			"groupName":   resolved.GroupName,
			"memberCount": resolved.MemberCount,
			"serverName":  resolved.ServerName,
			"serverHost":  resolved.ServerHost,
			// [{id, name}]; the app sends the chosen id back as member_id.
			"placeholders": resolved.Placeholders,
		}
		if resolved.InviterName != "" {
			body["inviterName"] = resolved.InviterName
		} else {
			body["inviterName"] = nil
		}
		writeJSON(w, http.StatusOK, body)
	default:
		writeJSON(w, http.StatusOK, map[string]string{"state": string(resolved.State)})
	}
}

// Landing is GET /i/{token}. Renders the same resolved state into an HTML
// page. No rate limit (HTML is less attractive to scrapers than the JSON
// surface), but the same noindex headers apply so search engines don't pick
// up token-shaped URLs.
func (h *InviteHandler) Landing(w http.ResponseWriter, r *http.Request) {
	token := chi.URLParam(r, "token")
	resolved, err := h.resolveInvite(r.Context(), token)
	if err != nil {
		writeInvitePrivacyHeaders(w)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}

	platform := detectMobilePlatform(r.UserAgent())
	inAppBrowser := detectInAppBrowser(r.UserAgent())
	view := struct {
		State           string
		GroupName       string
		MemberCount     int64
		InviterName     string
		ServerName      string
		IsIOS           bool
		IsAndroid       bool
		InAppBrowser    string       // display name of the embedding app, "" in a real browser
		CharaSchemeHref template.URL // template.URL bypasses html/template's URL re-escaping; we've already done it.
	}{
		State:        string(resolved.State),
		GroupName:    resolved.GroupName,
		MemberCount:  resolved.MemberCount,
		InviterName:  resolved.InviterName,
		ServerName:   resolved.ServerName,
		IsIOS:        platform == "ios",
		IsAndroid:    platform == "android",
		InAppBrowser: inAppBrowser,
	}
	// Inside an in-app browser the chara:// link is a silent no-op, so we don't
	// render it at all (the template shows escape instructions instead) and
	// don't bother building the href.
	if resolved.State == stateOK && inAppBrowser == "" {
		// The app's invite-url parser expects chara://join?invite=<urlencoded
		// https URL>. We build and escape the full href here; template.URL
		// tells html/template to trust the URL as-is so the %XX encoding is
		// not re-escaped into %25XX.
		httpsForm := h.cfg.BaseURL + "/i/" + resolved.Token
		view.CharaSchemeHref = template.URL("chara://join?invite=" + url.QueryEscape(httpsForm))
	}

	var buf bytes.Buffer
	if err := inviteTemplate.Execute(&buf, view); err != nil {
		writeInvitePrivacyHeaders(w)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}

	writeInvitePrivacyHeaders(w)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(buf.Bytes())
}

// detectMobilePlatform classifies a User-Agent so the landing page can lead
// with the right store button: "ios", "android", or "" (desktop / unknown,
// where we show both). iPad in desktop-mode reports as "Macintosh" and falls
// through to "" — acceptable, since that visitor still sees both badges.
func detectMobilePlatform(userAgent string) string {
	ua := strings.ToLower(userAgent)
	// Order matters: a few Android UAs mention "like Mac OS"; check the
	// unambiguous Apple device tokens first, then Android.
	switch {
	case strings.Contains(ua, "iphone"), strings.Contains(ua, "ipad"), strings.Contains(ua, "ipod"):
		return "ios"
	case strings.Contains(ua, "android"):
		return "android"
	default:
		return ""
	}
}

// inAppBrowserSignatures maps a lowercased User-Agent token to the display
// name of the app whose embedded browser it identifies.
//
// These clients render links in a WKWebView (iOS) or Android WebView that
// silently drops navigation to a non-http(s) scheme — tapping a chara:// link
// produces no prompt and no error — and iOS Universal Links never fire inside
// them either. So there is no way for this page to hand off to an installed
// app; the only working path is for the visitor to reopen it in a real
// browser, where both mechanisms work again. Detect the common offenders so we
// can say that instead of offering a link we know is dead.
//
// Order matters: Messenger's UA carries FBAN too, so it must be matched before
// the generic Facebook tokens.
var inAppBrowserSignatures = []struct{ token, name string }{
	{"snapchat", "Snapchat"},
	{"messenger", "Messenger"},
	{"instagram", "Instagram"},
	{"fban", "Facebook"},
	{"fbav", "Facebook"},
	{"bytedancewebview", "TikTok"},
	{"tiktok", "TikTok"},
	{"musical_ly", "TikTok"},
	{"twitter", "X"},
	{"linkedinapp", "LinkedIn"},
	{"pinterest", "Pinterest"},
	{"line/", "LINE"},
	{"whatsapp", "WhatsApp"},
	{"telegram", "Telegram"},
	{"reddit", "Reddit"},
}

// detectInAppBrowser returns the display name of the app embedding this page,
// or "" when the visitor is in a real browser. Matching is on tokens that only
// appear in embedded webviews — "Safari" and "Chrome" appear in ordinary
// mobile UAs and are deliberately not signatures.
func detectInAppBrowser(userAgent string) string {
	ua := strings.ToLower(userAgent)
	for _, sig := range inAppBrowserSignatures {
		if strings.Contains(ua, sig.token) {
			return sig.name
		}
	}
	return ""
}

// extractHost pulls the host from cfg.BaseURL ("https://api.chara.app"
// → "api.chara.app"). Falls back to the raw string on parse failure
// rather than producing an empty footer.
func extractHost(baseURL string) string {
	u, err := url.Parse(baseURL)
	if err != nil || u.Host == "" {
		return baseURL
	}
	return u.Host
}
