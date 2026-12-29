package server

import (
	"context"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	chimiddleware "github.com/go-chi/chi/v5/middleware"

	"github.com/DowLucas/chara/internal/aiusage"
	"github.com/DowLucas/chara/internal/auth"
	"github.com/DowLucas/chara/internal/billing"
	"github.com/DowLucas/chara/internal/config"
	"github.com/DowLucas/chara/internal/db"
	"github.com/DowLucas/chara/internal/email"
	"github.com/DowLucas/chara/internal/handler"
	"github.com/DowLucas/chara/internal/importer"
	"github.com/DowLucas/chara/internal/middleware"
	"github.com/DowLucas/chara/internal/receipt"
	"github.com/DowLucas/chara/internal/storage"
	"github.com/DowLucas/chara/internal/voice"
	"github.com/DowLucas/chara/internal/wellknown"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
)

const version = "0.1.0"

// FreeVoiceCap is the anti-abuse cap on free voice generations per UTC
// month. Lower headroom than it looks next to FreeOCRCap: Gemini bills
// audio at roughly 32 tokens per second, so a 45s clip costs on the order
// of twice a receipt scan.
const FreeVoiceCap = 5

// FreeVoiceRepostCap bounds the clarify re-post, which is deliberately not
// charged against FreeVoiceCap. Generous on purpose: a user correcting
// their own transcript will never reach it, while a script looping text
// prompts through our Gemini key will.
const FreeVoiceRepostCap = 50

// FreeOCRCap is the anti-abuse cap on free OCR scans per UTC month for
// hosted-instance users in v1.0/v1.1. v1.2 will replace this with a
// tier-aware lookup once paid Chara Hosted launches.
const FreeOCRCap = 3

func New(cfg *config.Config, pool *pgxpool.Pool, queries *db.Queries, jwtSvc *auth.JWTService, store *storage.Client, rc *river.Client[pgx.Tx]) http.Handler {
	// The import extractor is only available when a vision provider is
	// configured. Commit works regardless (it never calls the extractor).
	var importExtractor importer.Extractor
	if cfg.HasGemini() {
		importExtractor = importer.NewGeminiExtractor(cfg.GeminiAPIKey)
	}
	importH := handler.NewImportHandler(pool, queries, importExtractor)
	return newRouter(cfg, pool, queries, jwtSvc, store, importH, rc)
}

// NewWithImport is a test seam: it lets integration tests inject a fake
// importer.Extractor so the import handlers can be exercised without a real
// vision provider.
func NewWithImport(cfg *config.Config, pool *pgxpool.Pool, queries *db.Queries, jwtSvc *auth.JWTService, store *storage.Client, importH *handler.ImportHandler, rc *river.Client[pgx.Tx]) http.Handler {
	return newRouter(cfg, pool, queries, jwtSvc, store, importH, rc)
}

