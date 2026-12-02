/**
 * describeEvent — THE single pg-event → player-readable-text mapping.
 *
 * Lives in its own dependency-free module (extracted from screenData.ts,
 * which re-exports it for all existing importers) so the guardrail test can
 * import it under node without dragging in firebase/react-native. Every type
 * in FEED_EVENT_TYPES and RECAP_EVENT_TYPES (@bbs/domain, re-exported by
 * @bbs/contracts) MUST have a case here — the guardrail test
 * (__tests__/eventDescriptions.test.ts) fails the build otherwise.
 *
 * Old outbox rows carry thin payloads: every case must render something
 * sensible from `{}` (?? fallbacks throughout). Display only — never matched.
 *
 * The one import is @bbs/domain — and it must NOT be @bbs/contracts, even
 * though contracts re-exports the same symbol. Contracts calls
 * `initTRPC…create()` at MODULE SCOPE, so importing a runtime value from it
 * drags @trpc/server into the browser bundle and throws "You're trying to
 * use @trpc/server in a non-server environment" during app bootstrap.
 * Type-only imports from contracts stay fine (they are erased); a VALUE
 * import is what crosses the line. @bbs/domain is pure by guardrail — no
 * I/O, no clocks, no tRPC — so the severity table stays one copy and the
 * client can still read it.
 */
import { feedSeverityFor } from "@bbs/domain";

const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
const cr = (v: unknown): string => (typeof v === "number" ? v.toLocaleString() : "?");

/** "the Federation" / "the Syndicate" — arrest + registry copy. */
const factionLabel = (v: unknown): string => (v === "federation" ? "Federation" : "Syndicate");

/** Corp banner label — "Federation" / "Pirate" / "Independent". */
const bannerLabel = (v: unknown): string => {
  const a = String(v ?? "independent");
  return a.charAt(0).toUpperCase() + a.slice(1);
};

