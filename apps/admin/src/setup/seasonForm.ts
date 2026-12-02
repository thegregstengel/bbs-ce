/**
 * Step 3 of the setup wizard — the first season — as a form: the size
 * choices, the values a first-time sysop should not have to think about (the
 * season's id and the galaxy's seed), and what is sent to the existing
 * `season.create`.
 *
 * The three sizes are `FIRST_SEASON_PRESETS` from the contract — the same
 * object the unattended install reads — so the wizard cannot offer a size the
 * server does not mean. The build times beside them are the plan's
 * measurements (§12.2, one CPU): they are what a sysop is told to expect, not
 * a promise.
 *
 * Pure: random bytes are a parameter.
 */
import { FIRST_SEASON_PRESETS, type FirstSeasonPreset } from "@bbs/contracts/schemas";

/** `season.create`'s own bounds (apps/game/src/routers/seasons.ts) — to say so before the server does. */
export const SEASON_LIMITS = {
  id: { min: 3, max: 64, pattern: /^[a-z0-9-]+$/ },
  name: { min: 3, max: 64 },
  seed: { min: 1, max: 128 },
  sectorCount: { min: 20, max: 65_536 },
  maxPlayers: { min: 2, max: 10_000 },
  durationDays: { min: 1, max: 365 },
} as const;

/** Up to this many sectors the galaxy is built inside the request; above it, by the worker in the background. */
export const INLINE_BUILD_MAX_SECTORS = FIRST_SEASON_PRESETS.medium.sectorCount;

export type SizeChoice = FirstSeasonPreset | "custom";
export const SIZE_CHOICES: readonly SizeChoice[] = ["small", "medium", "large", "custom"];

export interface SizeOption {
  choice: SizeChoice;
  label: string;
  /** Null for "custom". */
  sectorCount: number | null;
  maxPlayers: number | null;
  /** What to tell the sysop about the wait. */
  buildNote: string;
}

const PRESET_TEXT: Record<FirstSeasonPreset, { label: string; buildNote: string }> = {
  small: { label: "Small", buildNote: "builds in about 3 seconds" },
  medium: { label: "Medium", buildNote: "builds in about 15 seconds" },
  large: { label: "Large", buildNote: "built in the background: about a minute and a half of work, a few minutes in all" },
};

export const SIZE_OPTIONS: readonly SizeOption[] = [
  ...(Object.keys(FIRST_SEASON_PRESETS) as FirstSeasonPreset[]).map((choice) => ({
    choice,
    label: PRESET_TEXT[choice].label,
    sectorCount: FIRST_SEASON_PRESETS[choice].sectorCount,
    maxPlayers: FIRST_SEASON_PRESETS[choice].maxPlayers,
    buildNote: PRESET_TEXT[choice].buildNote,
  })),
  { choice: "custom", label: "Custom", sectorCount: null, maxPlayers: null, buildNote: "you choose the number of sectors" },
];

/** Will a galaxy of this size be handed to the worker instead of built while the page waits? */
export function buildIsDeferred(sectorCount: number): boolean {
  return sectorCount > INLINE_BUILD_MAX_SECTORS;
}

/** The presets' own ratio: one captain for every twenty sectors. */
export function suggestedMaxPlayers(sectorCount: number): number {
  const { min, max } = SEASON_LIMITS.maxPlayers;
  if (!Number.isFinite(sectorCount)) return min;
  return Math.min(max, Math.max(min, Math.round(sectorCount / 20)));
}

/** "Rusty Nebula — Season 1!" → "rusty-nebula-season-1": what `season.create` accepts as an id. */
export function slugFromName(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SEASON_LIMITS.id.max)
    .replace(/-+$/g, "");
  // A name with nothing usable in it (or too little) still needs an id.
  return slug.length >= SEASON_LIMITS.id.min ? slug : slug.length > 0 ? `season-${slug}` : "season-1";
}

