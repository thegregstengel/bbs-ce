/**
 * Nav router — S1.3 leg 2. move / sector / scan / wormhole over the nav
 * repository. Entry-hook side effects (mines, NPC encounters, hazard damage,
 * customs) arrive with their modules and slot into movePlayer's transaction.
 */
import { csprngUniform } from "../util/rng.js";
import type { CustomsContext } from "../repos/npc.js";
import type { ShipCatalog } from "@bbs/domain";

/** Smuggling spec §4: PATROL contacts run customs when the module's config is present. */
async function customsContext(
  db: Parameters<typeof getSmugglingConfig>[0],
  galaxyId: string,
  shipCatalog: ShipCatalog,
  autoBribe: boolean
): Promise<CustomsContext> {
  const [{ contraband, config }, market] = await Promise.all([getSmugglingConfig(db, galaxyId), getMarketCatalog(db, galaxyId)]);
  return { catalog: contraband, market, config, shipCatalog, autoBribe };
}
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  CHART_PAGE_SIZE,
  chartEventInput,
  chartInput,
  chartOutput,
  router,
  moveInput,
  moveOutput,
  scanInput,
  scanOutput,
  scannerOutput,
  sectorOutput,
  warpInput,
  warpOutput,
  warpPreviewInput,
  warpPreviewOutput,
  wormholeInput,
  wormholeOutput,
} from "@bbs/contracts";
import { layersForLevel } from "@bbs/domain";
import { playerProcedure } from "./player.js";
import { getActiveEnrollment, resetTurnsIfDue, type PlayerRow } from "../repos/players.js";
import { getHazardConfig, getLimpetConfig, getMarketCatalog, getNpcTables, getOrdnanceCatalog, getShipCatalog, getSmugglingConfig, getTurnCosts } from "../repos/config.js";
import {
  NavError,
  getSectorView,
  movePlayer,
  scanSectors,
  scannerData,
  starNavSensors,
  wormholeTransit,
  warpPreview,
  warpTo,
} from "../repos/nav.js";
import { ChartCursorError, chartPage, decodeChartCursor } from "../repos/chart.js";
import { InsufficientTurnsError } from "../repos/turns.js";
import { playerStateFor } from "./player.js";
import { NavExtrasError, nameSector } from "../repos/navExtras.js";
import { getMetaSocialConfig } from "../repos/config.js";

const NAME_SECTOR_ERROR_CODES: Record<string, ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NO_MARK: "PRECONDITION_FAILED",
  NOT_HERE: "PRECONDITION_FAILED",
  ALREADY_NAMED: "CONFLICT",
  BAD_NAME: "BAD_REQUEST",
};

const NAV_ERROR_CODES: Record<NavError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  STALE_LOCATION: "CONFLICT",
  NO_ACTIVE_SHIP: "PRECONDITION_FAILED",
  NO_SUCH_SECTOR: "NOT_FOUND",
  NOT_ADJACENT: "BAD_REQUEST",
  NO_SUCH_WORMHOLE: "NOT_FOUND",
  WRONG_SECTOR: "PRECONDITION_FAILED",
  NO_DRIVE: "PRECONDITION_FAILED",
  NOT_VISITED: "PRECONDITION_FAILED",
  NO_ROUTE: "PRECONDITION_FAILED",
  ALREADY_THERE: "BAD_REQUEST",
};

function rethrow(err: unknown): never {
  if (err instanceof NavError) throw new TRPCError({ code: NAV_ERROR_CODES[err.code], message: err.message });
  // v1 parity: exhausted turns surface as CONFLICT with the reset countdown.
  if (err instanceof InsufficientTurnsError) throw new TRPCError({ code: "CONFLICT", message: err.message });
  throw err;
}

/** The enrolled player row, or the module-wide precondition error. */
async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  }
  return enrollment.player;
}

