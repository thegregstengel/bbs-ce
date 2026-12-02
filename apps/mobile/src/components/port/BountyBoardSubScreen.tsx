import React, { useState, useEffect, useCallback, useRef } from 'react';
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import type { BountyItem, BountyClaimItem, PlayerSearchResult } from '../../../services/seamTypes';
// The platform seam: legacy seasons flow through the untouched callables,
// pg seasons ride tRPC (item 18 two-step registry claims live there).
import {
  bountyPost, bountyList, bountyListClaims, bountyCollectClaim, bountyPayoff,
  bountyRedeemClaims, playerSearch, bankWithdraw, type PgClaimGroup, type PgPayoff,
} from '../../../services/actions';
import { isPg } from '../../../services/backend';
import { useToast } from '../../contexts/ToastContext';
import { COLORS, SPACING, TEXT } from '../../theme';
import { PlayerTag } from '../PlayerTag';
import { BottomSheet, Button, EmptyState, Field, LoadingState, Note, Panel, PanelSection, Row } from '../ui';
import { LayoutPanels } from '../../contexts/UiLayoutContext';

/**
 * Bounty Board (3.0 E4, #510) — the registry page body, regrouped into FOUR
 * Panels (registry keys in the comments below):
 *   You            — wanted total + payoff, your posted bounties, bounties on you (danger when wanted)
 *   Registry claims — pg two-step claim groups (item 18) + legacy collectable / elsewhere claims (attention)
 *   Faction bounties — this registry's list first, the other faction's dimmed below
 *   Player bounties — the open board; "Post a bounty" opens a BottomSheet (the inline toggled form is gone)
 * Every procedure call is unchanged: bountyList / bountyListClaims /
 * bountyPost / bountyCollectClaim / bountyRedeemClaims / bountyPayoff /
 * playerSearch. Rendered inside the Starport SubScreen shell, which owns
 * the title and the ← Back; the page keeps its own ScrollView for
 * pull-to-refresh.
 */
interface BountyBoardSubScreenProps {
  /** Kept for the caller; the SubScreen shell's ← Back owns navigation now. */
  onBack?: () => void;
  starportId: string;
  starportFaction?: string; // 'federation' | 'pirate' — filters which faction bounties to highlight
}

// Mirrors the server bounty config defaults (domain bounty.ts postMin/postMax/
// postFeePct) — the config doesn't ride any board payload yet, so these stay
// client constants; the server remains the authority at post time.
const MIN_BOUNTY = 500;
const MAX_BOUNTY = 100000;
const POST_FEE_PCT = 0.10;
/** Fee math mirrors domain postCost: amount + floor(amount × pct) — floor, not ceil. */
const postFee = (amt: number) => Math.floor(amt * POST_FEE_PCT);

/** #373 wanted-board trail: a bucket, never a timestamp. */
const LAST_SEEN_AGE_LABELS: Record<string, string> = {
  under_1h: 'within the hour',
  under_6h: 'in the last few hours',
  under_24h: 'today',
  under_3d: 'in the last few days',
};
function lastSeenLabel(seen: { sectorNumber: number | null; age: string }): string {
  const when = LAST_SEEN_AGE_LABELS[seen.age] ?? 'recently';
  return seen.sectorNumber == null
    ? `Last seen ${when} — the trail goes dark at an uncharted planet`
    : `Last seen: Sector ${seen.sectorNumber}, ${when}`;
}
/** #500: sightings under an hour old carry no sector — a trail, not a feed. */
function trailLabel(b: { lastSeen?: { sectorNumber: number | null; age: string } | null; seenRecently?: boolean }): string | null {
  if (b.lastSeen) return b.seenRecently ? `${lastSeenLabel(b.lastSeen)} · seen again within the hour` : lastSeenLabel(b.lastSeen);
  return b.seenRecently ? 'Seen recently — no fix on the sector yet' : null;
}

