/**
 * useNavActions (3.0 E11 leg 3, starnav-spec v1.0 §6) — the ONE copy of the
 * nav write paths the panels and the SectorDetail sheet share. Each wraps the
 * services/actions seam call with its cut-scene and toasts; the caller owns
 * its local state (inputs, previews) and what to refresh afterwards.
 *
 *   executeWarp     → nav.warp        (WarpPanel Execute + SectorDetail Warp/Tesseract)
 *   transitWormhole → nav.wormhole    (WormholesPanel + SectorDetail Transit)
 *   deployBeacon    → navExtras.deployBeacon (Bridge beacons + SectorDetail Beacon)
 *   saveNote        → navExtras.setNote (SectorPanel + SectorDetail ★ / tag / note)
 *   scan            → nav.scan        (Bridge scan + SectorDetail Scan around me / Peek)
 *   buyVisit        → portServices.buyIntel({ sector }) (SectorDetail "Buy the visit", leg 6)
 *
 * Move stays NavScreen's `handleMove` (it owns the encounter lock and the
 * encounter modals); SectorDetail calls it through a prop.
 */
import { useCallback } from 'react';
import { INTEL_ALREADY_CHARTED_GAME_CODE } from '@bbs/contracts/schemas';
import { navDeployBeacon, navScan, navSetSectorNote, navUseWormhole, navWarp, portBuyVisit } from '../../services/actions';
import { useCutscene } from '../contexts/CutsceneContext';
import { useToast } from '../contexts/ToastContext';

/** `navExtras.setNote` soft limit (§8): 60 saves / 10 min. The server names the wait. */
export const NOTE_RATE_LIMITED = 'NOTE_RATE_LIMITED';

/** "45 s" · "3 min" — the wait in the rate-limit toast. */
export function formatRetryAfter(seconds: number | null | undefined): string {
  const s = Math.max(1, Math.ceil(Number(seconds) || 0));
  if (s < 60) return `${s} s`;
  return `${Math.ceil(s / 60)} min`;
}

/** §7: where a warp was started — the chart (SectorDetail) or the legacy panels. */
export type WarpSource = 'chart' | 'legacy';

export interface WormholeRef {
  id: string;
  name: string;
  stability?: string;
  destination?: string | null;
}

export interface NotePatch {
  favorite?: boolean;
  note?: string;
  tag?: string;
}

export interface ScanResult {
  radius: number;
  sensors: { level: number; detectionLevel: number; deployablesVisible: boolean; hint: string | null } | null;
  results: any[];
}