export function describeEvent(eventType: string, payload: unknown): string {
  const p = (payload ?? {}) as Record<string, unknown>;
  switch (eventType) {
    case "PlayerJoined":
      return `${p.handle ?? "A captain"} has joined the galaxy`;
    // Hidden planet locations (#338): the server sends a sector only to
    // viewers entitled to it (owner, corp, anyone who has found the sector).
    // Absent = the location is a secret — never render "sector ?".
    case "PlanetClaimed":
      return `${p.handle ?? "A captain"} claimed ${p.planetName ?? "a planet"}${
        p.sectorNumber != null ? ` in sector ${p.sectorNumber}` : ""
      }`;
    case "PlanetCaptured":
      return `${p.capturedByHandle ?? "A captain"} captured ${p.planetName ?? "a planet"}${
        p.sectorNumber != null ? ` in sector ${p.sectorNumber}` : ""
      }${p.fromHandle ? ` from ${p.fromHandle}` : ""}`;
    case "PortCaptured":
      return `${p.corpName ?? "A corporation"} captured ${p.portName ?? "a port"}${
        p.sectorNumber != null ? ` in sector ${p.sectorNumber}` : ""
      }${p.capturedByHandle ? ` — ${p.capturedByHandle} led the assault` : ""}`;
    case "PortReverted":
      return `${p.portName ?? "A port"}${
        p.sectorNumber != null ? ` in sector ${p.sectorNumber}` : ""
      } has shaken off its occupiers${p.reason === "corp_dissolved" ? " — the holding corporation is no more" : ""}`;
    case "SeasonEnded": {
      const champion = (p.standings as Array<{ handle?: string }> | undefined)?.[0]?.handle;
      return `The season has ended${champion ? ` — ${champion} stands champion of the galaxy!` : ""}`;
    }
    case "SeasonAwardsGranted": {
      if (typeof p.headline === "string" && p.headline.length > 0) return `🏆 ${p.headline}`;
      const first = (p.winners as Array<{ handle?: string; label?: string }> | undefined)?.[0];
      return first?.handle
        ? `🏆 Season honors bestowed — ${first.handle} takes ${first.label ?? "top honors"}`
        : "🏆 Season honors have been bestowed across the galaxy";
    }
    case "ContrabandSeized": {
      const units = num(p.seizedUnits);
      const fine = num(p.fine);
      return `Customs seized ${units != null ? `${units} unit${units === 1 ? "" : "s"} of` : "your"} contraband${
        fine != null && fine > 0 ? ` — fined ${fine.toLocaleString()} cr` : ""
      }`;
    }
    case "TradingPostRobbed":
      return `${p.robberHandle ?? "A criminal"} robbed the trading post on ${p.planetName ?? "your planet"}${
        num(p.loot) != null ? ` — ${cr(p.loot)} cr stolen from the till` : "!"
      }`;
    case "LandmarkDepleted":
      return `${(p as { name?: string }).name ?? "A landmark"} has been picked clean`;
    case "NamedNpcSighted":
      return `${p.name ?? "A notorious captain"}${p.title ? `, ${p.title},` : ""} was sighted near sector ${p.nearSector ?? "?"}`;
    case "PlayerCommissioned":
      // Epic hull granted by an epic goal claim — the galaxy hears about it.
      return `${p.handle ?? "A captain"} has been commissioned: ${p.shipName ?? "an epic hull"}`;
    case "NamedNpcDefeated":
      return `${p.killerHandle ?? "A captain"} defeated ${p.name ?? "a notorious captain"}${p.title ? `, ${p.title}` : ""}${
        typeof p.bounty === "number" && p.bounty > 0 ? ` — ${p.bounty.toLocaleString()} credit bounty claimed!` : "!"
      }`;
    case "NamedNpcRobbed":
      return `${p.robberHandle ?? "A captain"} shook down ${p.name ?? "a merchant prince"}${p.title ? `, ${p.title}` : ""}${
        p.yielded ? " — handed over without a shot" : " — and had to fight for it"
      }${typeof p.lootCredits === "number" && p.lootCredits > 0 ? ` (${cr(p.lootCredits)} cr)` : ""}`;
    case "MercsDeserted":
      return p.reason === "dismissed"
        ? "You dismissed your retinue — they keep what they were paid."
        : p.reason === "expired"
          ? "Your retinue's contract ran out. Re-hire at any tavern."
          : p.reason === "defeat"
            ? "Your retinue broke contract after the defeat — mercenaries follow winners."
            : `Your retinue walked: you could not make the ${cr(p.wage)} cr wage payment.`;
    case "PlayerArrestedAtDock":
      return `${p.handle ?? "A captain"} was arrested docking in sector ${p.sectorNumber ?? "?"} — ${cr(
        p.amount
      )} cr seized by the ${factionLabel(p.faction)}`;
    case "HonoredArrival":
      // Season insignia fanfare (honored_arrival): the starport announces you.
      return `${p.handle ?? "A captain"}${p.epithet ? `, ${p.epithet},` : ""} has docked at ${p.portName ?? "a starport"}`;
    case "CombatResolved": {
      // Two payload shapes (combat repo): the DEFENDER's private copy carries
      // attackerHandle/attackerPlayerId; the attacker's copy carries
      // defenderHandle (pvp) or npcId (pve).
      const destroyed = (p.destroyed ?? {}) as { attacker?: boolean; defender?: boolean };
      // Only a DEFENDING player can escape (resolver retreat roll), and an
      // escape is neither a win nor a loss for anyone (#406).
      const escaped = p.winner === "escape";
      if (p.attackerPlayerId || p.attackerHandle) {
        if (escaped) return `${p.attackerHandle ?? "An enemy captain"} attacked your ship — you slipped away!`;
        const lost = p.winner === "attacker";
        const loot = num(p.lootCredits) ?? 0;
        const bounty = num(p.bountyCollected) ?? 0;
        const spoils = [
          loot > 0 ? `${cr(loot)} cr ${lost ? "taken" : "looted"}` : "",
          !lost && bounty > 0 ? `${cr(bounty)} cr bounty collected` : "",
          !lost && (num(p.bountyClaims) ?? 0) > 0 ? "a bounty claim to redeem" : "",
        ].filter(Boolean);
        return `${p.attackerHandle ?? "An enemy captain"} attacked your ship${
          lost ? ` — you were defeated${destroyed.defender ? " and your ship was destroyed" : ""}!` : " — you fought them off!"
        }${spoils.length ? ` (${spoils.join(", ")})` : ""}`;
      }
      const won = p.winner === "attacker";
      if (p.kind === "pve" || (!p.defenderHandle && !p.defenderPlayerId)) {
        if (escaped) return `You slipped away from ${p.npcName ?? "a hostile ship"}`;
        return won
          ? `You defeated ${p.npcName ?? "a hostile ship"} in battle`
          : `You were driven off by ${p.npcName ?? "a hostile ship"}`;
      }
      if (escaped) return `${p.defenderHandle ?? "Your target"} slipped away before you could finish the fight`;
      return won
        ? `You defeated ${p.defenderHandle ?? "your target"}${destroyed.defender ? " — their ship was destroyed!" : ""}`
        : `You lost to ${p.defenderHandle ?? "your target"}${destroyed.attacker ? " — your ship was destroyed!" : ""}`;
    }
    case "PvpBattleReported": {
      // Public battle report: attackerHandle/defenderHandle + winner +
      // per-side destroyed flags. Old/thin rows still render a real line.
      const a = String(p.attackerHandle ?? "A captain");
      const d = String(p.defenderHandle ?? "another captain");
      const where = p.sectorNumber != null ? ` in sector ${p.sectorNumber}` : "";
      if (p.winner === "escape") return `${d} slipped away from ${a}'s attack${where}`;
      const defenderWon = p.winner === "defender";
      const winner = defenderWon ? d : a;
      const loser = defenderWon ? a : d;
      const loserDestroyed = defenderWon ? p.attackerDestroyed === true : p.defenderDestroyed === true;
      if (loserDestroyed) return `${winner} destroyed ${loser}${where}`;
      return defenderWon ? `${winner} fought off ${loser}${where}` : `${winner} drove off ${loser}${where}`;
    }
    case "ShipCommissioned":
      // Tier 3+ hull purchase — capital-class news for the galaxy feed.
      return `${p.handle ?? "A captain"} commissioned a ${p.shipName ?? "capital-class hull"}`;
    case "FleetCombatResolved": {
      const size = num(p.fleetSize);
      const won = p.winner === "attacker";
      return `Your fleet${size != null ? ` of ${size} ship${size === 1 ? "" : "s"}` : ""} ${
        won ? "defeated" : "was repelled by"
      } ${p.targetHandle ?? "its target"}${
        won && num(p.lootToCorp) != null && (p.lootToCorp as number) > 0 ? ` — ${cr(p.lootToCorp)} cr to the corp bank` : ""
      }`;
    }
    case "PlanetRaidReport": {
      const name = p.planetName ?? "a planet";
      const won = p.won === true;
      // #614: name the attacker on defender + corp-mate copies. Older rows
      // may lack attackerHandle — fall back to the anonymous line.
      if (p.role === "defender" || p.role === "corp") {
        const attacker =
          typeof p.attackerHandle === "string" && p.attackerHandle.length > 0 ? p.attackerHandle : "An enemy captain";
        const target = p.role === "corp" ? `corp planet ${name}` : name;
        return `${attacker} is attacking ${target}${won ? " — the garrison was overrun" : " — the garrison held"}${
          num(p.garrisonAfter) != null ? ` (${p.garrisonAfter} fighters remain)` : ""
        }`;
      }
      return `Your raid on ${name} ${won ? "succeeded" : "failed"}${
        num(p.lootCredits) != null && (p.lootCredits as number) > 0 ? ` — ${cr(p.lootCredits)} cr plundered` : ""
      }${p.shipDestroyed ? " — your ship was destroyed!" : ""}`;
    }
    case "PlanetLost":
      return `You lost ${p.planetName ?? "a planet"}${p.sectorNumber != null ? ` in sector ${p.sectorNumber}` : ""} to ${
        p.capturedByHandle ?? "an enemy captain"
      }`;
    case "HazardDamage":
      return `Hazards in sector ${p.sectorNumber ?? "?"} battered your ship${
        num(p.totalDamage) != null ? ` for ${p.totalDamage} damage` : ""
      }${p.shipDestroyed ? " — it was destroyed!" : ""}`;
    case "OrdnanceTriggered": {
      const n = num(p.minesTriggered);
      // NAME THE LAYER. The payload has carried ownerHandle since the mine
      // attribution fix, but this line never read it — so a captain could
      // lose a hull to a minefield and still have no idea who laid it, which
      // is the exact thing that fix was for. A real player reported this as
      // "I hit a hazard": they could not tell a mine from terrain.
      const layer = typeof p.ownerHandle === "string" && p.ownerHandle.length > 0 ? p.ownerHandle : null;
      return `You hit ${n != null ? `${n} mine${n === 1 ? "" : "s"}` : "a minefield"} in sector ${p.sectorNumber ?? "?"}${
        layer ? `, laid by ${layer}` : ""
      }${num(p.mineDamage) != null ? ` — ${p.mineDamage} damage` : ""}${
        p.shipDestroyed ? " — your ship was destroyed!" : ""
      }`;
    }
    case "ShipDestroyed":
      // Say what destruction COSTS. Losing the remaining turn bank is by
      // design (the tank refills on the next cycle boundary), but nothing
      // told the player that — so 200+ turns vanishing read as a bug.
      return `Your ship was destroyed${typeof p.cause === "string" ? ` (${String(p.cause).replace(/_/g, " ")})` : ""}. Your remaining turns are lost; the tank refills at the next reset. ${
        p.podChoicePending
          ? "your escape pod awaits a destination"
          : p.starterGranted
            ? "your escape pod limped home to a fresh starter ship"
            : "your escape pod carried you home"
      }`;
    case "TowedFromFederation":
      // #601 / Lucifer — private receipt when a Paragon is escorted out of Fed on renewal.
      return `The Federation towed you out of Fed Space — from sector ${p.fromSector ?? "?"} to sector ${p.toSector ?? "?"}`;
    // Public galaxy story: somebody shot out somebody else's nav beacon.
    case "BeaconDestroyed":
      return `💥 ${p.destroyerHandle ?? "A captain"} destroyed ${
        p.ownerHandle ? `${p.ownerHandle}'s` : "a"
      } beacon in sector ${p.sectorNumber ?? "?"}`;
    case "LimpetPlanted":
      return `Limpet tracker planted in sector ${p.sectorNumber ?? "?"}`;
    case "LimpetAttached":
      // Owner-private: the latch is silent for the target.
      return `Your limpet tracker latched onto ${p.targetHandle ?? "a ship"} (${p.targetShipClass ?? "unknown class"}) in sector ${p.sectorNumber ?? "?"}`;
    case "LimpetsSwept":
      return `Detection sweep complete — ${p.removed ?? 0} limpet tracker${p.removed === 1 ? "" : "s"} scrubbed from your hull`;
    case "LimpetSwept": {
      // PLANTER-private. The sweeper's own summary has always named the
      // planters; the planters were told nothing, so a stakeout just went
      // quiet and read as a bug.
      const n = num(p.count);
      return `🔍 ${p.sweeperHandle ?? "A captain"} swept ${
        n != null && n > 1 ? `${n} of your limpet trackers` : "your limpet tracker"
      } off their hull${p.sectorNumber != null ? ` at the shipyard in sector ${p.sectorNumber}` : ""}`;
    }
    // Sector intel (#414 / #374) — owner-private, silent for the entrant.
    case "BuoyContact": {
      const who = typeof p.entrantHandle === "string" && p.entrantHandle ? p.entrantHandle : "A ship";
      const hull = typeof p.entrantShipClass === "string" && p.entrantShipClass ? ` (${String(p.entrantShipClass).replace(/_/g, " ")})` : "";
      return `📡 Sensor buoy contact: ${who}${hull} entered sector ${p.sectorNumber ?? "?"}${p.cloaked ? " — running cloaked, but your sensors saw through it" : ""}`;
    }
    case "InformantTip": {
      const who = typeof p.entrantHandle === "string" && p.entrantHandle ? p.entrantHandle : "A ship";
      const where = typeof p.portName === "string" && p.portName ? `${p.portName}, sector ${p.sectorNumber ?? "?"}` : `sector ${p.sectorNumber ?? "?"}`;
      return `🕵️ Your informant reports: ${who}${p.targeted ? " — your mark —" : ""} just arrived at ${where}`;
    }
    case "LimpetExpired": {
      // Tick-private. Attached trackers time out; the job used to delete them
      // in silence, so the mark simply stopped reporting.
      const n = num(p.count);
      const mark = typeof p.targetHandle === "string" && p.targetHandle.length > 0 ? p.targetHandle : null;
      const last = num(p.lastKnownSector);
      return `⌛ ${n != null && n > 1 ? `${n} of your limpet trackers` : "Your limpet tracker"} ran out of power${
        mark ? ` — ${mark} is no longer being tracked` : " and stopped reporting"
      }${last != null ? ` (last seen in sector ${last})` : ""}`;
    }
    case "BountyClaimsRedeemed":
      return `Redeemed ${p.count ?? "?"} bounty claim${p.count === 1 ? "" : "s"} at the ${factionLabel(p.faction)} Registry — +${cr(p.amount)} cr`;
    // Corp alignment spec §4.1 — a corp changing sides is galaxy news.
    case "CorpBannerChanged": {
      const who = p.corpName ?? "A corporation";
      const to = bannerLabel(p.to);
      if (p.reason === "leader_drift") {
        return `🏴 ${who} struck its ${bannerLabel(p.from)} colours — its leader's record fell outside the banner, so it flies Independent`;
      }
      const crew = num(p.outOfTolerance);
      const tail = crew && crew > 0 ? ` — ${crew} crew ${crew === 1 ? "is" : "are"} out of tolerance` : "";
      return `🏴 ${who} raised the ${to} banner${tail}`;
    }
    // §3.3 drift lifecycle — private to the member. Grace, then discharge.
    case "CorpBannerDrift": {
      const hours = (num(p.graceTicks) ?? 12) * 4;
      return p.isLeader
        ? `⚠️ Your record no longer passes ${p.corpName ?? "your corporation"}'s ${bannerLabel(p.banner)} banner — clear it within ${hours}h or the corporation strikes its colours`
        : `⚠️ Your record no longer passes ${p.corpName ?? "your corporation"}'s ${bannerLabel(p.banner)} banner — clear it within ${hours}h or you'll be discharged`;
    }
    case "CorpBannerCleared":
      return `✅ Your record is back within ${p.corpName ?? "your corporation"}'s ${bannerLabel(p.banner)} banner — the discharge notice is withdrawn`;
    case "CorpMemberDischarged":
      return `You were discharged from ${p.corpName ?? "your corporation"} — your record fell outside its ${bannerLabel(p.banner)} banner. Your credits, planets, cargo and standing are untouched.`;
    case "PlayerAnnouncement":
      // The author renders as the "— handle" byline (FeedItem's
      // announcementAuthor line), so the message itself is just the body.
      return String(p.body ?? "(announcement withdrawn)");
    case "AdminAnnouncement":
      return `📣 ${p.title ?? "Announcement"}${p.body ? ` — ${p.body}` : ""}`;
    // Season countdown (#44). Copy escalates with the threshold; the
    // thresholds are config, so an unknown key falls back to its label.
    case "SeasonEndingSoon": {
      const season = typeof p.seasonName === "string" && p.seasonName ? p.seasonName : "The season";
      switch (p.threshold) {
        case "7d":
          return `⏳ ${season} ends in 7 days. Make your move — leaderboard positions are locking soon.`;
        case "3d":
          return `⚠️ ${season} ends in 3 days. Final push — every credit and every kill counts.`;
        case "24h":
          return `🚨 ${season} ends in 24 hours. Cash out, settle scores, spend your turns.`;
        case "1h":
          return `🔴 ${season} ends within the hour. Final standings are being prepared — everything but your legacy resets.`;
        default:
          return `⏳ ${season} ends in ${p.label ?? "a short while"}. Everything but your legacy resets when it does.`;
      }
    }
    case "DominionStandings": {
      // #392 — the Dominion countdown (final days of a season that counts it).
      const days = num(p.daysLeft);
      const left = days == null ? "" : days <= 1 ? " with the final day to go" : ` with ${days} days to go`;
      if (typeof p.leaderCorpName === "string" && p.leaderCorpName) {
        const rival = typeof p.runnerUpCorpName === "string" && p.runnerUpCorpName ? ` over ${p.runnerUpCorpName}` : "";
        return `🌌 ${p.leaderCorpName} leads Dominion by ${cr(p.margin)} points${rival}${left}.`;
      }
      if (typeof p.soloLeaderHandle === "string" && p.soloLeaderHandle) {
        return `🌌 ${p.soloLeaderHandle} leads Dominion with ${cr(p.soloLeaderPoints)} points${left}.`;
      }
      return `🌌 The Dominion race is wide open${left}.`;
    }
    case "VersionUpdate":
      return `🚀 Version ${p.version ?? "?"} is live!${p.notes ? ` ${p.notes}` : ""} Tap Update Now to get it.`;
    // --- Progression brags (gap #25) -----------------------------------------
    case "GoalTierClaimed": {
      const tier = typeof p.tier === "string" ? p.tier : null;
      const medal = tier === "Gold" ? "🥇" : tier === "Silver" ? "🥈" : "🥉";
      const goal = p.goalTitle ?? "a goal";
      return `${medal} ${p.handle ?? "A captain"} claimed ${tier ? `${tier} on ` : ""}${goal}${
        p.epithet ? ` — they now fly as ${p.epithet}` : ""
      }`;
    }
    case "StreakMilestoneReached": {
      const day = num(p.day);
      return `🔥 ${p.handle ?? "A captain"} has flown ${day != null ? `${day} day${day === 1 ? "" : "s"}` : "days"} straight${
        p.label ? ` — ${p.label}` : ""
      }`;
    }
    case "BountyClaimsPaidOut": {
      // The PUBLIC half of a redemption. Deliberately no credit figure — the
      // exact payout is the hunter's own BountyClaimsRedeemed receipt.
      const heads = num(p.count);
      return `⚖️ ${p.handle ?? "A captain"} cashed ${
        heads != null ? `${heads} bounty claim${heads === 1 ? "" : "s"}` : "bounty claims"
      } at the ${factionLabel(p.faction)} Registry${p.sectorNumber != null ? ` in sector ${p.sectorNumber}` : ""}`;
    }
    case "OrdnanceFieldReport": {
      // PRIVATE to the layer (+ corp mates since #614). Mines were the only
      // kill path that told the killer nothing, and a field is spent as it
      // fires — the remaining count is the useful half.
      const n = num(p.minesTriggered);
      const left = num(p.minesRemaining);
      const who = p.victimHandle ?? "A captain";
      const corpWitness = p.role === "corp";
      const owner =
        typeof p.ownerHandle === "string" && p.ownerHandle.length > 0 ? p.ownerHandle : null;
      const field = corpWitness ? (owner ? `${owner}'s minefield` : "a corp minefield") : "your minefield";
      const what = p.shipDestroyed ? `${who} was destroyed by ${field}` : `${who} hit ${field}`;
      return `💣 ${what} in sector ${p.sectorNumber ?? "?"}${
        num(p.mineDamage) != null ? ` — ${p.mineDamage} damage` : ""
      }${n != null ? `, ${n} mine${n === 1 ? "" : "s"} spent` : ""}${
        left != null ? ` · ${left} remaining` : ""
      }`;
    }
    case "ShipMined":
      // The public half of a minefield kill — the private OrdnanceTriggered
      // now names the layer too, so the victim is not left guessing.
      return `☠️ ${p.victimHandle ?? "A captain"} was destroyed by a minefield in sector ${p.sectorNumber ?? "?"}${
        p.ownerHandle ? ` — ${p.ownerHandle} laid it` : ""
      }`;
    case "OrdnanceDestroyed": {
      // PRIVATE to the field's owner (+ corp mates since #614). Someone flew
      // in and shot the stack off the map; the owner used to get no event and
      // was not named in the attacker's either — the deployables simply were
      // not there anymore.
      const units = num(p.units);
      const kind = typeof p.kind === "string" && p.kind.length > 0 ? p.kind.replace(/_/g, " ") : "deployables";
      const corpWitness = p.role === "corp";
      const owner =
        typeof p.ownerHandle === "string" && p.ownerHandle.length > 0 ? p.ownerHandle : null;
      const whose = corpWitness ? (owner ? `${owner}'s` : "the corp's") : "your";
      // #371: a Patrol-line sweep writes the same event with `swept: true`.
      return `${p.swept ? "🧹" : "💥"} ${p.attackerHandle ?? "A captain"} ${p.swept ? "swept" : "destroyed"} ${
        units != null ? `${units} of ${whose} ${kind}` : `${whose} ${kind}`
      } in sector ${p.sectorNumber ?? "?"}`;
    }
    case "OrdnanceExpired": {
      // Tick-private. Expiry and decay-to-nothing both delete the stack; the
      // job did it silently, so a placed field just vanished.
      const units = num(p.units);
      const kind = typeof p.kind === "string" && p.kind.length > 0 ? p.kind.replace(/_/g, " ") : "deployables";
      const sectors = Array.isArray(p.sectors) ? (p.sectors as unknown[]).filter((s) => typeof s === "number") : [];
      const where =
        sectors.length === 1 ? ` in sector ${sectors[0]}` : sectors.length > 1 ? ` across ${sectors.length} sectors` : "";
      return `⌛ ${units != null ? `${units} of your ${kind}` : `Some of your ${kind}`} ran out${where} — expired fields are gone for good`;
    }
    case "PortDestroyed":
      // PUBLIC: a port razed off the map. Every captain trades at these, so
      // the galaxy hears it — and the razer is named.
      return `🔥 ${p.handle ?? "A captain"} razed ${p.portName ?? "a port"}${
        p.sectorNumber != null ? ` in sector ${p.sectorNumber}` : ""
      } — nothing but rubble until it rebuilds`;
    case "PortStakeWiped": {
      // #364 — PRIVATE to the stakeholder: pirates took the port, or it burned.
      const where = `${p.portName ?? "a port"}${p.sectorNumber != null ? ` (sector ${p.sectorNumber})` : ""}`;
      const how =
        p.reason === "razed"
          ? `${p.byHandle ?? "A captain"} razed ${where}`
          : `${p.corpName ?? p.byHandle ?? "Pirates"} seized ${where}`;
      const earned = num(p.dividendsEarned);
      return `💸 ${how} — your silent-partner stake is wiped${earned != null ? ` after paying ${cr(earned)} cr` : ""}`;
    }
    case "BondMatured": {
      // #382 — PRIVATE to the bondholder: principal back + pool-funded yield.
      const bonds = num(p.bonds) ?? 1;
      const principal = num(p.principal);
      const yieldPaid = num(p.yield) ?? 0;
      return `📜 ${bonds === 1 ? "Your bond" : `${bonds} bonds`} matured — ${
        principal != null ? `${cr(principal)} cr back` : "principal back"
      }${yieldPaid > 0 ? ` plus ${cr(yieldPaid)} cr yield` : " (the pool paid no yield)"} in your bank`;
    }
    case "CaptainRenamed":
      // Gap #35. Every older feed story keeps the OLD name by design, so this
      // line is how the galaxy connects the two.
      return `🪪 ${p.from ?? "A captain"} now goes by ${p.to ?? "another name"}`;
    default:
      return eventType.replace(/([A-Z])/g, " $1").trim();
  }
}

