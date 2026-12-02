import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { isPg } from '../../../services/backend';
import type { PgClaimGroup } from '../../../services/actions';
import { formatWantedStatus, type WantedStatusRow } from '../../../services/wantedStatus';
import { COLORS, SPACING, TEXT } from '../../theme';
import { HelpTip } from '../help/HelpTip';
import { ReputationProgress } from '../ReputationProgress';
import { Collapsible, EmptyState, Panel, PanelSection, Row } from '../ui';
import { Hint, TextLink } from './controls';

/**
 * Standing panel — registry key `ship.standing` (3.0 E3, #509).
 *
 * Accent = danger when WANTED, info otherwise. Body, top to bottom:
 * - Wanted / heat rows (#352 server-computed picture; legacy wantedBy fallback)
 * - Reputation & Factions (alignment, per-faction standing + rank, loyalty
 *   perks) with the ReputationProgress ladder folded behind a Collapsible
 * - Specialization (#1253 role ranks)
 * - Bounties — the retired Contracts tab's content: your posted bounties,
 *   your exposure, registry claims with the "redeem at a registry" pointer
 *   (pg), or the legacy active-contract view (missions / faction bounties /
 *   bounties on you / posted) on a non-pg season.
 */
export interface StandingPanelProps {
  wantedStatus: WantedStatusRow[] | null;
  bounties: any[];
  missions: any[];
  playerProfile: any;
  factionData: any;
  ledger: { bounties: any[]; totalOnMe: number; claims: PgClaimGroup[] } | null;
  ledgerError: string | null;
  onRetryLedger: () => void;
}

const BRANCH_ICON: Record<string, string> = { trader: '💰', smuggler: '🕶️', fighter: '⚔️', explorer: '🧭' };

const formatPerk = (branch: string, perkValue: number): string => {
  if (!perkValue) return 'No bonus yet';
  switch (branch) {
    case 'trader': return `${(perkValue * 100).toFixed(1)} pts off trade tax`;
    case 'fighter': return `+${Math.round(perkValue * 100)}% combat power`;
    case 'smuggler': return `-${Math.round(perkValue * 100)} pts contraband scan risk`;
    case 'explorer': return `-${Math.round(perkValue)} warp turn${Math.round(perkValue) === 1 ? '' : 's'}`;
    default: return '';
  }
};

const timeRemaining = (expiresAt: number | null) => {
  if (!expiresAt) return null;
  const ms = expiresAt - Date.now();
  if (ms <= 0) return 'expiring';
  const days = Math.floor(ms / 86400000);
  const hours = Math.floor((ms % 86400000) / 3600000);
  return days > 0 ? `${days}d ${hours}h left` : `${hours}h left`;
};

const sourceLabel = (b: any) =>
  b.source === 'federation' ? '🛡️ Federation' : b.source === 'pirate_syndicate' ? '☠️ Pirate Syndicate' : `Posted by ${b.posterName || 'Unknown'}`;

const missionStatusLabel = (status: string) => {
  switch (status) {
    case 'active': return '⚡ In Progress';
    case 'completed': return '✅ Complete';
    case 'failed': return '❌ Failed';
    default: return status;
  }
};

