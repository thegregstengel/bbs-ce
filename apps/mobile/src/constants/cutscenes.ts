import { ImageSourcePropType } from 'react-native';

/**
 * Cut-scene overlay registry (spec: docs/specs/cutscene-overlay-system--v1.1--2026-06-13.md)
 *
 * Adding a scene = add image + add a registry entry here + call
 * `playCutscene(key)` from the hook point. No other changes needed.
 */

export type CutsceneAnimation = 'fade' | 'zoom' | 'pan-horizontal';

export interface CutsceneScene {
  /** Full-screen pixel-art background (2:3 portrait, dark-navy/teal palette) */
  image: ImageSourcePropType;
  /** Per-variant image override; resolved by captionCtx.variant, falls back to `image` */
  images?: Record<string, ImageSourcePropType>;
  /** Static caption, or a builder fed from playCutscene's `captionCtx` */
  caption?: string | ((ctx: Record<string, string>) => string);
  animation: CutsceneAnimation;
  /** Display-time floor; latency-masking scenes may run longer (until awaitFn settles) */
  minDurationMs: number;
  /** Tap-to-skip. If a masked call is still pending, tap shows a spinner instead */
  skippable: boolean;
}

export const CUTSCENES = {
  /** Starport tab activation — masks starportGetScreenData() */
  'dock-starport': {
    image: require('../../assets/cutscenes/federation-starport.webp'),
    caption: (ctx: Record<string, string>) => `Docking at ${ctx.name || 'starport'}…`,
    animation: 'zoom',
    minDurationMs: 1600,
    skippable: true,
  },
  /** Pirate/Federation/NPC encounter — fixed-duration alert before the modal mounts */
  'encounter-alert': {
    image: require('../../assets/cutscenes/battlestation.webp'),
    caption: 'ALERT — ship on intercept course',
    animation: 'fade',
    minDurationMs: 1200,
    skippable: true,
  },
  /** Planet tab activation — masks planetGetInfo(). Placeholder art until descent scene exists */
  'planet-landing': {
    image: require('../../assets/cutscenes/planet-entry.webp'),
    caption: (ctx: Record<string, string>) => `Landing on ${ctx.name || 'planet'}…`,
    animation: 'zoom',
    minDurationMs: 1600,
    skippable: true,
  },
  /** Port store entry — per-store interior art resolved via captionCtx.variant (PortServiceMode) */
  'enter-store': {
    image: require('../../assets/backgrounds/space-port.webp'),
    images: {
      trading: require('../../assets/cutscenes/trade-depot.webp'),
      banking: require('../../assets/cutscenes/bank.webp'),
      shipServices: require('../../assets/cutscenes/shipyard.webp'),
      intel: require('../../assets/cutscenes/tech-hub.webp'),
      tavern: require('../../assets/cutscenes/tavern.webp'),
      blackmarket: require('../../assets/cutscenes/blackmarket.webp'),
    },
    animation: 'zoom',
    minDurationMs: 700,
    skippable: true,
  },
  // --- Travel scenes (issue #827) — latency-masking: scene stays up until the
  // masked nav call settles (max(minDurationMs, settle)). All three use
  // placeholder art until the dedicated travel images land (#826): warp
  // starfield streak, wormhole tunnel (+unstable-scatter variant), black hole.
  /** Warp jump (WarpPanel + NavScreen beacon warp) — masks navWarp() */
  warp: {
    image: require('../../assets/cutscenes/warp.webp'),
    caption: (ctx: Record<string, string>) => `Warping to Sector ${ctx.dest || '?'}…`,
    animation: 'pan-horizontal',
    minDurationMs: 1200,
    skippable: true,
  },
  /** Wormhole transit — masks navUseWormhole(). Unstable-scatter variant image is #826 work */
  wormhole: {
    image: require('../../assets/cutscenes/wormhole.webp'),
    caption: 'Entering wormhole…',
    animation: 'zoom',
    minDurationMs: 1500,
    skippable: true,
  },
  /** Wormhole transit went unstable — short follow-up after a randomized exit */
  'wormhole-unstable': {
    image: require('../../assets/cutscenes/wormhole-unstable.webp'),
    caption: 'Unstable wormhole — scattered off course!',
    animation: 'zoom',
    minDurationMs: 1300,
    skippable: true,
  },
  /** Black hole jump — masks landmarkInteract() (blackhole branch) */
  blackhole: {
    image: require('../../assets/cutscenes/blackhole.webp'),
    caption: 'Crossing the event horizon…',
    animation: 'zoom',
    minDurationMs: 2000,
    skippable: true,
  },
  // --- Milestone scenes (issue #828) — instant moments: ≤1s, skippable, no awaitFn ---
  /** Mission accepted at a mission board */
  'mission-accept': {
    image: require('../../assets/cutscenes/contract-office.webp'),
    caption: 'Contract accepted',
    animation: 'fade',
    minDurationMs: 900,
    skippable: true,
  },
  /** Mission completed (server-driven, surfaced via missionNotifications) */
  'mission-complete': {
    image: require('../../assets/cutscenes/contract-office.webp'),
    caption: 'Contract complete',
    animation: 'zoom',
    minDurationMs: 1000,
    skippable: true,
  },
  /** First visit to the corp hub (Comms › Corp) each session */
  'corp-enter': {
    image: require('../../assets/cutscenes/corp.webp'),
    caption: 'Corporate uplink established',
    animation: 'fade',
    minDurationMs: 900,
    skippable: true,
  },
  /** New ship purchased at a starport/port shipyard */
  'ship-purchase': {
    image: require('../../assets/cutscenes/ship-sales.webp'),
    caption: (ctx: Record<string, string>) =>
      ctx.name ? `${ctx.name} — welcome aboard` : 'New ship acquired',
    animation: 'zoom',
    minDurationMs: 1000,
    skippable: true,
  },
  /** Combat won — placeholder art until dedicated victory scene exists */
  'combat-victory': {
    image: require('../../assets/cutscenes/combat-victory.webp'),
    caption: 'Victory',
    animation: 'zoom',
    minDurationMs: 1000,
    skippable: true,
  },
  /** Combat lost (ship survived) — placeholder art */
  'combat-defeat': {
    image: require('../../assets/cutscenes/combat-loss.webp'),
    caption: 'Defeated',
    animation: 'fade',
    minDurationMs: 1000,
    skippable: true,
  },
  /**
   * Player's own ship destroyed (#895, Epic #877). Reuses the combat-victory
   * explosion art for the destruction blast. Caption reflects the escape-pod
   * respawn loop, not the old auto-repair model.
   */
  'ship-destroyed': {
    image: require('../../assets/cutscenes/combat-victory.webp'),
    caption: 'Ship destroyed — escape pod ejected to safe harbor',
    animation: 'fade',
    minDurationMs: 1400,
    skippable: true,
  },
  /** Player level increased (Firestore snapshot in PlayerProfileContext) */
  'level-up': {
    image: require('../../assets/cutscenes/level-up.webp'),
    caption: (ctx: Record<string, string>) => `Rank up — Level ${ctx.level || '?'}`,
    animation: 'zoom',
    minDurationMs: 1000,
    skippable: true,
  },
  /** Season ended — plays before the SeasonEndedRecapModal mounts */
  'season-end': {
    image: require('../../assets/cutscenes/season-end.webp'),
    caption: 'The galaxy collapses…',
    animation: 'pan-horizontal',
    minDurationMs: 1000,
    skippable: true,
  },
  /** New season started — plays once when an in-session galaxy transition is observed */
  'season-start': {
    image: require('../../assets/cutscenes/new-season.webp'),
    caption: 'A new galaxy is born',
    animation: 'pan-horizontal',
    minDurationMs: 1600,
    skippable: true,
  },
} as const satisfies Record<string, CutsceneScene>;

export type CutsceneKey = keyof typeof CUTSCENES;