func newRouter(cfg *config.Config, pool *pgxpool.Pool, queries *db.Queries, jwtSvc *auth.JWTService, store *storage.Client, importH *handler.ImportHandler, rc *river.Client[pgx.Tx]) http.Handler {
	r := chi.NewRouter()

	// RealIP: only honor X-Forwarded-For / X-Real-IP when the immediate
	// peer is in TRUSTED_PROXIES. Default (empty allowlist) ignores these
	// headers — otherwise per-IP rate limits are trivial to bypass by
	// spoofing XFF on a direct connection.
	r.Use(middleware.TrustedProxyRealIP(middleware.ParseTrustedCIDRs(cfg.TrustedProxies)))
	r.Use(chimiddleware.RequestID)
	// RequestLogger scrubs ?token=… / ?code=… / ?access_token=… from the
	// logged URL. Chi's default Logger would log the magic-link verify URL
	// verbatim (a GET click 404s, but the token is captured in the access
	// log before the 404).
	r.Use(middleware.RequestLogger)
	r.Use(chimiddleware.Recoverer)
	r.Use(middleware.SecurityHeaders())
	r.Use(corsMiddleware)
	r.Use(chimiddleware.Compress(5))

	healthH := handler.NewHealthHandler(pool)
	emailSender := email.NewSenderFromConfig(cfg)
	authH := handler.NewAuthHandler(pool, queries, cfg, jwtSvc, emailSender)

	wellknownHandler := wellknown.Handler(cfg, version)
	r.Get("/.well-known/chara-instance", wellknownHandler)
	// DEPRECATED: alias for /.well-known/chara-instance for one release of
	// grace during the Quits → Chara rename. Remove after v0.2.
	r.Get("/.well-known/quits-instance", wellknownHandler)

	// Apple App Site Association — published so iOS can verify the
	// Chara app's Universal Link claim on api.chara.app.
	// See invite-deep-links spec Phase 2. Both GET and HEAD are wired
	// because Apple's CDN validator sometimes probes with HEAD first.
	aasaHandler := handler.NewAppleAppSiteAssociationHandler(cfg)
	r.Get("/.well-known/apple-app-site-association", aasaHandler)
	r.Head("/.well-known/apple-app-site-association", aasaHandler)

	// Android counterpart: Digital Asset Links proving the app's App Links
	// claim on api.chara.app. See invite-deep-links spec Phase 2.
	assetLinksHandler := handler.NewAssetLinksHandler(cfg)
	r.Get("/.well-known/assetlinks.json", assetLinksHandler)
	r.Head("/.well-known/assetlinks.json", assetLinksHandler)

	// Public invite endpoints (see invite-deep-links spec Phase 1C).
	// Both are outside the auth/protocol middleware group — the token is the
	// bearer credential, and the preview / landing page must be reachable
	// pre-install so a recipient with no app can still see what they're being
	// invited to. The preview JSON endpoint is rate-limited (per-IP and
	// per-token) to discourage scraping; landing HTML is not (it's less
	// attractive than the JSON surface and rate-limiting it would block
	// legitimate refreshes).
	invitesH := handler.NewInviteHandler(pool, queries, cfg)
	r.Group(func(r chi.Router) {
		r.Use(middleware.InviteLandingCSP())
		r.Get("/i/{token}", invitesH.Landing)
	})
	r.Group(func(r chi.Router) {
		r.Use(middleware.InviteRateLimit(30, 60))
		r.Get("/api/invites/{token}/preview", invitesH.Preview)
	})
	// Public aggregate usage stats, consumed by the marketing site. No auth
	// and no input: the response is a fixed set of instance-wide totals with
	// nothing per-group or per-user in it (see PublicStatsHandler). Cached in
	// the handler for 5 minutes; the rate limit bounds abuse of the URL
	// rather than protecting the database.
	statsH := handler.NewPublicStatsHandler(queries)
	r.Group(func(r chi.Router) {
		r.Use(middleware.IPRateLimit(60))
		r.Get("/api/public/stats", statsH.Stats)
	})

	// Opt-in telemetry from self-hosted servers (see internal/telemetry).
	selfhostPingH := handler.NewSelfhostPingHandler(queries)
	r.Group(func(r chi.Router) {
		r.Use(middleware.HostedOnly(cfg))
		r.Use(middleware.IPRateLimit(30))
		r.Post("/api/public/selfhost-ping", selfhostPingH.Receive)
	})

	r.Get("/api/health/liveness", healthH.Liveness)
	r.Get("/api/health/readiness", healthH.Readiness)

	// Operator broadcast — gated by a static admin token inside the handler,
	// not the app's JWT/protocol middleware (it's called by ops tooling, not
	// the app). Disabled (404) when ADMIN_API_TOKEN is unset.
	adminH := handler.NewAdminHandler(rc, cfg.AdminAPIToken)
	r.Group(func(r chi.Router) {
		// Rate-limited like any other unauthenticated endpoint: the token is
		// operator-configured and the compare is constant-time, but nothing
		// else stands between the internet and an online guessing loop.
		r.Use(middleware.IPRateLimit(30))
		r.Post("/api/admin/notify", adminH.Broadcast)
	})

	r.Group(func(r chi.Router) {
		r.Use(middleware.AuthRateLimit(30, 5))
		r.Post("/api/auth/magic-link", authH.MagicLink)
		r.Post("/api/auth/verify", authH.Verify)
		// Browser GET of the magic-link email URL: bounce the token into the
		// app via the custom scheme (the POST above does the actual exchange).
		r.Get("/api/auth/verify", authH.VerifyRedirect)
		// Unauthenticated: the refresh token is the bearer credential, and the
		// access JWT it replaces may already be expired. Protocol-version
		// middleware is skipped for the same reason as verify — a client whose
		// access token lapsed must still be able to recover.
		r.Post("/api/auth/refresh", authH.Refresh)
	})

	groupH := handler.NewGroupHandler(pool, queries, cfg)
	if store != nil {
		groupH = groupH.WithStorage(store)
	}
	expenseH := handler.NewExpenseHandler(pool, queries, rc)
	if store != nil {
		expenseH = expenseH.WithStorage(store)
	}
	balancesH := handler.NewBalancesHandler(pool, queries, rc)
	activityH := handler.NewActivityHandler(pool, queries)
	fxH := handler.NewFxHandler(queries)

	pushH := handler.NewPushTokenHandler(pool, queries)

	// Authenticated routes. The protocol-version middleware runs here (not on
	// /.well-known/* or /api/health/*) so out-of-range clients can still read
	// the current min/max and recover. See spec §9.
	r.Group(func(r chi.Router) {
		r.Use(middleware.ProtocolVersion(cfg.MinAppProtocol, cfg.MaxAppProtocol))
		r.Use(middleware.Authenticate(jwtSvc, queries))

		r.Get("/api/me", authH.Me)
		r.Patch("/api/me", authH.UpdateMe)
		r.Delete("/api/me", authH.DeleteMe)
		r.Post("/api/me/logout", authH.Logout)
		r.Post("/api/me/push-token", pushH.Register)
		r.Delete("/api/me/push-token", pushH.Delete)

		// Waitlist signup: collects emails when users hit soft gates during
		// the v1.0/v1.1 free beta (OCR cap, recurring request, etc.). Also
		// mounted on selfhost so future hosted-only triggers don't break
		// when a self-hoster turns on a feature flag — the table just won't
		// see rows since selfhost surfaces never show waitlist UI.
		waitlistH := handler.NewWaitlistHandler(queries)
		r.Post("/api/waitlist", waitlistH.Submit)

		r.Post("/api/groups", groupH.Create)
		r.Get("/api/groups", groupH.List)
		r.Get("/api/groups/{groupID}", groupH.Get)
		r.Patch("/api/groups/{groupID}", groupH.Update)
		r.Delete("/api/groups/{groupID}", groupH.Archive)
		r.Post("/api/groups/{groupID}/unarchive", groupH.Unarchive)
		r.Post("/api/groups/{groupID}/lock", groupH.Lock)
		r.Post("/api/groups/{groupID}/unlock", groupH.Unlock)
		r.Delete("/api/groups/{groupID}/permanent", groupH.PermanentDelete)
		r.Get("/api/groups/{groupID}/stats", groupH.Stats)
		r.Post("/api/groups/{groupID}/members", groupH.AddMember)
		r.Delete("/api/groups/{groupID}/members/{memberID}", groupH.RemoveMember)
		r.Get("/api/groups/{groupID}/members/{memberID}/can-leave", groupH.CanLeave)
		r.Get("/api/groups/{groupID}/invite-link", groupH.GetInviteLink)
		r.Post("/api/groups/{groupID}/invite-link/regenerate", groupH.RegenerateInviteToken)
		r.Post("/api/groups/join/{token}", groupH.JoinViaToken)

		recurringH := handler.NewRecurringHandler(pool, queries)
		r.Post("/api/groups/{groupID}/recurring", recurringH.Create)
		r.Get("/api/groups/{groupID}/recurring", recurringH.List)
		// resume-all-after-unlock comes BEFORE /{recurringID} so chi's
		// router doesn't treat "resume-all-after-unlock" as an id.
		r.Post("/api/groups/{groupID}/recurring/resume-all-after-unlock", recurringH.ResumeAllAfterUnlock)
		r.Get("/api/groups/{groupID}/recurring/{recurringID}", recurringH.Get)
		r.Patch("/api/groups/{groupID}/recurring/{recurringID}", recurringH.Update)
		r.Delete("/api/groups/{groupID}/recurring/{recurringID}", recurringH.Delete)
		r.Post("/api/groups/{groupID}/recurring/{recurringID}/pause", recurringH.Pause)
		r.Post("/api/groups/{groupID}/recurring/{recurringID}/resume", recurringH.Resume)

		r.Post("/api/groups/{groupID}/import/extract", importH.Extract)
		r.Post("/api/groups/{groupID}/import/commit", importH.Commit)

		r.Post("/api/groups/{groupID}/expenses", expenseH.Create)
		r.Post("/api/groups/{groupID}/expenses/merge", expenseH.Merge)
		r.Get("/api/groups/{groupID}/expenses", expenseH.List)
		r.Get("/api/groups/{groupID}/expenses/{expenseID}", expenseH.Get)
		r.Patch("/api/groups/{groupID}/expenses/{expenseID}", expenseH.Update)
		r.Delete("/api/groups/{groupID}/expenses/{expenseID}", expenseH.Delete)

		r.Get("/api/groups/{groupID}/balances", balancesH.ListGroupBalances)
		r.Post("/api/groups/{groupID}/settle", balancesH.Settle)
		r.Get("/api/groups/{groupID}/settlements", balancesH.ListSettlements)
		r.Post("/api/groups/{groupID}/settlements/{settlementID}/revert", balancesH.RevertSettlement)
		r.Get("/api/groups/{groupID}/settle-suggestions", balancesH.SuggestSettlements)
		r.Post("/api/groups/{groupID}/settle-reminders", balancesH.SendSettleReminders)
		r.Get("/api/me/balances", balancesH.ListMyBalances)
		r.Get("/api/me/net", balancesH.MyNet)
		r.Get("/api/me/activity", activityH.ListMyActivity)
		r.Get("/api/groups/{groupID}/activity", activityH.ListGroupActivity)

		// Monthly summary — hosted-only, because the job that tells users
		// their summary exists only runs on Chara Cloud. Nested group so
		// HostedOnly applies to this route alone while the surrounding
		// auth middleware still applies to it.
		summaryH := handler.NewSummaryHandler(queries)
		feedbackH := handler.NewFeedbackHandler(queries)
		r.Group(func(r chi.Router) {
			r.Use(middleware.HostedOnly(cfg))
			r.Get("/api/me/summary", summaryH.Summary)
			r.Post("/api/feedback", feedbackH.Submit)
		})

		r.Get("/api/fx/rates", fxH.Rates)
		r.Get("/api/fx/convert", fxH.Convert)

		// Receipt attachments only mount when object storage is configured.
		// Without it, the upload endpoint would 500 on every call; better to
		// surface a clean 404 so the client can hide the affordance.
		if store != nil {
			attachH := handler.NewAttachmentHandler(pool, queries, store)
			r.Post("/api/groups/{groupID}/expenses/{expenseID}/attachments", attachH.Create)
			r.Get("/api/groups/{groupID}/expenses/{expenseID}/attachments", attachH.List)
			r.Get("/api/groups/{groupID}/expenses/{expenseID}/attachments/{attachmentID}/content", attachH.Content)
			r.Delete("/api/groups/{groupID}/expenses/{expenseID}/attachments/{attachmentID}", attachH.Delete)

			avatarH := handler.NewAvatarHandler(pool, queries, store)
			r.Post("/api/me/avatar", avatarH.Upload)
			r.Delete("/api/me/avatar", avatarH.Delete)
			r.Get("/api/users/{userID}/avatar", avatarH.Get)
		}

		// Receipt OCR is only mounted when a Gemini key is configured. Self-hosters
		// who skip GEMINI_API_KEY simply do not see the feature (the instance
		// advertises features.ocr=false via /.well-known/chara-instance).
		//
		// On hosted instances we wrap the scan with the usage counter
		// (FreeOCRCap = 3/month, v1.0 anti-abuse). Self-hosters pay the
		// Gemini bill themselves, so no metering: pass a nil counter.
		if cfg.HasGemini() {
			// Usage recording is wired on BOTH hosted and selfhost: the
			// rows stay in the operator's own database and nothing is
			// transmitted, so a self-hoster gets the same cost visibility
			// we do.
			receiptH := handler.NewReceiptHandler(receipt.NewGemini(cfg.GeminiAPIKey)).
				WithGroupCategories(handler.NewGroupCategoriesLookup(queries)).
				WithUsageRecorder(aiusage.NewRecorder(handler.NewAIUsageStore(queries)))
			if cfg.IsHosted() {
				receiptH = receiptH.
					WithCounter(billing.NewCounter(queries), FreeOCRCap).
					WithCapOverrides(handler.NewCapOverrides(queries))
			}
			r.Post("/api/receipts/scan", receiptH.Scan)

			voiceH := handler.NewVoiceHandler(voice.NewGemini(cfg.GeminiAPIKey)).
				WithGroupContext(handler.NewVoiceContextLookup(queries)).
				WithUsageRecorder(aiusage.NewRecorder(handler.NewAIUsageStore(queries)))
			if cfg.IsHosted() {
				voiceH = voiceH.
					WithCounter(billing.NewCounter(queries), FreeVoiceCap, FreeVoiceRepostCap).
					WithCapOverrides(handler.NewCapOverrides(queries))
			}
			r.Post("/api/voice/expenses", voiceH.Generate)
		}
	})

	// Hosted-only routes (Google, Apple auth)
	r.Group(func(r chi.Router) {
		r.Use(middleware.HostedOnly(cfg))
		r.Use(middleware.AuthRateLimit(30, 5))
		if cfg.HasApple() {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			appleH, err := handler.NewAppleAuthHandler(ctx, pool, queries, cfg, jwtSvc)
			cancel()
			if err != nil {
				// Never panic the server because Apple's JWKS endpoint
				// happens to be down at boot — log and skip mounting.
				slog.Error("apple auth: failed to init handler", "error", err)
			} else {
				r.Post("/api/auth/apple/native", appleH.Native)
			}
		}
		if cfg.HasGoogle() {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			googleH, err := handler.NewGoogleAuthHandler(ctx, pool, queries, cfg, jwtSvc)
			cancel()
			if err != nil {
				// Same boot-resilience rationale as Apple: don't crash on
				// transient JWKS discovery failures.
				slog.Error("google auth: failed to init handler", "error", err)
			} else {
				r.Post("/api/auth/google/native", googleH.Native)
			}
		}
	})

	return r
}