export const StandingPanel: React.FC<StandingPanelProps> = ({ wantedStatus, bounties, missions, playerProfile, factionData, ledger, ledgerError, onRetryLedger }) => {
  const pg = isPg();

  // ---- Wanted / heat --------------------------------------------------
  // #352: the server-computed wanted picture — heat, the next √ step,
  // shoot-on-sight, where to settle, docking refusal, no decay. Shown
  // whenever the server sends it (incl. heat with no live warrant).
  const wantedRows = wantedStatus ? wantedStatus.map((row) => ({ row, copy: formatWantedStatus(row) })) : null;
  // Older server (no wantedStatus): the legacy card off wantedBy.
  const federalBounty = !wantedStatus
    ? bounties.find((b: any) => b.isOnMe && (b.source === 'federation' || (b.faction === 'federation' && b.source !== 'player')))
    : null;
  const pirateBounty = !wantedStatus
    ? bounties.find((b: any) => b.isOnMe && (b.source === 'pirate_syndicate' || (b.faction === 'pirate' && b.source !== 'player')))
    : null;

  // ---- Bounty ledger (pg) / legacy contracts ---------------------------
  const ledgerBounties = ledger?.bounties ?? [];
  const claims = ledger?.claims ?? [];
  const pgPosted = ledgerBounties.filter((b: any) => b.isMyBounty && !b.isOnMe);
  const pgOnMe = ledgerBounties.filter((b: any) => b.isOnMe);
  const totalOnMe = ledger?.totalOnMe ?? 0;
  const pgHasContent = pgPosted.length > 0 || pgOnMe.length > 0 || totalOnMe > 0 || claims.length > 0;

  const legacyFaction = bounties.filter((b) => b.source === 'faction');
  const legacyOnMe = bounties.filter((b) => b.isOnMe && b.source !== 'faction');
  const legacyPosted = bounties.filter((b) => b.isMyBounty && !b.isOnMe);
  const legacyHasContent = missions.length > 0 || bounties.length > 0;

  const wanted =
    (wantedRows?.some(({ copy }) => copy.amount > 0) ?? false) || !!federalBounty || !!pirateBounty || (pg ? totalOnMe > 0 : legacyOnMe.length > 0);

  // ---- Specialization (#1253) ------------------------------------------
  const roleProfile = playerProfile?.roleProfile;
  const ranks: any[] | null = roleProfile && Array.isArray(roleProfile.ranks) ? roleProfile.ranks : null;
  const primaryRank = ranks && roleProfile.primary ? ranks.find((r: any) => r.branch === roleProfile.primary) : null;

  const repColor = (v: number) => (v >= 50 ? COLORS.TEAL : v >= 30 ? COLORS.GOLD : COLORS.RED);
  const factionColor = (f: string) => (f === 'Federation' ? COLORS.TEAL : f === 'Pirate' ? COLORS.RED : COLORS.TEXT_SECONDARY);

  return (
    <Panel
      title="Standing"
      emoji={wanted ? '🚨' : '⚖️'}
      value={wanted ? 'WANTED' : factionData?.factionStatus ?? undefined}
      accent={wanted ? 'danger' : 'info'}
      collapsible
      storageKey="ship.standing"
    >
      {/* Wanted / heat rows */}
      {wantedRows?.map(({ row, copy }) => (
        <View key={row.faction} style={styles.wanted}>
          <Row
            pill={copy.amount > 0 ? 'WANTED' : 'HEAT'}
            pillTone={copy.amount > 0 ? 'gold' : 'dim'}
            title={`${row.faction === 'federation' ? '🛡️' : '☠️'} ${copy.title}`}
            value={copy.amount > 0 ? <Text style={styles.amount}>{copy.amount.toLocaleString()} cr</Text> : undefined}
          />
          {copy.lines.map((line, i) => (
            <Text key={`l${i}`} style={styles.wantedLine}>{line}</Text>
          ))}
          {copy.warnings.map((line, i) => (
            <Hint key={`w${i}`} tone="danger">{line}</Hint>
          ))}
        </View>
      ))}
      {federalBounty && (
        <View style={styles.wanted}>
          <Row pill="WANTED" title="🛡️ Federation" value={<Text style={styles.amount}>{federalBounty.amount.toLocaleString()} cr</Text>} />
          <Text style={styles.wantedLine}>Attacked {playerProfile?.stats?.federationKills || '?'} Federation ships</Text>
          <Hint tone="danger">Federation patrols will attack on sight</Hint>
        </View>
      )}
      {pirateBounty && (
        <View style={styles.wanted}>
          <Row pill="WANTED" title="☠️ Pirate Syndicate" value={<Text style={styles.amount}>{pirateBounty.amount.toLocaleString()} cr</Text>} />
          <Text style={styles.wantedLine}>Killed {playerProfile?.stats?.pirateKills || '?'} pirates</Text>
          <Hint tone="danger">Pirate NPCs will hunt you for the bounty</Hint>
        </View>
      )}

      {/* Reputation & Factions */}
      {factionData && (
        <>
          <View style={styles.sectionRow}>
            <PanelSection title="Reputation & Factions" style={styles.sectionNoTop} />
            {/* #1230 NPE-1 Phase 2: explain alignment/factions */}
            <HelpTip term="Alignment" />
          </View>
          <View style={styles.summaryRow}>
            <View style={styles.summaryItem}>
              <Text style={styles.summaryLabel}>Trader Rep</Text>
              <Text style={[styles.summaryValue, { color: repColor(factionData.traderReputation ?? 50) }]}>{factionData.traderReputation ?? 50}/100</Text>
              <Text style={styles.summaryHint}>{(factionData.traderReputation ?? 50) >= 50 ? 'Port discount' : 'Port surcharge'}</Text>
            </View>
            <View style={styles.summaryDivider} />
            <View style={styles.summaryItem}>
              <Text style={[styles.summaryLabel, { color: factionColor(factionData.faction) }]}>{factionData.faction}</Text>
              <Text style={styles.summaryValue}>
                {factionData.faction === 'Federation'
                  ? factionData.reputation.federation.toLocaleString()
                  : factionData.faction === 'Pirate'
                    ? factionData.reputation.pirate.toLocaleString()
                    : '—'}{' '}
                REP
              </Text>
              <Text style={styles.summaryHint}>{factionData.factionStatus}</Text>
            </View>
          </View>
          {/* Factions module (spec §1/§3): alignment score + side plus the
              per-faction standing + rank ledger (pg backend only). */}
          {factionData.standings && (
            <>
              <Row
                title="Alignment"
                value={
                  <Text
                    style={[
                      styles.alignmentValue,
                      { color: (factionData.alignment ?? 0) >= 300 ? COLORS.TEAL : (factionData.alignment ?? 0) <= -300 ? COLORS.RED : COLORS.TEXT_SECONDARY },
                    ]}
                  >
                    {(factionData.alignment ?? 0) > 0 ? '+' : ''}
                    {factionData.alignment ?? 0} · {factionData.factionStatus}
                  </Text>
                }
              />
              {([
                ['federation', '🛡️ Federation'],
                ['pirate', '☠️ Syndicate'],
                ['guild', '💰 Merchant Guild'],
              ] as const).map(([key, label]) => {
                const s = factionData.standings[key] || { value: 0, rank: '—' };
                return <Row key={key} title={label} value={`${s.rank} · ${Number(s.value ?? 0).toLocaleString()}`} />;
              })}
              {(factionData.benefits?.serviceDiscount ?? 0) > 0 && (
                <Hint>
                  Loyalty perks: {Math.round(factionData.benefits.serviceDiscount * 100)}% off own-faction services, +{Math.round(factionData.benefits.combatBonus * 100)}% combat power
                </Hint>
              )}
            </>
          )}
          <Collapsible header={<Text style={styles.foldHeader}>Reputation ladder</Text>} storageKey="ship.standing.ladder" defaultCollapsed>
            <ReputationProgress
              faction={factionData.faction}
              reputation={
                factionData.faction === 'Federation'
                  ? factionData.reputation.federation
                  : factionData.faction === 'Pirate'
                    ? factionData.reputation.pirate
                    : factionData.reputation.neutral
              }
              status={factionData.factionStatus}
            />
          </Collapsible>
        </>
      )}

      {/* Specialization (#1253) — all data derived server-side; this only formats. */}
      {ranks && (
        <>
          <PanelSection title="Specialization" />
          <Collapsible
            header={
              <Text style={styles.foldHeader}>
                {primaryRank ? `${BRANCH_ICON[primaryRank.branch]} ${primaryRank.label} · ${primaryRank.tierLabel}` : 'Unranked — play to specialize'}
              </Text>
            }
            storageKey="ship.standing.specialization"
            defaultCollapsed
          >
            {ranks.map((r: any) => (
              <Row
                key={r.branch}
                emoji={BRANCH_ICON[r.branch]}
                title={r.label}
                detail={`${formatPerk(r.branch, r.perkValue)} · ${r.nextThreshold != null ? `${r.statValue}/${r.nextThreshold} to next` : 'Max rank'}`}
                value={<Text style={[styles.tier, r.tier > 0 && styles.tierOn]}>{r.tier > 0 ? `${r.tierLabel} (T${r.tier})` : 'Unranked'}</Text>}
              />
            ))}
            <Hint>Ranks grow with what you do — trade, fight, explore, smuggle. Perks are passive and update automatically.</Hint>
          </Collapsible>
        </>
      )}

      {/* Bounties (player-made contracts): posting and redeeming happen at
          the port registries; this is the tracking ledger. */}
      <PanelSection title={pg ? 'Bounties' : 'Contracts'} />
      {pg ? (
        <>
          {ledgerError && (
            <View>
              <Hint tone="danger">⚠️ {ledgerError}</Hint>
              <TextLink label="Retry" onPress={onRetryLedger} />
            </View>
          )}
          {!pgHasContent && !ledgerError ? (
            <EmptyState text="A clean ledger — no posted bounties, no price on your head, no claims waiting. Post bounties at a port's Bounty Board; win fights against wanted captains to earn faction claims." />
          ) : (
            <>
              {pgPosted.length > 0 && (
                <>
                  <Text style={styles.subhead}>Your Posted Bounties ({pgPosted.length})</Text>
                  {pgPosted.map((bounty: any) => (
                    <Row
                      key={bounty.id}
                      pill="Posted"
                      pillTone="dim"
                      title={bounty.targetName || 'Unknown Target'}
                      detail={timeRemaining(bounty.expiresAt) ?? undefined}
                      value={`${(bounty.amount || 0).toLocaleString()} cr`}
                    />
                  ))}
                </>
              )}
              {(pgOnMe.length > 0 || totalOnMe > 0) && (
                <>
                  <Text style={[styles.subhead, styles.subheadDanger]}>Your Exposure · {totalOnMe.toLocaleString()} cr total</Text>
                  {pgOnMe.map((bounty: any) => (
                    <Row key={bounty.id} pill="WANTED" title={sourceLabel(bounty)} detail={timeRemaining(bounty.expiresAt) ?? undefined} value={`${(bounty.amount || 0).toLocaleString()} cr`} />
                  ))}
                  {/* #581: faction warrants settle ONLY at the issuing capital's registry — "any port" sent captains to boards that can't take the payment. */}
                  <Hint tone="danger">💳 Pay off a faction warrant in person at its registry: Federation at Stardock, Syndicate at the Pirate Haven (Starport › Bounty Registry). Both let you in to pay even when they refuse you docking.</Hint>
                </>
              )}
              {claims.length > 0 && (
                <>
                  <Text style={styles.subhead}>Registry Claims ({claims.reduce((n, g) => n + g.count, 0)})</Text>
                  {claims.map((group) => {
                    const registry =
                      group.faction === 'federation'
                        ? `the Federation Registry at Stardock${group.registrySector != null ? ` — sector ${group.registrySector}` : ''}`
                        : `the Syndicate Registry at the Pirate Haven${group.registrySector != null ? ` — sector ${group.registrySector}` : ''}`;
                    return (
                      <View key={group.faction}>
                        <Row
                          pill={`${group.count}`}
                          title={group.faction === 'federation' ? '🛡️ Federation Claims' : '☠️ Syndicate Claims'}
                          detail={`Verified kills worth ${group.total.toLocaleString()} cr, payable in person.`}
                        />
                        <Hint tone={group.redeemableHere ? 'info' : 'attention'}>
                          {group.redeemableHere ? "📍 You're here — open the registry's Bounty Board to redeem." : `💰 Redeem at ${registry}.`}
                        </Hint>
                      </View>
                    );
                  })}
                </>
              )}
            </>
          )}
        </>
      ) : !legacyHasContent ? (
        <EmptyState text="No active contracts. Head to a Starport and visit the Contract Office (Federation) or Bounty Board (Pirate) to browse and accept missions." />
      ) : (
        <>
          {missions.length > 0 && (
            <>
              <Text style={styles.subhead}>Missions ({missions.length})</Text>
              {missions.map((mission: any) => (
                <View key={mission.id} style={styles.legacyMission}>
                  <Row title={mission.title} detail={mission.description} value={missionStatusLabel(mission.status)} />
                  {mission.objectives?.map((objective: any) => (
                    <Text key={objective.id} style={styles.objective}>
                      {objective.completed ? '✅' : '🔲'} {objective.description}
                      {objective.progress && objective.progress.current > 0 ? `  ${objective.progress.current}/${objective.progress.target}` : ''}
                    </Text>
                  ))}
                  <Hint tone="info">
                    💰 {(mission.rewards?.credits || mission.reward?.credits || 0).toLocaleString()} credits
                    {mission.rewards?.xp || mission.reward?.experience ? ` • 🌟 ${mission.rewards?.xp || mission.reward?.experience} XP` : ''}
                  </Hint>
                </View>
              ))}
            </>
          )}
          {legacyFaction.length > 0 && (
            <>
              <Text style={styles.subhead}>Faction Bounties ({legacyFaction.length})</Text>
              {legacyFaction.map((bounty: any) => (
                <Row
                  key={bounty.id}
                  pill={bounty.faction || 'Faction'}
                  title={bounty.targetName || 'Unknown Target'}
                  detail={bounty.difficulty ? `Difficulty: ${bounty.difficulty}` : 'Defeat this target to collect the bounty.'}
                  value={`${(bounty.amount || 0).toLocaleString()} cr`}
                />
              ))}
            </>
          )}
          {legacyOnMe.length > 0 && (
            <>
              <Text style={[styles.subhead, styles.subheadDanger]}>Bounties On You ({legacyOnMe.length})</Text>
              {legacyOnMe.map((bounty: any) => (
                <Row
                  key={bounty.id}
                  pill="WANTED"
                  title={`Posted by ${bounty.posterName || 'Unknown'}`}
                  detail={bounty.expiresAt ? `Expires ${new Date(bounty.expiresAt).toLocaleDateString()}` : undefined}
                  value={`${(bounty.amount || 0).toLocaleString()} cr`}
                />
              ))}
            </>
          )}
          {legacyPosted.length > 0 && (
            <>
              <Text style={styles.subhead}>Your Posted Bounties ({legacyPosted.length})</Text>
              {legacyPosted.map((bounty: any) => (
                <Row
                  key={bounty.id}
                  pill="Posted"
                  pillTone="dim"
                  title={bounty.targetName || 'Unknown Target'}
                  detail={bounty.expiresAt ? `Expires ${new Date(bounty.expiresAt).toLocaleDateString()}` : undefined}
                  value={`${(bounty.amount || 0).toLocaleString()} cr`}
                />
              ))}
            </>
          )}
        </>
      )}
    </Panel>
  );
};

