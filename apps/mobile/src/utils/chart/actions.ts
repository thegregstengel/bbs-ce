/**
 * The §6 action matrix (3.0 E11 leg 3, starnav-spec v1.0 §6) — PURE. Given
 * what the client knows about one sector, which actions apply, what each
 * costs, and why one is disabled. `SectorDetail` renders exactly this list;
 * the table test in __tests__/actions.test.ts asserts the matrix.
 *
 * | Action          | Shown when                          | Cost                               |
 * |-----------------|-------------------------------------|------------------------------------|
 * | Move            | adjacent                            | 1 turn (`TURN_COSTS.move`)         |
 * | Peek            | adjacent                            | radius-1 scan cost (free if cached)|
 * | Warp            | allowed + reachable (#584 buoy OK)  | `warpPreview.cost`                 |
 * | Tesseract       | allowed + reachable + installed     | `warpPreview.tesseractCost`        |
 * | Plan route      | reachable                           | hop count + turn cost              |
 * | Buy the visit   | unvisited + slot offered (leg 6)    | intel price — renders nothing yet  |
 * | Scan around me  | own sector                          | per-ring cost, radius 1–3          |
 * | Beacon          | own sector                          | one beacon from the hold           |
 * | Wormhole        | wormhole in own sector              | 1 turn (`TURN_COSTS.wormhole`)     |
 * | Clear ordnance  | own sector, hostile stacks here     | server `attackPreview.turnCost`    |
 * | ★ / tag / note  | always                              | free                               |
 */
import { scanTurnCost, TURN_COSTS } from '@bbs/domain';

export type SectorActionKind = 'move' | 'peek' | 'warp' | 'tesseract' | 'plan' | 'buyVisit' | 'scan' | 'beacon' | 'wormhole' | 'ordnance' | 'note';

export type ScanRadius = 1 | 2 | 3;
export const SCAN_RADII: ReadonlyArray<ScanRadius> = [1, 2, 3];

/** The slice of `nav.warpPreview` the matrix reads (the sheet fetches it on open). */
export interface WarpQuote {
  reachable: boolean;
  visited: boolean;
  /** #584: visited OR corp planet buoy. Absent on older servers → treat as visited. */
  allowed?: boolean;
  /** Hops after the current sector, destination last. */
  distance: number;
  cost: number | null;
  tesseractCost: number | null;
  canAfford: boolean;
  tesseractCanAfford: boolean;
  /** #501: unvisited hops are null — drawn as dashes, printed as "?". */
  routeMasked: ReadonlyArray<number | null>;
}

/**
 * Leg 6 (targeted intel, §9 Q1a) fills this; until then nobody passes it and
 * the sheet renders nothing for the action even when it is emitted.
 */
export interface BuyVisitSlot {
  /** Intel price in credits (the port archetype's intel price). */
  price: number;
  /** Docked where intel is sold. */
  available: boolean;
}

export interface SectorActionCtx {
  target: number;
  /** The captain's current sector. */
  here: number;
  /** `target` is a direct link out of `here`. */
  adjacent: boolean;
  /** Chart / visit knowledge; a loaded quote's `visited` wins. */
  visited: boolean;
  /** `nav.warpPreview` for the target: null = not asked / failed, 'loading' = in flight. */
  quote: WarpQuote | null | 'loading';
  warpInstalled: boolean;
  tesseractInstalled: boolean;
  turns: number;
  connected: boolean;
  /** A radius-1 scan from `here` is cached — the peek is free. */
  peekCached: boolean;
  /** Wormholes in the captain's sector (only read when target === here). */
  wormholes: ReadonlyArray<{ id: string; name: string; destination?: string | null; stability?: string }>;
  /** Navigation beacons in the hold; null = unknown (offered, the server decides). */
  beaconsAboard: number | null;
  buyVisit?: BuyVisitSlot;
  /**
   * Leg 4: hostile ordnance in the captain's own sector (`ordnance.attackPreview`
   * — the SERVER's odds and cost; the retired Bridge deployables modal held
   * this action). Null / 0 units = nothing to clear.
   */
  hostileOrdnance?: { units: number; turnCost: number; canAttack: boolean; blockedReason: string | null } | null;
}

export interface ScanChoice {
  radius: ScanRadius;
  turns: number;
  disabled: string | null;
}

export interface SectorAction {
  kind: SectorActionKind;
  /** Stable React key (wormholes repeat the kind). */
  key: string;
  label: string;
  /** What the button shows beside the label: "1 turn", "free", "3 hops · 4 turns". */
  cost: string;
  /** Turn cost when the action spends turns (scan: the smallest ring). */
  turns: number | null;
  /** Why the action cannot run right now; null = enabled. */
  disabled: string | null;
  /** scan: the radius picker, rings 1–3 with their per-ring cost. */
  radii?: ReadonlyArray<ScanChoice>;
  wormholeId?: string;
  /** buyVisit: the intel price. */
  credits?: number;
}

export function turnsLabel(n: number): string {
  return `${n} turn${n === 1 ? '' : 's'}`;
}

export function hopsLabel(n: number): string {
  return `${n} hop${n === 1 ? '' : 's'}`;
}