export function useNavActions() {
  const { toast, confirm } = useToast();
  const { playCutscene } = useCutscene();

  /** Warp (or tesseract-jump) to a sector; returns the response data, or null after toasting a failure. */
  const executeWarp = useCallback(
    async (destinationSectorId: string, tesseract = false, source: WarpSource = 'legacy'): Promise<any | null> => {
      try {
        // Travel cut scene (issue #827): the warp scene masks the navWarp call —
        // dismisses at max(minDuration, settle); rejections rethrow into this catch.
        // The call promise is captured so the response is consumed exactly once.
        // `source` = §7 telemetry: 'chart' from SectorDetail, 'legacy' from WarpPanel.
        const warpCall = navWarp({ destinationSectorId, useTesseract: tesseract, source });
        await playCutscene('warp', {
          captionCtx: { dest: destinationSectorId.split('-').pop() || destinationSectorId },
          awaitFn: () => warpCall,
        });
        const response = await warpCall;
        if (!response.ok) {
          toast.error('Warp Failed', response.message || 'Unable to warp to sector');
          return null;
        }
        const { distance, turnCost, interrupted, hopsCompleted, totalHops, npcEncounter } = response.data;
        let alertMessage = tesseract
          ? `Tesseract jump complete — instant arrival (${turnCost} turns).`
          : interrupted
            ? `Warp interrupted after ${hopsCompleted}/${totalHops} hops!`
            : `Warp complete! Traveled ${distance} sectors (${turnCost} turns).`;
        const forcedCombat = (response.data as any).npcCombatResult;
        if (forcedCombat && npcEncounter) alertMessage += ` Ambushed by ${npcEncounter.name}!`;
        else if (npcEncounter) alertMessage += ` NPC Encounter: ${npcEncounter.name}`;
        if (interrupted) toast.warning('Warp Interrupted', alertMessage);
        else toast.success(tesseract ? 'Tesseract Jump' : 'Warp Complete', alertMessage);
        return response.data;
      } catch (err) {
        console.error('Warp error:', err);
        toast.error('Warp Failed', 'Unable to warp to sector');
        return null;
      }
    },
    [playCutscene, toast],
  );

  /** Confirm + transit a wormhole; `onTransited` fires after a successful transit. */
  const transitWormhole = useCallback(
    (wormhole: WormholeRef, onTransited: () => void) => {
      const warning = wormhole.stability === 'unstable'
        ? '\n\n⚠️ This wormhole is UNSTABLE — 20% chance of being scattered to a random sector!'
        : '';
      confirm({
        title: wormhole.name,
        message: `Transit through this wormhole?\n\nDestination: ${wormhole.destination ? `Sector ${wormhole.destination}` : 'Unknown'}\nCost: 1 turn${warning}`,
        confirmText: 'Transit',
        onConfirm: async () => {
          try {
            // Travel cut scene (issue #827): mask the transit call. The unstable-
            // scatter outcome keeps the same scene (variant tunnel art is #826).
            const transitCall = navUseWormhole({ wormholeId: wormhole.id });
            await playCutscene('wormhole', { awaitFn: () => transitCall });
            const response = await transitCall;
            if (response.ok) {
              toast.success('Wormhole Transit', response.data?.message || 'Transit complete!');
              onTransited();
              // Unstable scatter outcome (#826): short follow-up scene. Non-fatal.
              if (response.data?.isRandomized) await playCutscene('wormhole-unstable');
            } else {
              toast.error('Transit Failed', response.message || 'Unable to use wormhole.');
            }
          } catch {
            toast.error('Transit Failed', 'Unable to use wormhole. Please try again.');
          }
        },
      });
    },
    [confirm, playCutscene, toast],
  );

  /** Deploy a beacon in the current sector (consumes one from the hold). True on success. */
  const deployBeacon = useCallback(
    async (sectorId: string | null | undefined, name: string): Promise<boolean> => {
      const trimmed = name.trim();
      if (!trimmed) {
        toast.error('Error', 'Beacon name is required');
        return false;
      }
      if (!sectorId) {
        toast.error('Error', 'Unable to determine current sector');
        return false;
      }
      try {
        const res = await navDeployBeacon({ sectorId, name: trimmed });
        // res.ok is callable-transport success; the backend success flag is res.data.ok.
        // Checking res.ok alone showed a "deployed" toast even on backend failures (#872).
        if (res.data?.ok) {
          toast.success('Beacon Deployed', `Beacon "${trimmed}" deployed in current sector.`);
          return true;
        }
        toast.error('Error', res.data?.message || res.message || 'Failed to deploy beacon');
        return false;
      } catch {
        toast.error('Error', 'Failed to deploy beacon');
        return false;
      }
    },
    [toast],
  );

  /**
   * ★ / tag / note for ANY sector. The §8 soft limit answers CONFLICT +
   * NOTE_RATE_LIMITED with `details.retryAfterSeconds` — a friendly wait,
   * not an error wall. True on success.
   */
  const saveNote = useCallback(
    async (sectorId: string, patch: NotePatch): Promise<boolean> => {
      try {
        const res = await navSetSectorNote({ sectorId, ...patch });
        if (res?.ok) return true;
        if (res?.code === NOTE_RATE_LIMITED) {
          toast.info('Logbook full for now', `You've saved a lot of notes in the last few minutes — try again in ${formatRetryAfter(res.details?.retryAfterSeconds)}.`);
        } else {
          toast.error('Sector note', res?.message || 'Failed to save');
        }
        return false;
      } catch (err: any) {
        toast.error('Sector note', err?.message || 'Failed to save');
        return false;
      }
    },
    [toast],
  );

  /** Active radius scan from the current sector (spends turns). Null after toasting a failure. */
  const scan = useCallback(
    async (originSectorId: string, radius: 1 | 2 | 3, opts: { quiet?: boolean } = {}): Promise<ScanResult | null> => {
      try {
        const response = await navScan({ originSectorId, radius });
        if (!response.ok) {
          toast.error('Scan Failed', response.message || 'Unable to scan sector');
          return null;
        }
        const results = response.data.results || [];
        if (!opts.quiet) {
          toast.success('Scan Complete', `Found ${results.length} sector${results.length !== 1 ? 's' : ''} within radius ${response.data.radius}.`);
        }
        return { radius: response.data.radius, sensors: response.data.sensors ?? null, results };
      } catch (err) {
        console.error('Scan error:', err);
        toast.error('Error', 'Failed to scan sector');
        return null;
      }
    },
    [toast],
  );

  /**
   * "Buy the visit" (§9 Q1a): targeted intel for one unvisited sector at the
   * intel price, after a confirm. ALREADY_CHARTED is a friendly info toast, not
   * an error wall. `onBought` fires after a successful buy (the caller
   * refreshes the chart + wallet); ALREADY_CHARTED also refreshes (the chart
   * was stale).
   */
  const buyVisit = useCallback(
    (sector: number, price: number, onDone: (bought: boolean) => void) => {
      confirm({
        title: `Buy the visit — Sector ${sector}`,
        message: `Pay ${price.toLocaleString()} cr for this sector's intel? It is charted as visited — you can warp there — and its ports, planets and landmarks are drawn on your chart. No exploration XP: you paid, you didn't fly.`,
        confirmText: `Buy · ${price.toLocaleString()} cr`,
        onConfirm: async () => {
          try {
            const res = await portBuyVisit({ sector });
            if (res?.ok) {
              toast.success(`Sector ${sector} charted`, 'Bought from the intel desk — it is on your chart now.');
              onDone(true);
            } else if (res?.code === INTEL_ALREADY_CHARTED_GAME_CODE) {
              toast.info('Already charted', `You've already visited sector ${sector} — warp there instead.`);
              onDone(false);
            } else {
              toast.error('Intel', res?.message || 'Unable to buy that sector');
            }
          } catch (err: any) {
            toast.error('Intel', err?.message || 'Unable to buy that sector');
          }
        },
      });
    },
    [confirm, toast],
  );

  return { executeWarp, transitWormhole, deployBeacon, saveNote, scan, buyVisit };
}
