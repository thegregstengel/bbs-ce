/**
 * The in-the-moment mine report — a dependency-free module for the same
 * reason `eventDescriptions.ts` is one: it must be testable under node
 * without dragging React Native (and its Flow-typed sources) in.
 *
 * A real player walked into another captain's minefield, lost their ship,
 * and reported "I hit a hazard" — because the seam folded mine damage into
 * hazardEffects and the toast was titled "Hazard Damage". They then had to
 * ask, an hour later, whether they had actually been destroyed: nothing on
 * either nav path read `shipDestroyed`. A mine is a WEAPON someone placed —
 * it has an owner, it can kill you, and it says so here.
 *
 * The FEED entry read afterwards is a different renderer (describeEvent).
 */
export function formatMineHit(report: any): { title: string; body: string; destroyed: boolean } | null {
  if (!report || (report.mineDamage ?? 0) <= 0) return null;
  const n = report.minesTriggered ?? 0;
  const layer = typeof report.ownerHandle === 'string' && report.ownerHandle ? report.ownerHandle : null;
  const destroyed = report.shipDestroyed === true;
  const what = n > 0 ? `${n} mine${n === 1 ? '' : 's'}` : 'a minefield';
  const who = layer ? `, laid by ${layer}` : '';
  if (destroyed) {
    return {
      title: 'Ship Destroyed',
      // Say all three losses. The player is about to find themselves in a
      // different sector in a different hull with an empty tank, and until
      // now nothing connected that to what just happened.
      body: `You hit ${what}${who} — ${report.mineDamage} damage destroyed your ship. You escaped by pod to Sector 0 in a new starter hull. Your cargo and remaining turns are lost; the turn tank refills at the next reset.`,
      destroyed: true,
    };
  }
  const hull = (report.hullDamage ?? 0) > 0 ? `, ${report.hullDamage} to the hull` : '';
  if (report.survivalFloor === true) {
    // #370 new-player floor: the hit would have killed this hull. Say so —
    // and that the next one will, so the captain heads for a port.
    return {
      title: 'Barely Alive',
      body: `You hit ${what}${who} — ${report.mineDamage} damage. Your hull is holding at 1: one more hit destroys the ship. Get to a port for repairs.`,
      destroyed: false,
    };
  }
  return { title: 'Mines!', body: `You hit ${what}${who} — ${report.mineDamage} damage${hull}.`, destroyed: false };
}