/** The §6 matrix. Order is the render order (travel first, bookkeeping last). */
export function sectorActions(ctx: SectorActionCtx): SectorAction[] {
  const out: SectorAction[] = [];
  const offline = ctx.connected ? null : 'Offline';
  const needTurns = (n: number): string | null => offline ?? (ctx.turns < n ? 'Not enough turns' : null);
  const isHere = ctx.target === ctx.here;
  const quote = ctx.quote === 'loading' ? null : ctx.quote;
  const quoting = ctx.quote === 'loading';
  const visited = quote ? quote.visited : ctx.visited;
  // #584: preview.allowed = visited OR corp planet buoy. Fall back to visited
  // for older servers / quotes that omit the field.
  const warpable = quote ? (quote.allowed ?? quote.visited) : ctx.visited;
  const reachable = !isHere && !!quote?.reachable;

  if (!isHere && ctx.adjacent) {
    out.push({ kind: 'move', key: 'move', label: 'Move', cost: turnsLabel(TURN_COSTS.move), turns: TURN_COSTS.move, disabled: needTurns(TURN_COSTS.move) });
    const peekTurns = scanTurnCost(1);
    out.push({
      kind: 'peek',
      key: 'peek',
      label: 'Peek',
      cost: ctx.peekCached ? 'free' : turnsLabel(peekTurns),
      turns: ctx.peekCached ? 0 : peekTurns,
      disabled: ctx.peekCached ? offline : needTurns(peekTurns),
    });
  }

  if (!isHere && warpable && (reachable || quoting)) {
    if (ctx.warpInstalled || !ctx.tesseractInstalled) {
      const cost = quote?.cost ?? null;
      out.push({
        kind: 'warp',
        key: 'warp',
        label: 'Warp',
        cost: quoting ? '…' : cost != null ? turnsLabel(cost) : '—',
        turns: cost,
        disabled: quoting
          ? 'Plotting…'
          : !ctx.warpInstalled
            ? 'No warp drive installed'
            : offline ?? (quote && !quote.canAfford ? 'Not enough turns' : null),
      });
    }
    if (ctx.tesseractInstalled) {
      const cost = quote?.tesseractCost ?? TURN_COSTS.tesseract;
      out.push({
        kind: 'tesseract',
        key: 'tesseract',
        label: 'Tesseract jump',
        cost: turnsLabel(cost),
        turns: cost,
        disabled: quoting ? 'Plotting…' : offline ?? (quote && !quote.tesseractCanAfford ? 'Not enough turns' : null),
      });
    }
  }

  if (!isHere && (reachable || quoting)) {
    out.push({
      kind: 'plan',
      key: 'plan',
      label: 'Plan route',
      cost: quoting ? '…' : quote ? `${hopsLabel(quote.distance)}${quote.cost != null ? ` · ${turnsLabel(quote.cost)}` : ''}` : '—',
      turns: quote?.cost ?? null,
      disabled: quoting ? 'Plotting…' : null,
    });
  }

  if (!isHere && !visited && ctx.buyVisit) {
    out.push({
      kind: 'buyVisit',
      key: 'buyVisit',
      label: 'Buy the visit',
      cost: `${ctx.buyVisit.price.toLocaleString()} cr`,
      turns: null,
      credits: ctx.buyVisit.price,
      disabled: offline ?? (ctx.buyVisit.available ? null : 'Dock where intel is sold'),
    });
  }

  if (isHere) {
    const radii = SCAN_RADII.map((radius) => {
      const turns = scanTurnCost(radius);
      return { radius, turns, disabled: needTurns(turns) };
    });
    out.push({
      kind: 'scan',
      key: 'scan',
      label: 'Scan around me',
      cost: `${turnsLabel(scanTurnCost(1))} per ring`,
      turns: radii[0]!.turns,
      disabled: radii.every((r) => r.disabled) ? radii[0]!.disabled : null,
      radii,
    });
    out.push({
      kind: 'beacon',
      key: 'beacon',
      label: 'Deploy beacon',
      cost: '1 beacon',
      turns: null,
      disabled: offline ?? (ctx.beaconsAboard === 0 ? 'No beacons aboard — buy at a Starport' : null),
    });
    for (const w of ctx.wormholes) {
      out.push({
        kind: 'wormhole',
        key: `wormhole:${w.id}`,
        label: `Transit ${w.name}`,
        cost: turnsLabel(TURN_COSTS.wormhole),
        turns: TURN_COSTS.wormhole,
        disabled: needTurns(TURN_COSTS.wormhole),
        wormholeId: w.id,
      });
    }
    const ord = ctx.hostileOrdnance;
    if (ord && ord.units > 0) {
      out.push({
        kind: 'ordnance',
        key: 'ordnance',
        label: 'Clear hostile ordnance',
        cost: turnsLabel(ord.turnCost),
        turns: ord.turnCost,
        disabled: !ord.canAttack ? ord.blockedReason ?? 'Cannot attack' : needTurns(ord.turnCost),
      });
    }
  }

  out.push({ kind: 'note', key: 'note', label: '★ / tag / note', cost: 'free', turns: 0, disabled: offline });
  return out;
}