/** A seed nobody has to invent: 16 hex characters from 8 random bytes. */
export function randomSeed(random: Uint8Array): string {
  if (random.length < 8) throw new Error("randomSeed: not enough random bytes");
  return Array.from(random.slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface SeasonFields {
  name: string;
  size: SizeChoice;
  /** Used when `size` is "custom". Text, as typed. */
  customSectors: string;
  /** Text, as typed. Empty = the size's suggestion. */
  maxPlayers: string;
  openEnded: boolean;
  /** Text, as typed. Used unless `openEnded`. */
  durationDays: string;
  /** Advanced. Empty = made from the name. */
  id: string;
  /** Advanced. Never empty: the form starts with a random one. */
  seed: string;
  pvpEnabled: boolean;
}

export function initialSeasonFields(seed: string): SeasonFields {
  return {
    name: "",
    size: "small",
    customSectors: "2000",
    maxPlayers: "",
    openEnded: true,
    durationDays: "90",
    id: "",
    seed,
    pvpEnabled: true,
  };
}

export type SeasonField = "name" | "customSectors" | "maxPlayers" | "durationDays" | "id" | "seed";
export type SeasonProblems = Partial<Record<SeasonField, string>>;

/** The number of sectors the form currently means, or null when "custom" does not hold a whole number. */
export function sectorsOf(fields: Pick<SeasonFields, "size" | "customSectors">): number | null {
  if (fields.size !== "custom") return FIRST_SEASON_PRESETS[fields.size].sectorCount;
  return wholeNumber(fields.customSectors);
}

/** The player cap the form currently means: what was typed, else the size's own. */
export function maxPlayersOf(fields: Pick<SeasonFields, "size" | "customSectors" | "maxPlayers">): number | null {
  if (fields.maxPlayers.trim() !== "") return wholeNumber(fields.maxPlayers);
  if (fields.size !== "custom") return FIRST_SEASON_PRESETS[fields.size].maxPlayers;
  const sectors = wholeNumber(fields.customSectors);
  return sectors === null ? null : suggestedMaxPlayers(sectors);
}

function wholeNumber(text: string): number | null {
  const trimmed = text.trim();
  return /^\d{1,9}$/.test(trimmed) ? Number(trimmed) : null;
}

/** The input of `season.create`. */
export interface SeasonCreateInput {
  id: string;
  name: string;
  seed: string;
  sectorCount: number;
  maxPlayers: number;
  durationDays?: number;
  pvpEnabled: boolean;
}

export type CheckedSeason = { ok: true; input: SeasonCreateInput } | { ok: false; problems: SeasonProblems };

function between(value: number | null, { min, max }: { min: number; max: number }): value is number {
  return value !== null && value >= min && value <= max;
}

export function checkSeason(fields: SeasonFields): CheckedSeason {
  const problems: SeasonProblems = {};
  const L = SEASON_LIMITS;

  const name = fields.name.trim();
  if (name.length < L.name.min || name.length > L.name.max) problems.name = `Give the galaxy a name of ${L.name.min}-${L.name.max} characters.`;

  const sectorCount = sectorsOf(fields);
  if (!between(sectorCount, L.sectorCount)) {
    problems.customSectors = `Sectors must be a whole number from ${L.sectorCount.min} to ${L.sectorCount.max.toLocaleString("en-US")}.`;
  }

  const maxPlayers = maxPlayersOf(fields);
  if (!between(maxPlayers, L.maxPlayers)) {
    problems.maxPlayers = `The player cap must be a whole number from ${L.maxPlayers.min} to ${L.maxPlayers.max.toLocaleString("en-US")}.`;
  }

  let durationDays: number | undefined;
  if (!fields.openEnded) {
    const days = wholeNumber(fields.durationDays);
    if (between(days, L.durationDays)) durationDays = days;
    else problems.durationDays = `Length must be a whole number of days from ${L.durationDays.min} to ${L.durationDays.max}, or open-ended.`;
  }

  const id = fields.id.trim() === "" ? slugFromName(name) : fields.id.trim();
  if (id.length < L.id.min || id.length > L.id.max || !L.id.pattern.test(id)) {
    problems.id = `The id must be ${L.id.min}-${L.id.max} characters: lowercase letters, digits and dashes.`;
  }

  const seed = fields.seed.trim();
  if (seed.length < L.seed.min || seed.length > L.seed.max) problems.seed = `The seed must be ${L.seed.min}-${L.seed.max} characters.`;

  if (Object.keys(problems).length > 0) return { ok: false, problems };
  return {
    ok: true,
    input: {
      id,
      name,
      seed,
      sectorCount: sectorCount as number,
      maxPlayers: maxPlayers as number,
      ...(durationDays !== undefined ? { durationDays } : {}),
      pvpEnabled: fields.pvpEnabled,
    },
  };
}