const styles = StyleSheet.create({
  wanted: { marginBottom: SPACING.XS },
  wantedLine: { ...TEXT.ROW_DETAIL, paddingLeft: 50 },
  amount: { ...TEXT.PANEL_VALUE, color: COLORS.GOLD, fontSize: 15, marginLeft: SPACING.SM },
  sectionRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 10 },
  sectionNoTop: { marginTop: 0 },
  summaryRow: { flexDirection: 'row', alignItems: 'center', marginVertical: SPACING.SM },
  summaryItem: { flex: 1, alignItems: 'center' },
  summaryDivider: { width: 1, height: 40, backgroundColor: COLORS.BORDER },
  summaryLabel: { ...TEXT.DIM, fontWeight: '600', textTransform: 'uppercase' },
  summaryValue: { color: COLORS.TEXT_PRIMARY, fontSize: 18, fontWeight: '700', marginTop: 2 },
  summaryHint: { ...TEXT.DIM, marginTop: 2 },
  alignmentValue: { ...TEXT.PANEL_VALUE, marginLeft: SPACING.SM },
  foldHeader: { ...TEXT.ROW_TITLE, paddingVertical: 6 },
  tier: { ...TEXT.DIM, fontWeight: '600', marginLeft: SPACING.SM },
  tierOn: { color: COLORS.TEAL },
  subhead: { ...TEXT.PANEL_VALUE, marginTop: SPACING.SM },
  subheadDanger: { color: COLORS.RED },
  legacyMission: { marginBottom: SPACING.XS },
  objective: { ...TEXT.ROW_DETAIL, color: COLORS.TEXT_PRIMARY, paddingLeft: 4 },
});
