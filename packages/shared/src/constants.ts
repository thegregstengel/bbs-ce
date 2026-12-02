/**
 * Neutral service names and public stats filenames shared across packages.
 * Hosting-specific GCP project IDs and official domains live in `hosted.ts`.
 */

export const SERVICE_NAMES = {
  game: "game",
  worker: "worker",
  console: "console",
} as const;

export const PUBLIC_STATS_FILES = {
  /** `season.json` is the site's HUD contract; `stats.json` is the full document. */
  season: "season.json",
  stats: "stats.json",
} as const;