export const navRouter = router({
  move: playerProcedure
    .input(moveInput)
    .output(moveOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [catalog, tables, shipCatalog, hazardConfig, limpetConfig] = await Promise.all([
          getOrdnanceCatalog(ctx.db, player.galaxyId),
          getNpcTables(ctx.db, player.galaxyId),
          getShipCatalog(ctx.db, player.galaxyId),
          getHazardConfig(ctx.db, player.galaxyId),
          getLimpetConfig(ctx.db, player.galaxyId),
        ]);
        const result = await movePlayer(ctx.db, {
          playerId: player.id,
          fromSector: input.fromSector,
          toSector: input.toSector,
          turnCost: (await getTurnCosts(ctx.db, player.galaxyId)).costs.move,
          hazard: { config: hazardConfig, rng: csprngUniform },
          ordnance: { catalog, rng: csprngUniform },
          limpets: { config: limpetConfig },
          npc: { tables, shipCatalog, rng: csprngUniform, customs: await customsContext(ctx.db, player.galaxyId, shipCatalog, input.autoBribe ?? false) },
        });
        return {
          player: await playerStateFor(ctx.db, result.player),
          sector: await getSectorView(ctx.db, result.player),
          exploration: { firstVisit: result.firstVisit, xpAwarded: result.xpAwarded },
          hazardDamage: result.hazardDamage,
          encounter: result.encounter,
          npcEncounter: result.npcEncounter,
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Consolidated sector hydration (v1 getScreenData). Free; lazily resets turns. */
  sector: playerProcedure.output(sectorOutput).query(async ({ ctx }) => {
    const player = await resetTurnsIfDue(ctx.db, await requirePlayer(ctx.db, ctx.auth.uid));
    try {
      return { player: await playerStateFor(ctx.db, player), sector: await getSectorView(ctx.db, player) };
    } catch (err) {
      rethrow(err);
    }
  }),

  scan: playerProcedure
    .input(scanInput)
    .output(scanOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const catalog = await getOrdnanceCatalog(ctx.db, player.galaxyId);
        const result = await scanSectors(ctx.db, { playerId: player.id, radius: input.radius, catalog });
        return { player: await playerStateFor(ctx.db, result.player), radius: input.radius, sensors: result.sensors, sectors: result.sectors };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Hop-by-hop warp (or tesseract jump) to a previously visited sector. */
  warp: playerProcedure
    .input(warpInput)
    .output(warpOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [catalog, tables, shipCatalog, hazardConfig, limpetConfig] = await Promise.all([
          getOrdnanceCatalog(ctx.db, player.galaxyId),
          getNpcTables(ctx.db, player.galaxyId),
          getShipCatalog(ctx.db, player.galaxyId),
          getHazardConfig(ctx.db, player.galaxyId),
          getLimpetConfig(ctx.db, player.galaxyId),
        ]);
        const result = await warpTo(ctx.db, {
          playerId: player.id,
          toSector: input.toSector,
          ...(input.useTesseract !== undefined ? { useTesseract: input.useTesseract } : {}),
          hazard: { config: hazardConfig, rng: csprngUniform },
          ordnance: { catalog, rng: csprngUniform },
          limpets: { config: limpetConfig },
          npc: { tables, shipCatalog, rng: csprngUniform, customs: await customsContext(ctx.db, player.galaxyId, shipCatalog, input.autoBribe ?? false) },
        });
        return {
          player: await playerStateFor(ctx.db, result.player),
          sector: await getSectorView(ctx.db, result.player),
          route: result.route,
          plannedHops: result.plannedHops,
          hopsCompleted: result.hopsCompleted,
          cost: result.cost,
          refunded: result.refunded,
          interrupted: result.interrupted,
          xpAwarded: result.xpAwarded,
          hazardDamage: result.hazardDamage,
          encounter: result.encounter,
          npcEncounter: result.npcEncounter,
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Free route + cost quote. */
  warpPreview: playerProcedure
    .input(warpPreviewInput)
    .output(warpPreviewOutput)
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        return await warpPreview(ctx.db, player, input.toSector);
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Passive StarNav sweep — free, detail tier by device level × hops. */
  scanner: playerProcedure.output(scannerOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      return await scannerData(ctx.db, player);
    } catch (err) {
      rethrow(err);
    }
  }),

  /**
   * STARNAV 2002 chart (starnav-spec v1.0 §7, 3.0 E11 leg 1) — ADDITIVE beside
   * `scanner`. The captain's whole chart (sector_chart ∪ sector_visits, THEIR
   * rows only, §8 masking) in CHART_PAGE_SIZE keyset pages ordered by
   * changed-at desc / sector asc; `since` = the previous `asOf` for a diff.
   * Every call WITHOUT a cursor (first load and every `since` refresh) runs
   * the live sweep first (today's `scannerData`, same shape) so its freshly
   * resolved sectors are already in the page, then attaches it as `sweep`;
   * cursor pages omit it. `layersUnlocked` comes from the SAME effective
   * level computation the sweep uses (sensor_mastery included).
   */
  chart: playerProcedure
    .input(chartInput)
    .output(chartOutput)
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      let cursor: ReturnType<typeof decodeChartCursor> | undefined;
      try {
        cursor = input.cursor !== undefined ? decodeChartCursor(input.cursor) : undefined;
      } catch (err) {
        if (err instanceof ChartCursorError) throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
        throw err;
      }
      const since = input.since !== undefined ? new Date(input.since) : undefined;
      if (since && Number.isNaN(since.getTime())) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "`since` must be an ISO-8601 timestamp" });
      }
      try {
        // Sweep BEFORE the page: its chart writes land under this page's asOf.
        const sweep = cursor ? undefined : await scannerData(ctx.db, player);
        const [sensors, page] = await Promise.all([
          starNavSensors(ctx.db, player),
          chartPage(ctx.db, player, { since, cursor, pageSize: CHART_PAGE_SIZE }),
        ]);
        return {
          level: sensors.level,
          range: sensors.range,
          me: page.me,
          layersUnlocked: layersForLevel(sensors.level),
          sectors: page.sectors,
          nextCursor: page.nextCursor,
          asOf: page.asOf.toISOString(),
          ...(sweep ? { sweep } : {}),
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * starnav-spec §7 telemetry: chart opened (panel / full screen) or a layer
   * toggled. Does nothing but succeed — the playerProcedure middleware writes
   * the game_log row (`nav.chartEvent`, structural details only), which is the
   * whole point. Rides the default rate bucket.
   */
  chartEvent: playerProcedure
    .input(chartEventInput)
    .output(z.object({ ok: z.literal(true) }))
    .mutation(async () => ({ ok: true as const })),

  /**
   * Season insignia: spend an unspent Cartographer's Mark to name a
   * visited sector (e.g. "Sector 1832 · Vega's Folly"). Domain profanity/shape
   * gate; consumed on success; admin.sectors.clearSectorName is the revoke.
   */
  nameSector: playerProcedure
    .input(z.object({ sectorNumber: z.number().int().min(0), name: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const { profanityDenylist } = await getMetaSocialConfig(ctx.db, player.galaxyId);
        return await nameSector(ctx.db, {
          playerId: player.id,
          sectorNumber: input.sectorNumber,
          name: input.name,
          denylist: profanityDenylist,
        });
      } catch (err) {
        if (err instanceof NavExtrasError) {
          throw new TRPCError({ code: NAME_SECTOR_ERROR_CODES[err.code] ?? "BAD_REQUEST", message: err.message });
        }
        throw err;
      }
    }),

  wormhole: playerProcedure
    .input(wormholeInput)
    .output(wormholeOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const result = await wormholeTransit(ctx.db, {
          playerId: player.id,
          wormholeId: input.wormholeId,
          turnCost: (await getTurnCosts(ctx.db, player.galaxyId)).costs.wormhole,
          // Stable transits bypass mines/hazards; SCATTERED exits are forced
          // jumps and roll arrival hazards (§16). Limpets apply either way.
          hazard: { config: await getHazardConfig(ctx.db, player.galaxyId), rng: csprngUniform },
          limpets: { config: await getLimpetConfig(ctx.db, player.galaxyId) },
          // Uniform [0,1) from the CSPRNG; domain logic stays injectable for tests.
          rng: csprngUniform,
        });
        return {
          player: await playerStateFor(ctx.db, result.player),
          sector: await getSectorView(ctx.db, result.player),
          scattered: result.scattered,
          hazardDamage: result.hazardDamage,
        };
      } catch (err) {
        rethrow(err);
      }
    }),
});
