/**
 * Favorite-sector tags (#416): one free-text category per starred sector,
 * private to the captain. One copy of the rule — the server normalises with
 * it, contracts bound the wire with it, the client caps its input with it.
 */
export const FAVORITE_TAG_MAX_LENGTH = 24;

/** Trimmed, inner whitespace collapsed, capped; empty = no tag. */
export function normalizeFavoriteTag(raw: string | null | undefined): string | null {
  const tag = (raw ?? "").replace(/\s+/g, " ").trim().slice(0, FAVORITE_TAG_MAX_LENGTH).trim();
  return tag || null;
}