/**
 * categoryFor — THE single eventType → feed-category mapping (icon/color
 * keys live on FeedScreen's category maps: combat ⚔️, economy 💰, planet 🌍,
 * season 🏆, admin 🔧, player 📣, system ⚙️). Used by BOTH feed paths — the
 * screens.feed hydrate (screenData.ts) and the live WS tail (FeedScreen) —
 * so an event never changes badge when it crosses from live to hydrated.
 */
export function categoryFor(eventType: string): string {
  switch (eventType) {
    case "PvpBattleReported":
    case "CombatResolved":
    case "FleetCombatResolved":
    case "NamedNpcDefeated":
    case "NamedNpcRobbed":
    // Sightings sat in no case at all and fell through to "system", so the
    // one ambient event in the galaxy was filed as an admin notice.
    case "NamedNpcSighted":
    case "MercsDeserted":
    case "PortCaptured":
    case "PortReverted":
    case "PortDestroyed":
    case "PortStakeWiped":
    case "TradingPostRobbed":
    case "PlanetRaidReport":
    case "ShipDestroyed":
    case "HazardDamage":
    case "OrdnanceTriggered":
    case "OrdnanceFieldReport":
    case "OrdnanceDestroyed":
    case "OrdnanceExpired":
    case "BuoyContact":
    case "InformantTip":
    // The limpet family (LimpetAttached/LimpetsSwept/LimpetSwept/
    // LimpetExpired) deliberately stays on the "system" fall-through where it
    // has always been — re-categorizing the existing pair is a separate call.
    case "ShipMined":
    case "BeaconDestroyed":
      return "combat";
    case "ShipCommissioned":
    case "ShipPurchased":
    case "ShipSold":
    case "TradeExecuted":
    case "ContrabandSeized":
    case "BountyClaimsRedeemed":
    case "BountyClaimsPaidOut":
    case "BondMatured":
      return "economy";
    case "PlanetClaimed":
    case "PlanetCaptured":
    case "PlanetLost":
      return "planet";
    case "SeasonEnded":
    case "SeasonAwardsGranted":
    case "SeasonEndingSoon":
    case "DominionStandings":
      return "season";
    case "AdminAnnouncement":
    case "VersionUpdate":
      return "admin";
    case "PlayerJoined":
    case "PlayerCommissioned":
    case "PlayerAnnouncement":
    case "GoalTierClaimed":
    case "StreakMilestoneReached":
    case "HonoredArrival":
    case "CorpBannerChanged":
    case "CorpBannerDrift":
    case "CorpBannerCleared":
    case "CorpMemberDischarged":
    case "CaptainRenamed":
    case "TowedFromFederation":
      return "player";
    default:
      return "system";
  }
}

