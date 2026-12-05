/**
 * Pure classifier for `chara://<route>` — the generic notification-tap link
 * that opens any server-less screen (e.g. a broadcast pointing at
 * `chara://settings/feedback`).
 *
 * Security: a push payload is untrusted input. Only plain path segments pass,
 * which makes it impossible to name a server here: an encoded or raw server
 * URL needs `%`, `:` or `.`, none of which are allowed, and queries are
 * refused outright. Server-scoped links (`groups/…`, `summary/…`) keep going
 * through their own classifiers in deep-link.ts / summary-deep-link.ts, which
 * check the server against the signed-in accounts.
 */

/** Mirrors `scheme` in app.config.ts — see the note in deep-link.ts. */
const ACCEPTED_SCHEMES = ['chara', 'charadev'];

/** One route segment: a name or an Expo Router group like `(tabs)`. */
const SEGMENT_RE = /^[A-Za-z0-9_()-]+$/;

export type RouteDeepLinkIntent =
  /** Not a plain route link. */
  | { kind: 'ignore' }
  /** Safe to navigate. */
  | { kind: 'navigate'; href: string };

export function classifyRouteDeepLink(url: string | null | undefined): RouteDeepLinkIntent {
  if (!url) return { kind: 'ignore' };
  const lower = url.toLowerCase();
  const scheme = ACCEPTED_SCHEMES.find((s) => lower.startsWith(`${s}://`));
  if (!scheme) return { kind: 'ignore' };

  const parts = url
    .slice(`${scheme}://`.length)
    .split('/')
    .filter((p) => p.length > 0);
  if (parts.length === 0 || !parts.every((p) => SEGMENT_RE.test(p))) return { kind: 'ignore' };

  return { kind: 'navigate', href: `/${parts.join('/')}` };
}