function timeRemaining(expiresAt: number | null): string {
  if (!expiresAt) return '';
  const ms = expiresAt - Date.now();
  if (ms <= 0) return 'expired';
  const days = Math.floor(ms / 86400000);
  const hours = Math.floor((ms % 86400000) / 3600000);
  return days > 0 ? `${days}d ${hours}h` : `${hours}h`;
}

function getFactionIcon(faction?: string): string {
  if (faction === 'federation') return '🛡️';
  if (faction === 'pirate') return '☠️';
  return '🏴';
}

/** One warrant the caller can settle: `key` keys the busy state (source on pg, bounty id on legacy). */
interface PayoffTarget {
  key: string;
  source?: string;
  faction?: string;
  amount: number;
}

const REGISTRY_NAME: Record<'federation' | 'pirate', string> = {
  federation: 'the Federation Registry at Stardock',
  pirate: 'the Syndicate Registry at the Pirate Haven',
};

const DIFFICULTY_TONE:Record<string, 'teal' | 'gold' | 'purple' | 'dim'> = { easy: 'teal', medium: 'gold', hard: 'purple', extreme: 'purple' };

export const BountyBoardSubScreen: React.FC<BountyBoardSubScreenProps> = ({ starportId, starportFaction }) => {
  const { playerProfile: profile, refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();

  const [bounties, setBounties] = useState<BountyItem[]>([]);
  const [claims, setClaims] = useState<BountyClaimItem[]>([]);
  /** pg two-step registry claims (item 18): per-faction aggregates. */
  const [pgClaims, setPgClaims] = useState<PgClaimGroup[]>([]);
  const [totalOnMe, setTotalOnMe] = useState(0);
  /** #581: the server's own warrants + where each settles. Null from older servers (legacy derivation below). */
  const [payoffs, setPayoffs] = useState<PgPayoff[] | null>(null);
  const [withdrawing, setWithdrawing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [posting, setPosting] = useState(false);
  const [collecting, setCollecting] = useState<string | null>(null);
  const [payingOff, setPayingOff] = useState<string | null>(null);
  const [redeeming, setRedeeming] = useState<string | null>(null);

  // Post form state
  const [amount, setAmount] = useState('');
  const [showPostForm, setShowPostForm] = useState(false);

  // Player search state
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<PlayerSearchResult[]>([]);
  const [selectedPlayer, setSelectedPlayer] = useState<PlayerSearchResult | null>(null);
  const [searching, setSearching] = useState(false);
  const searchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadBounties = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true); else setLoading(true);
    try {
      const [bountyResult, claimsResult] = await Promise.all([bountyList({}), bountyListClaims({})]);
      if (bountyResult.ok && bountyResult.data) {
        setBounties(bountyResult.data.bounties || []);
        setTotalOnMe(bountyResult.data.totalOnMe || 0);
        // pg rides claims on the board payload; absent (undefined) on legacy.
        setPgClaims(bountyResult.data.claims || []);
        setPayoffs(bountyResult.data.payoffs ?? null);
      } else if (bountyResult && !bountyResult.ok) {
        // #581: a silent failure here hid the Pay Off button with no reason.
        toast.error('Bounty Board Unavailable', bountyResult.message || 'Failed to load the bounty board');
      }
      if (claimsResult.ok && claimsResult.data) {
        setClaims(claimsResult.data.claims || []);
      }
    } catch (err: any) {
      toast.error('Error', err.message || 'Failed to load bounty board');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [toast]);

  useEffect(() => { loadBounties(); }, [loadBounties]);

  // Debounced player search
  const handleSearchChange = useCallback((text: string) => {
    setSearchQuery(text);
    setSelectedPlayer(null);
    setSearchResults([]);
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    if (text.trim().length < 2) {
      setSearching(false);
      return;
    }
    setSearching(true);
    searchTimeoutRef.current = setTimeout(async () => {
      try {
        const result = await playerSearch({ query: text.trim() });
        if (result.ok && result.data?.players) setSearchResults(result.data.players);
        else setSearchResults([]);
      } catch {
        setSearchResults([]);
      } finally {
        setSearching(false);
      }
    }, 300);
  }, []);

  const handleSelectPlayer = useCallback((player: PlayerSearchResult) => {
    setSelectedPlayer(player);
    setSearchQuery('');
    setSearchResults([]);
  }, []);

  const handleClearSelection = useCallback(() => {
    setSelectedPlayer(null);
    setSearchQuery('');
    setSearchResults([]);
  }, []);

  const closePostForm = () => {
    setShowPostForm(false);
  };

  const handlePost = async () => {
    const amt = parseInt(amount, 10);
    if (!selectedPlayer) { toast.error('Error', 'Search and select a target player'); return; }
    if (isNaN(amt) || amt < MIN_BOUNTY || amt > MAX_BOUNTY) {
      toast.error('Error', `Amount must be ${MIN_BOUNTY.toLocaleString()}–${MAX_BOUNTY.toLocaleString()} cr`);
      return;
    }
    const fee = postFee(amt);
    const total = amt + fee;
    const credits = profile?.credits || 0;
    confirm({
      title: 'Post Bounty',
      message: `Post a ${amt.toLocaleString()} cr bounty on ${selectedPlayer.displayName}? Posting fee (10%): ${fee.toLocaleString()} cr. Total cost: ${total.toLocaleString()} cr. Your credits: ${credits.toLocaleString()} cr. Bounty expires in 7 days if uncollected. Fee is non-refundable.`,
      confirmText: 'Post Bounty',
      destructive: true,
      onConfirm: async () => {
        setPosting(true);
        try {
          const result = await bountyPost({ starportId, targetId: selectedPlayer.playerId, amount: amt });
          if (result.ok) {
            toast.success('Bounty Posted!', result.data?.message || 'Bounty is now live on the board.');
            setSelectedPlayer(null);
            setSearchQuery('');
            setSearchResults([]);
            setAmount('');
            setShowPostForm(false);
            await Promise.all([loadBounties(), refreshProfile()]);
          } else {
            // v2.0.7: fail() sets `message`, never `error` — read both like
            // every other handler here so the real reason surfaces.
            toast.error('Failed', result.error || result.message || 'Could not post bounty');
          }
        } catch (err: any) {
          toast.error('Error', err.message || 'Failed to post bounty');
        } finally {
          setPosting(false);
        }
      },
    });
  };

  const handleCollectClaim = async (claim: BountyClaimItem) => {
    setCollecting(claim.id);
    try {
      const result = await bountyCollectClaim({ claimId: claim.id, starportId });
      if (result.ok) {
        toast.success('Bounty Collected!', result.data?.message || `${claim.amount.toLocaleString()}cr collected!`);
        await Promise.all([loadBounties(), refreshProfile()]);
      } else {
        toast.error('Collection Failed', result.error || result.message || 'Could not collect bounty');
      }
    } catch (err: any) {
      toast.error('Error', err.message || 'Failed to collect bounty');
    } finally {
      setCollecting(null);
    }
  };

  /** pg two-step (item 18): redeem ALL of one faction's claims, in person. */
  const handleRedeemClaims = async (group: PgClaimGroup) => {
    setRedeeming(group.faction);
    try {
      const result = await bountyRedeemClaims({ faction: group.faction });
      if (result.ok) {
        toast.success('Claims Redeemed!', result.data?.message || `${group.total.toLocaleString()} cr paid out.`);
        await Promise.all([loadBounties(), refreshProfile()]);
      } else {
        toast.error('Redemption Failed', result.error || result.message || 'Could not redeem claims');
      }
    } catch (err: any) {
      toast.error('Error', err.message || 'Failed to redeem claims');
    } finally {
      setRedeeming(null);
    }
  };

  const handlePayoff = (bounty: PayoffTarget) => {
    // v2.0.7: on pg the server pays off EVERY bounty from this faction source
    // (the seam drops bountyId) — quote the summed faction total, not one
    // row's amount. Legacy pays the single bounty, so it keeps its own amount.
    const sourceTotal = bounties.filter((b) => b.isOnMe && b.source === bounty.source).reduce((sum, b) => sum + b.amount, 0);
    const payTotal = isPg() ? sourceTotal || bounty.amount : bounty.amount;
    confirm({
      title: 'Pay Off Bounty',
      message: `Pay ${payTotal.toLocaleString()} cr from your wallet to clear your ${bounty.faction === 'federation' ? 'Federation' : 'Pirate Syndicate'} warrant? Your heat with them resets to zero.`,
      confirmText: 'Pay Off',
      destructive: true,
      onConfirm: async () => {
        setPayingOff(bounty.key);
        try {
          const result = await bountyPayoff({ bountyId: bounty.key, starportId, source: bounty.source });
          if (result.ok) {
            toast.success('Bounty Cleared!', result.data?.message || 'Your record is clean.');
            await Promise.all([loadBounties(), refreshProfile()]);
          } else {
            toast.error('Payoff Failed', result.error || result.message || 'Could not pay off bounty');
          }
        } catch (err: any) {
          toast.error('Error', err.message || 'Failed to pay off bounty');
        } finally {
          setPayingOff(null);
        }
      },
    });
  };

  const credits = profile?.credits || 0;

  // Filter claims to match starport faction
  const collectableClaims = starportFaction
    ? claims.filter((c) => {
        const claimFaction = c.faction === 'federation' ? 'federation' : 'pirate';
        return claimFaction === (starportFaction === 'pirate' ? 'pirate' : 'federation');
      })
    : claims;
  const otherClaims = starportFaction ? claims.filter((c) => !collectableClaims.includes(c)) : [];

  // Split bounties by source
  const isFactionBounty = (b: BountyItem) => b.source === 'faction' || b.source === 'federation' || b.source === 'pirate_syndicate';
  const allFactionBounties = bounties.filter(isFactionBounty);
  const playerBounties = bounties.filter((b) => !isFactionBounty(b));
  const myBounties = playerBounties.filter((b) => b.isMyBounty);
  const onMeBounties = playerBounties.filter((b) => b.isOnMe);
  const otherBounties = playerBounties.filter((b) => !b.isMyBounty && !b.isOnMe);

  // If at a faction starport, show that faction's bounties first
  const matchingFaction = starportFaction === 'pirate' ? 'pirate' : 'federation';
  const factionBounties = starportFaction ? allFactionBounties.filter((b) => b.faction === matchingFaction) : allFactionBounties;
  const otherFactionBounties = starportFaction ? allFactionBounties.filter((b) => b.faction !== matchingFaction) : [];

  // Bounty on me alert + payoff
  const myFactionBounties = bounties.filter((b: BountyItem) => b.isOnMe && (b.source === 'federation' || b.source === 'pirate_syndicate'));
  const canPayHere = myFactionBounties.filter((b: BountyItem) => {
    const bFaction = b.source === 'federation' ? 'federation' : 'pirate';
    return bFaction === (starportFaction === 'pirate' ? 'pirate' : starportFaction === 'federation' ? 'federation' : '');
  });
  const wanted = totalOnMe > 0;

  // #581: the server says which warrants settle HERE (and where the rest do);
  // older servers fall back to the archetype-signage derivation above.
  const payHere: PayoffTarget[] = payoffs
    ? payoffs.filter((p) => p.payableHere).map((p) => ({ key: p.source, source: p.source, faction: p.faction, amount: p.amount }))
    : canPayHere.map((b) => ({ key: b.id, source: b.source, faction: b.faction, amount: b.amount }));
  const payElsewhere = payoffs ? payoffs.filter((p) => !p.payableHere) : [];
  const bankCredits = profile?.bankCredits || 0;

  /** Wallet short of a warrant: pull exactly the shortfall from the bank (the registry's teller stays open to you). */
  const handleWithdrawShortfall = async (shortfall: number) => {
    setWithdrawing(true);
    try {
      const result = await bankWithdraw({ amount: shortfall });
      if (result.ok) {
        toast.success('Withdrawn', `${shortfall.toLocaleString()} cr moved to your wallet — you can pay the warrant now.`);
        await refreshProfile();
      } else {
        toast.error('Withdrawal Failed', result.message || 'Could not withdraw from the bank');
      }
    } catch (err: any) {
      toast.error('Error', err.message || 'Failed to withdraw');
    } finally {
      setWithdrawing(false);
    }
  };

  if (loading) {
    return (
      <View style={styles.pad}>
        <LoadingState panels={3} />
      </View>
    );
  }

  const factionBountyRow = (b: BountyItem, dim: boolean) => (
    <View key={b.id} style={[styles.item, dim && styles.dim]}>
      <Row
        pill={getFactionIcon(b.faction)}
        pillTone={b.faction === 'federation' ? 'teal' : 'dim'}
        title={b.targetName}
        detail={`${b.faction === 'federation' ? 'Federation' : 'Pirate'} bounty${b.difficulty ? ` · ${b.difficulty.toUpperCase()}` : ''}`}
        value={`${b.amount.toLocaleString()} cr`}
      />
      {!dim ? (
        <>
          {/* Reward breakdown for faction bounties */}
          <Note>
            Credits: {b.amount.toLocaleString()}
            {b.reputationReward != null && b.reputationReward > 0 ? ` · Rep: +${b.reputationReward}` : ''}
            {b.alignmentShift != null && b.alignmentShift !== 0 ? ` · Alignment: ${b.alignmentShift > 0 ? '+' : ''}${b.alignmentShift}` : ''}
          </Note>
          {/* Auto-bounty intel */}
          {b.factionKills ? <Note>Kills: {b.factionKills} faction ships destroyed</Note> : null}
          {trailLabel(b) ? (
            <Note tone="gold">{trailLabel(b)}</Note>
          ) : b.lastSeenSector ? (
            <Note tone="gold">Last seen: Sector {b.lastSeenSector.includes('-sector-') ? b.lastSeenSector.split('-sector-').pop() : b.lastSeenSector}</Note>
          ) : null}
          {b.expiresAt ? <Note>Expires in {timeRemaining(b.expiresAt)}</Note> : <Note>No expiry — active until collected or paid off</Note>}
        </>
      ) : (
        <Note>Collect at {b.faction === 'federation' ? 'the Federation Stardock' : 'the Pirate Haven'}</Note>
      )}
    </View>
  );

  const nothingAtAll = otherBounties.length === 0 && myBounties.length === 0 && onMeBounties.length === 0 && factionBounties.length === 0;

  return (
    <>
      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.pad}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => loadBounties(true)} tintColor={COLORS.GOLD} />}
      >
        <Note>
          {starportFaction === 'pirate'
            ? 'Bounties on federation lapdogs — collect on victory'
            : starportFaction === 'federation'
              ? 'Wanted criminals — serve the Federation, collect the reward'
              : 'Post rewards for defeating rival captains'}
          {' · '}Min {MIN_BOUNTY.toLocaleString()} cr • Max {MAX_BOUNTY.toLocaleString()} cr • 10% posting fee • 7-day expiry
        </Note>

        {/* The four Panels render THROUGH the player's `dock` layout (3.0 E8, #514). */}
        <LayoutPanels tab="dock" renderers={{
          /* ─── You (registry key `bounty.you`) ─── */
          'bounty.you': () => (
        <Panel
          title={wanted ? 'You are WANTED' : 'You'}
          emoji={wanted ? '🚨' : '🪪'}
          accent={wanted ? 'danger' : 'info'}
          value={wanted ? `${totalOnMe.toLocaleString()} cr` : 'Clean record'}
          subtitle={wanted ? 'total bounty on your head — watch your back' : undefined}
          // #581: never fold the Pay Off button away while a warrant is payable here.
          collapsible={payHere.length === 0}
          storageKey="bounty.you"
        >
          {payHere.map((b) => {
            const shortfall = Math.max(0, b.amount - credits);
            return (
              <View key={b.key}>
                <Button
                  tone="gold"
                  label={payingOff === b.key ? 'Paying...' : shortfall > 0 ? `Can't afford (${b.amount.toLocaleString()} cr)` : `Pay Off ${b.faction === 'federation' ? 'Federation' : 'Pirate'} Bounty — ${b.amount.toLocaleString()} cr`}
                  onPress={() => handlePayoff(b)}
                  disabled={payingOff === b.key || shortfall > 0}
                />
                {/* #581: say why it's disabled and offer the way out, not a dead button. */}
                {shortfall > 0 && (
                  bankCredits >= shortfall ? (
                    <>
                      <Note tone="warn">Payment comes from your wallet ({credits.toLocaleString()} cr) — you're {shortfall.toLocaleString()} cr short. Your bank holds {bankCredits.toLocaleString()} cr.</Note>
                      <Button tone="ghost" label={`Withdraw ${shortfall.toLocaleString()} cr from your bank`} onPress={() => void handleWithdrawShortfall(shortfall)} busy={withdrawing} disabled={withdrawing} />
                    </>
                  ) : (
                    <Note tone="warn">Payment comes from your wallet — you're {shortfall.toLocaleString()} cr short, and wallet + bank ({(credits + bankCredits).toLocaleString()} cr) don't cover it yet.</Note>
                  )
                )}
              </View>
            );
          })}
          {payElsewhere.map((p) => (
            <Note key={p.source} tone="warn">
              {p.faction === 'federation' ? 'Federation' : 'Syndicate'} warrant ({p.amount.toLocaleString()} cr) settles only at {REGISTRY_NAME[p.faction]}
              {p.registrySector != null ? ` (sector ${p.registrySector})` : ''} — they let you in to pay even when they refuse you docking.
            </Note>
          ))}
          {!payoffs && wanted && canPayHere.length === 0 && myFactionBounties.length > 0 && (
            <Note>Settle it in person at {myFactionBounties[0].source === 'federation' ? 'the Federation Stardock' : 'the Pirate Haven'}'s bounty registry — even if they refuse you docking</Note>
          )}
          {onMeBounties.length > 0 && (
            <>
              <PanelSection title="Bounties on you" />
              {onMeBounties.map((b) => (
                <Row key={b.id} emoji="🎯" title={`Posted by ${b.posterName}`} detail={`Expires in ${timeRemaining(b.expiresAt)}`} value={<Text style={styles.red}>{b.amount.toLocaleString()} cr</Text>} />
              ))}
            </>
          )}
          {myBounties.length > 0 && (
            <>
              <PanelSection title="Your posted bounties" />
              {myBounties.map((b) => (
                <Row key={b.id} emoji="📜" title={b.targetName} detail={`Expires in ${timeRemaining(b.expiresAt)}`} value={`${b.amount.toLocaleString()} cr`} />
              ))}
            </>
          )}
          {!wanted && onMeBounties.length === 0 && myBounties.length === 0 && <EmptyState text="No price on your head, nothing posted." />}
        </Panel>
          ),
          /* ─── Registry claims (registry key `bounty.claims`) ─── */
          'bounty.claims': () => (pgClaims.length > 0 || collectableClaims.length > 0 || otherClaims.length > 0) ? (
          <Panel
            title="Registry Claims"
            emoji="🏅"
            accent="attention"
            subtitle="Verified kills — redeem in person at the issuing faction's registry"
            value={`${pgClaims.reduce((s, g) => s + g.count, 0) + collectableClaims.length + otherClaims.length}`}
            collapsible
            storageKey="bounty.claims"
          >
            {pgClaims.map((group) => {
              const label = group.faction === 'federation' ? 'Federation' : 'Pirate Syndicate';
              const registry = group.faction === 'federation'
                ? `the Federation Registry at Stardock${group.registrySector != null ? ` (sector ${group.registrySector})` : ''}`
                : `the Syndicate Registry at the Pirate Haven${group.registrySector != null ? ` (sector ${group.registrySector})` : ''}`;
              return (
                <View key={group.faction} style={[styles.item, !group.redeemableHere && styles.dim]}>
                  <Row
                    pill={getFactionIcon(group.faction)}
                    pillTone="gold"
                    title={`${label} claims`}
                    detail={`${group.count} claim${group.count === 1 ? '' : 's'} — never expire`}
                    value={`${group.total.toLocaleString()} cr`}
                    action={group.redeemableHere ? { label: redeeming === group.faction ? 'Redeeming...' : 'Redeem Here', onPress: () => void handleRedeemClaims(group), disabled: redeeming === group.faction } : undefined}
                  />
                  {!group.redeemableHere && <Note>Redeem at {registry}</Note>}
                </View>
              );
            })}
            {collectableClaims.map((claim) => (
              <Row
                key={claim.id}
                emoji="🏅"
                title={`Bounty on ${claim.targetName}`}
                detail={`${claim.faction === 'federation' ? 'Federation' : 'Pirate Syndicate'} bounty · defeat verified`}
                value={`${claim.amount.toLocaleString()} cr`}
                action={{ label: collecting === claim.id ? 'Collecting...' : 'Collect', onPress: () => void handleCollectClaim(claim), disabled: collecting === claim.id }}
              />
            ))}
            {otherClaims.map((claim) => (
              <Row key={claim.id} emoji="🏅" title={`Bounty on ${claim.targetName}`} detail={`Redeem at ${claim.faction === 'federation' ? 'the Federation Stardock' : 'the Pirate Haven'}`} value={`${claim.amount.toLocaleString()} cr`} muted />
            ))}
          </Panel>
        ) : null,
          /* ─── Faction bounties (registry key `bounty.faction`) ─── */
          'bounty.faction': () => (factionBounties.length > 0 || otherFactionBounties.length > 0) ? (
          <Panel
            title={starportFaction === 'federation' ? 'Federation Wanted List' : starportFaction === 'pirate' ? 'Pirate Syndicate Hit List' : 'Faction Bounties'}
            emoji={starportFaction === 'pirate' ? '☠️' : '🛡️'}
            accent={starportFaction === 'pirate' ? 'danger' : 'federation'}
            subtitle={
              starportFaction === 'federation'
                ? 'Criminals wanted by Federation Command — defeat and collect here'
                : starportFaction === 'pirate'
                  ? 'Targets marked by the Syndicate — defeat and collect here'
                  : 'Official contracts from faction command'
            }
            value={`${factionBounties.length}`}
            collapsible
            storageKey="bounty.faction"
          >
            {factionBounties.map((b) => factionBountyRow(b, false))}
            {otherFactionBounties.length > 0 && (
              <>
                <PanelSection title="Other faction bounties — collect at their capitals" />
                {otherFactionBounties.map((b) => factionBountyRow(b, true))}
              </>
            )}
          </Panel>
        ) : null,
          /* ─── Player bounties (registry key `bounty.players`) ─── */
          'bounty.players': () => (
        <Panel title="Player Bounties" emoji="🎯" value={`${otherBounties.length}`} collapsible storageKey="bounty.players">
          <Row emoji="➕" title="Post a bounty" detail="Put a price on a rival captain's head" onPress={() => setShowPostForm(true)} />
          {otherBounties.map((b) => (
            <View key={b.id} style={styles.item}>
              <Row emoji="🎯" title={b.targetName} detail={`posted by ${b.posterName} · expires in ${timeRemaining(b.expiresAt)}`} value={`${b.amount.toLocaleString()} cr`} />
              {trailLabel(b) && <Note tone="gold">{trailLabel(b)}</Note>}
            </View>
          ))}
          {nothingAtAll && <EmptyState text="No active bounties in this galaxy. Be the first to put a price on someone's head." />}
        </Panel>
          ),
        }} />

        <View style={{ height: SPACING.XL }} />
      </ScrollView>

      <BottomSheet
        visible={showPostForm}
        onClose={closePostForm}
        title="Post a bounty"
        emoji="🎯"
        subtitle={`${MIN_BOUNTY.toLocaleString()}–${MAX_BOUNTY.toLocaleString()} cr · 10% fee · 7-day expiry`}
        footer={<Button tone="gold" label="Post Bounty" onPress={() => void handlePost()} busy={posting} disabled={posting} />}
      >
        <PanelSection title="Target player" />
        {selectedPlayer ? (
          <Row
            emoji="🎯"
            title={selectedPlayer.displayName}
            detail={`Level ${selectedPlayer.level}`}
            action={{ label: 'Clear', onPress: handleClearSelection, tone: 'ghost' }}
          />
        ) : (
          <View>
            <View style={styles.searchRow}>
              <Field flex value={searchQuery} onChangeText={handleSearchChange} placeholder="Search by player name..." autoCapitalize="none" autoCorrect={false} />
              {searching && <ActivityIndicator color={COLORS.TEAL} size="small" style={{ marginLeft: 8 }} />}
            </View>
            {searchQuery.trim().length > 0 && searchQuery.trim().length < 2 && <Note>Type at least 2 characters to search</Note>}
            {searchResults.length > 0 && (
              <View style={styles.dropdown}>
                {searchResults.map((player) => (
                  <TouchableOpacity key={player.playerId} style={styles.resultItem} onPress={() => handleSelectPlayer(player)} accessibilityRole="button">
                    <PlayerTag name={player.displayName} variant="compact" nameStyle={styles.resultName} />
                    <Text style={styles.resultLevel}>Lv {player.level}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            )}
            {!searching && searchQuery.trim().length >= 2 && searchResults.length === 0 && <Note>No players found matching "{searchQuery.trim()}"</Note>}
          </View>
        )}
        <PanelSection title="Bounty amount (cr)" />
        <Field value={amount} onChangeText={setAmount} placeholder={`${MIN_BOUNTY.toLocaleString()} – ${MAX_BOUNTY.toLocaleString()}`} keyboardType="numeric" />
        {amount !== '' && !isNaN(parseInt(amount)) && (
          <Note tone="gold">Cost: {(parseInt(amount) + postFee(parseInt(amount))).toLocaleString()} cr (incl. 10% fee) — you have {credits.toLocaleString()} cr</Note>
        )}
      </BottomSheet>
    </>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1 },
  pad: { padding: SPACING.LG },
  item: { paddingBottom: SPACING.SM, marginBottom: SPACING.XS, borderBottomWidth: 1, borderBottomColor: COLORS.BORDER },
  dim: { opacity: 0.6 },
  red: { ...TEXT.PANEL_VALUE, color: COLORS.RED, marginLeft: SPACING.SM },
  searchRow: { flexDirection: 'row', alignItems: 'center' },
  dropdown: { backgroundColor: COLORS.SURFACE, borderWidth: 1, borderColor: COLORS.TEAL, borderRadius: 8, marginTop: 4, overflow: 'hidden' },
  resultItem: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 10, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: COLORS.BORDER },
  resultName: { ...TEXT.ROW_TITLE, fontSize: 14 },
  resultLevel: { ...TEXT.ROW_DETAIL },
});