/**
 * The pg outbox row shape both feed paths receive — `screens.feed`'s hydrate
 * and `live.events`' tail hand back the same four fields.
 */
export interface FeedEventRow {
  id: number | string;
  eventType: string;
  private: boolean;
  /** Optional on the wire (an `unknown` field serializes as optional); every
   *  describeEvent case already renders from `{}`. */
  payload?: unknown;
  at: string;
  /** `{ great: 3 }` — present on the hydrate, absent on a fresh live row. */
  reactions?: Record<string, number>;
  /** The viewer's own reaction keys on this row (hydrate only). */
  myReactions?: string[];
  /** Operator-pinned (screens.feed); absent on the live tail = not pinned. */
  pinned?: boolean;
}

/**
 * The five reactions, with the emoji the chips render (meta-social §4 kept
 * v1's set verbatim).
 *
 * The KEYS are owned by `FEED_REACTION_TYPES` in @bbs/domain — the server
 * validates against that list. This is a deliberate mirror, the same
 * concession `DELETE_CONFIRM_LITERAL` makes: the RN bundle does not import
 * @bbs/contracts at runtime. It cannot drift silently — the guardrail test
 * (__tests__/eventDescriptions.test.ts) imports both and asserts they match,
 * key for key and in order.
 *
 * A player may hold SEVERAL of these on one story at once; each chip toggles
 * on its own. That is v1's model and what `myReactions.includes(key)` has
 * always assumed.
 */