// defaultCORSAllowedOrigins is the fallback when ALLOWED_CORS_ORIGINS is unset
// or empty. Covers the Expo dev server on its two default web ports.
var defaultCORSAllowedOrigins = []string{
	"http://localhost:8081",
	"http://localhost:19006",
}

func allowedCORSOrigins() map[string]struct{} {
	raw := strings.TrimSpace(os.Getenv("ALLOWED_CORS_ORIGINS"))
	out := map[string]struct{}{}
	if raw == "" {
		for _, o := range defaultCORSAllowedOrigins {
			out[o] = struct{}{}
		}
		return out
	}
	for _, part := range strings.Split(raw, ",") {
		if s := strings.TrimSpace(part); s != "" {
			out[s] = struct{}{}
		}
	}
	return out
}

func corsMiddleware(next http.Handler) http.Handler {
	allowed := allowedCORSOrigins()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Vary: Origin is set unconditionally so caches don't conflate
		// responses for different origins, regardless of allowlist outcome.
		w.Header().Add("Vary", "Origin")

		origin := r.Header.Get("Origin")
		if origin != "" {
			if _, ok := allowed[origin]; ok {
				w.Header().Set("Access-Control-Allow-Origin", origin)
				w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Chara-App-Protocol")
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
				w.Header().Set("Access-Control-Max-Age", "300")
			}
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}
