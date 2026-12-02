/** Events engine lives in @bbs/jobs (the worker schedules daily generation). Re-exported. */
export {
  EventError,
  activateEventItem,
  claimEvent,
  generateDailyEvents,
  listEvents,
  runEventLifecycle,
  seedSeasonEvents,
  setEquippedItem,
} from "@bbs/jobs";

import {
  ConfigError,
  dispatchEventAction as engineDispatch,
  dispatchGoalAction,
  getGoalsCatalog,
} from "@bbs/jobs";
import type { ActionData, ActionType } from "@bbs/domain";
import type { PlayerRow } from "./players.js";

type Tx = Parameters<typeof engineDispatch>[0];

/**
 * One action stream, two consumers (missions spec §4): every dispatched
 * action advances event objectives AND goal ladders. The 8 acting repos
 * call THIS wrapper — goals need zero per-site wiring. Goal failures are
 * swallowed like a config hiccup must be: the action itself already
 * committed its own effects.
 */
export async function dispatchEventAction(
  tx: Tx,
  player: PlayerRow,
  actionType: ActionType,
  data: ActionData,
  now = new Date()
): Promise<void> {
  await engineDispatch(tx, player, actionType, data, now);
  try {
    const catalog = await getGoalsCatalog(tx as never, player.galaxyId, now);
    await dispatchGoalAction(tx, player, catalog, actionType, data);
  } catch (err) {
    // A BAD GOALS CONFIG (ConfigError before any write) must not break
    // gameplay. A real DB error inside the tx poisons it anyway — rethrow
    // so the action fails loudly and atomically.
    if (!(err instanceof ConfigError)) throw err;
  }
}