export const FEED_REACTION_CHIPS = [
  { key: "great", emoji: "🔥" },
  { key: "not_great", emoji: "😬" },
  { key: "embarrassed", emoji: "🫣" },
  { key: "upvote", emoji: "👍" },
  { key: "downvote", emoji: "👎" },
] as const;

/**
 * feedItemTypeFor — THE outbox-event → FeedItem `type` mapping.
 *
 * `type` is not decoration: FeedScreen's Game/Players source filter and the
 * dedicated purple announcement styling both switch on it, and the
 * version_update row grows an Update Now button from it. The mapping lived
 * in two places (the hydrate in screenData, the live tail in FeedScreen) and
 * they had already drifted — the live tail typed EVERY public event
 * "economy", which would have rendered a fresh announcement as a generic
 * economy line until the next refresh. One copy now.
 */
export function feedItemTypeFor(eventType: string, isPrivate: boolean): string {
  if (eventType === "PlayerAnnouncement") return "player_announcement";
  if (eventType === "VersionUpdate") return "version_update";
  if (eventType === "AdminAnnouncement") return "system_message";
  return isPrivate ? "system_message" : "economy";
}

/**
 * toFeedItem — THE outbox row → FeedScreen item adapter, shared by the
 * hydrate and the live tail so an item never changes shape when it crosses
 * from one to the other.
 *
 * `author` is what joins the new backend to the render path that has been
 * sitting in FeedScreen since #821: `item.type === 'player_announcement'`
 * paints the purple card, and `item.author.displayName` paints the byline.
 * The author id comes along so the report button knows whose post it is.
 */
