/**
 * Best guess at which by-name member the joining user is, to preselect them on
 * the join screen. Matches the full name or just the first name ("Anna" for
 * Anna Berg), ignoring case. Returns undefined when nothing matches or more
 * than one does: a wrong preselection would hand over someone else's balance.
 */
export function matchPlaceholder(
  userName: string | undefined,
  placeholders: { id: string; name: string }[],
): string | undefined {
  const full = (userName ?? '').trim().toLowerCase();
  if (!full) return undefined;
  const first = full.split(/\s+/)[0];
  const hits = placeholders.filter((p) => {
    const name = p.name.trim().toLowerCase();
    return name === full || name === first;
  });
  return hits.length === 1 ? hits[0].id : undefined;
}