export function toFeedItem(e: FeedEventRow): Record<string, unknown> {
  const p = (e.payload ?? {}) as Record<string, unknown>;
  const isAnnouncement = e.eventType === "PlayerAnnouncement";
  return {
    id: String(e.id),
    type: feedItemTypeFor(e.eventType, e.private),
    category: categoryFor(e.eventType),
    message: describeEvent(e.eventType, e.payload),
    // Severity drives FeedItem's left-border weight. This was hard-coded to
    // "standard", so a destroyed ship and a new arrival drew the identical
    // teal hairline; the table is one copy in @bbs/domain.
    // Payload-aware (2026-08-06): a PvE kill you started reads as ambient
    // chatter; being attacked stays critical. See feed.ts for the amendment.
    severity: feedSeverityFor(e.eventType, e.payload),
    // FeedScreen already floats pinned items to the top and paints the 📌
    // header — the flag simply never arrived from the server until #23.
    pinned: e.pinned ?? false,
    // The lane (comms-hub v0.3 §1.1): a private row is one of MY dispatches —
    // it badges the Galaxy channel and gets the unseen dot; public rows never do.
    private: e.private,
    createdAt: e.at,
    // FeedItem renders THIS field, not createdAt — the live tail used to
    // omit it entirely, which rendered every live item's age as "unknown".
    timestamp: e.at,
    // Counts come from the hydrate; a row arriving on the live tail has none
    // yet by construction (it is seconds old), so `{}` is the truth, not a
    // placeholder. Later taps patch it in via the FeedReactionChanged delta.
    reactions: e.reactions ?? {},
    myReactions: e.myReactions ?? [],
    ...(isAnnouncement
      ? {
          author: {
            playerId: String(p.playerId ?? ""),
            displayName: String(p.handle ?? "A captain"),
          },
        }
      : {}),
  };
}

/**
 * Galaxy post (comms-hub v0.3 §3) → the same FeedScreen item shape, so a
 * post and a story sit in ONE timeline. Ids are prefixed: posts and outbox
 * rows are separate sequences. No reactions on posts (they key on outbox
 * ids); `mentions` carries the names to highlight, `mentionsMe` the chip.
 */
export interface GalaxyPostRow {
  id: number;
  playerId: string;
  handle: string;
  decoratedHandle?: string;
  body: string;
  at: string;
  mentions?: Array<{ kind: string; id: string; name: string }>;
  mentionsMe?: boolean;
}

export function toPostItem(p: GalaxyPostRow): Record<string, unknown> {
  return {
    id: `post-${p.id}`,
    postId: p.id,
    type: "galaxy_post",
    category: "player",
    message: p.body,
    severity: "standard",
    pinned: false,
    private: false,
    createdAt: p.at,
    timestamp: p.at,
    reactions: {},
    myReactions: [],
    author: { playerId: p.playerId, displayName: p.decoratedHandle ?? p.handle },
    mentions: (p.mentions ?? []).map((m) => m.name),
    mentionsMe: !!p.mentionsMe,
  };
}
