import React, { useEffect, useState } from 'react';
import { StyleSheet, Switch, Text, View } from 'react-native';
import { corpsLeave, corpsManage, corpsSetAlignment, playerSearch } from '../../../services/actions';
import { useCorporation } from '../../contexts/CorporationContext';
import { useToast } from '../../contexts/ToastContext';
import { ACCENT, COLORS, TEXT, type AccentKey } from '../../theme';
import type { CorpAlignment, CorpJoinPolicy } from '../../types/game';
import { ActionButton, ChoiceChips, Hint, TextField, TextLink } from '../ship/controls';
import { Panel, PanelSection, Row, StatusBanner } from '../ui';
import { LayoutPanels } from '../../contexts/UiLayoutContext';
import { BANNER_MEANING, JOIN_POLICY_DESCRIPTIONS, JOIN_POLICY_LABELS } from './corpText';

/**
 * Comms › Corp › Manage (3.0 E6a, #512) — the corporation's IDENTITY and
 * RULES. Corp info · Banner (leader's Change Banner w/ its name-typed
 * confirm) · Manage (Leader/Officer: Policies / Join Policy / Invite
 * Member) · Membership (Leave, the one danger row every member has).
 * Registry keys `corps.info` / `corps.banner` / `corps.manage` /
 * `corps.leave`.
 *
 * Handlers moved verbatim from the Ship-tab member view. Every rule —
 * fees, cooldowns, tolerance, policies — is enforced server-side; this
 * collects intent and reports the server's answer.
 */
const BANNER_ACCENT: Record<string, AccentKey> = { Federation: 'federation', Pirate: 'danger', Independent: 'attention' };

export const CorpManageTab: React.FC = () => {
  const { toast, confirm } = useToast();
  const {
    corporation: corpData,
    playerRole: corpPlayerRole,
    bannerStatus,
    refreshCorp,
  } = useCorporation();

  // Corp alignment spec §4 — the leader's Change Banner control.
  const [bannerTarget, setBannerTarget] = useState<CorpAlignment | null>(null);
  const [bannerConfirmText, setBannerConfirmText] = useState('');
  const [bannerFlipping, setBannerFlipping] = useState(false);
  // Policy state (synced from corpData)
  const [bankSpendPolicy, setBankSpendPolicy] = useState(false);
  const [storageDepositPolicy, setStorageDepositPolicy] = useState(true);
  const [storageWithdrawPolicy, setStorageWithdrawPolicy] = useState(false);
  const [planetBuildPolicy, setPlanetBuildPolicy] = useState(false);
  // Corp invites (#1130)
  const [inviteName, setInviteName] = useState('');
  const [invitingSending, setInvitingSending] = useState(false);

  useEffect(() => {
    if (corpData?.policies) {
      setBankSpendPolicy(corpData.policies.bank?.spend ?? false);
      setStorageDepositPolicy(corpData.policies.storage?.deposit ?? true);
      setStorageWithdrawPolicy(corpData.policies.storage?.withdraw ?? false);
      setPlanetBuildPolicy(corpData.policies.planet?.build ?? false);
    }
  }, [corpData?.policies]);

  if (!corpData) return null;

  const isLeader = corpPlayerRole === 'Leader';
  const isOfficer = corpPlayerRole === 'Officer';
  const canManage = isLeader || isOfficer;

  /**
   * Corp alignment spec §4.1 — raise a new banner. Leader-only, paid from
   * the CORP BANK, 7-day cooldown, blocked by a conflicting port hold, and
   * confirmed by typing the corporation's name. Every one of those is
   * enforced server-side; this screen only collects the intent and reports
   * the server's answer verbatim.
   */
  const handleSetBanner = async () => {
    if (!bannerTarget || !corpData) return;
    setBannerFlipping(true);
    try {
      const response = await corpsSetAlignment({ alignment: bannerTarget, confirmName: bannerConfirmText.trim() });
      if (response.ok) {
        const fee = response.data?.fee ?? 0;
        const out = response.data?.outOfTolerance ?? 0;
        toast.success(
          'Banner Raised',
          `${corpData.name} now flies the ${bannerTarget} banner${fee > 0 ? ` — ${fee.toLocaleString()} credits drawn from the bank` : ' (your free first change)'}` +
            (out > 0 ? `. ${out} crew ${out === 1 ? 'is' : 'are'} out of tolerance and has 48h to clear their record.` : '.'),
        );
        setBannerTarget(null);
        setBannerConfirmText('');
        refreshCorp();
      } else {
        toast.error(
          response.code === 'HOLD_CONFLICT' ? 'Holdings Conflict' : response.code === 'FLIP_COOLDOWN' ? 'Too Soon' : response.code === 'INSUFFICIENT_BANK' ? 'Bank Is Short' : 'Error',
          response.message || 'Failed to change the corporation banner',
        );
      }
    } catch (error) {
      toast.error('Error', 'Failed to change the corporation banner');
    } finally {
      setBannerFlipping(false);
    }
  };

  const handleSetJoinPolicy = (policy: CorpJoinPolicy) => {
    const current = corpData?.joinPolicy || 'open';
    if (policy === current) return;
    confirm({
      title: 'Change Join Policy',
      message: `Set join policy to ${JOIN_POLICY_LABELS[policy]}? ${JOIN_POLICY_DESCRIPTIONS[policy]}`,
      confirmText: 'Change',
      onConfirm: async () => {
        try {
          const response = await corpsManage({ action: 'setJoinPolicy', joinPolicy: policy });
          if (response.ok) {
            toast.success('Policy Updated', `Join policy is now ${JOIN_POLICY_LABELS[policy]}.`);
          } else {
            toast.error('Error', response.message || 'Failed to update join policy');
          }
        } catch (error) {
          toast.error('Error', 'Failed to update join policy');
        }
      },
    });
  };

  const handleLeaveCorp = () => {
    confirm({
      title: 'Leave Corporation',
      message:
        corpPlayerRole === 'Leader'
          ? 'You are the leader — transfer leadership to an Officer first, or leave as the last member to dissolve the corp.'
          : 'Leave this corporation?',
      confirmText: 'Leave',
      onConfirm: async () => {
        try {
          const response = await corpsLeave();
          if (response.ok) {
            toast.success('Left Corporation', response.data?.dissolved ? 'The corporation was dissolved.' : 'You have left the corporation.');
          } else {
            toast.error('Error', response.message || 'Failed to leave corporation');
          }
        } catch (error) {
          toast.error('Error', 'Failed to leave corporation');
        }
      },
    });
  };

  const handlePolicyUpdate = async () => {
    try {
      const response = await corpsManage({
        action: 'setPolicies',
        policies: {
          bank: { spend: bankSpendPolicy },
          storage: { deposit: storageDepositPolicy, withdraw: storageWithdrawPolicy },
          planet: { build: planetBuildPolicy },
        },
      });
      if (response.ok) {
        toast.success('Success', 'Policies updated');
      } else {
        toast.error('Error', response.message || 'Failed to update policies');
      }
    } catch (error) {
      toast.error('Error', 'Failed to update policies');
    }
  };

  // #1130: send an invite by gamer name (Leader/Officer only). Resolves the name
  // to a player id via playerSearch, then corpsManage({ action: 'invite' }).
  const handleSendInvite = async () => {
    const name = inviteName.trim();
    if (!name) return;
    setInvitingSending(true);
    try {
      const search = await playerSearch({ query: name });
      const matches: any[] = search?.ok ? search.data?.players || search.data?.results || [] : [];
      const match = matches.find((p) => (p.displayName || p.gamerName || '').toLowerCase() === name.toLowerCase()) || matches[0];
      const targetPlayerId = match?.id || match?.uid || match?.playerId;
      if (!targetPlayerId) {
        toast.error('Not Found', `No player named "${name}"`);
        return;
      }
      const response = await corpsManage({ action: 'invite', targetPlayerId });
      const who = match?.displayName || match?.gamerName || name;
      if (response?.ok && response.data?.joined) {
        // They had already asked to join — the invite approved them (#1076).
        toast.success('Joined', `${who} had already asked to join — they're in.`);
        setInviteName('');
        refreshCorp();
      } else if (response?.ok) {
        toast.success('Invited', `Invitation sent to ${who}.`);
        setInviteName('');
      } else {
        toast.error('Failed', response?.message || response?.error?.message || 'Could not send invite');
      }
    } catch (error: any) {
      toast.error('Error', error?.message || 'Could not send invite');
    } finally {
      setInvitingSending(false);
    }
  };

  const bannerAccent = BANNER_ACCENT[corpData.alignment] ?? 'attention';
  const confirmMatches = bannerConfirmText.trim().toLowerCase() === corpData.name.trim().toLowerCase();

  // THROUGH the player's `comms` layout (3.0 E8, #514): Membership (leave)
  // is locked — the way OUT of a corp is never hidden.
  return (
    <LayoutPanels tab="comms" renderers={{
      /* Corp info */
      'corps.info': () => (
      <Panel
        title={corpData.name}
        emoji="🏢"
        subtitle={`${corpData.alignment} · Join policy: ${JOIN_POLICY_LABELS[corpData.joinPolicy || 'open']}`}
        value={`${corpData.memberCount}/${corpData.maxMembers}`}
        accent="legend"
        collapsible
        storageKey="corps.info"
      >
        <Row emoji="🏦" title="Bank" value={`${corpData.bank.credits.toLocaleString()} cr`} />
        <Row emoji="🎖️" title="Your role" value={corpPlayerRole ?? 'Member'} />
      </Panel>
      ),
      /* Banner (corp alignment spec). Renders ONLY when the season has
         banners switched on — `bannerStatus` is null otherwise, so every
         control here is inert by construction rather than by a flag check. */
      'corps.banner': () => bannerStatus ? (
        <Panel title="Banner" emoji="🏴" value={<Text style={[styles.bannerValue, { color: ACCENT[bannerAccent] }]}>{corpData.alignment}</Text>} accent={bannerAccent} collapsible storageKey="corps.banner">
          <Text style={styles.body}>{BANNER_MEANING[corpData.alignment] ?? BANNER_MEANING.Independent}</Text>
          <Hint>The banner never changes your prices, docking, combat or warrants — those read your PERSONAL alignment and always will.</Hint>

          {/* §3.3 — my own grace clock. The one warning that matters. */}
          {!bannerStatus.inTolerance && (
            <StatusBanner
              accent="attention"
              emoji="⏳"
              title={corpPlayerRole === 'Leader' ? 'Your record no longer fits your own banner' : 'You are out of tolerance'}
              detail={
                `A ${corpData.alignment} banner will not carry a record past ${'±'}${bannerStatus.joinTolerance} on the wrong side. ` +
                (corpPlayerRole === 'Leader'
                  ? 'Leaders are never discharged — if the clock runs out the corporation strikes its colours and flies Independent instead.'
                  : 'If the clock runs out you are discharged. You keep every credit, planet, item and point of standing.') +
                (bannerStatus.dischargeAt ? ` Grace ends ${new Date(bannerStatus.dischargeAt).toLocaleString()}.` : '')
              }
              style={styles.innerBanner}
            />
          )}

          {/* Officers/leader see the crew's exposure. */}
          {canManage && bannerStatus.outOfToleranceCount > 0 && (
            <Hint tone="attention">
              {bannerStatus.outOfToleranceCount} crew {bannerStatus.outOfToleranceCount === 1 ? 'is' : 'are'} out of tolerance with this banner.
            </Hint>
          )}

          {/* §4.1 — the leader's Change Banner control. */}
          {isLeader && (
            <>
              <PanelSection title="Change Banner" />
              <Hint>
                {bannerStatus.flip.free
                  ? 'Your first change is free and has no cooldown.'
                  : `Costs ${bannerStatus.flip.fee.toLocaleString()} credits from the corporation bank, then locks for 7 days.`}
              </Hint>
              {bannerStatus.flip.cooldownUntil && new Date(bannerStatus.flip.cooldownUntil) > new Date() && (
                <Hint tone="attention">Locked until {new Date(bannerStatus.flip.cooldownUntil).toLocaleString()}.</Hint>
              )}
              <ChoiceChips
                options={(['Federation', 'Pirate', 'Independent'] as CorpAlignment[]).map((b) => ({ key: b, label: b }))}
                value={bannerTarget}
                onChange={(banner) => {
                  setBannerTarget(banner);
                  setBannerConfirmText('');
                }}
                disabledKeys={(['Federation', 'Pirate', 'Independent'] as CorpAlignment[]).filter((banner) => {
                  const isCurrent = corpData.alignment === banner;
                  const conflicts = banner === 'Federation' ? bannerStatus.flip.conflicts.federation : banner === 'Pirate' ? bannerStatus.flip.conflicts.pirate : [];
                  return isCurrent || conflicts.length > 0;
                })}
              />

              {/* §5.1 — a conflicting hold blocks the flip; nothing is ever
                  auto-released, because a silent release hands a rival a
                  port for free. Say exactly what to do about it. */}
              {(bannerStatus.flip.conflicts.federation.length > 0 || bannerStatus.flip.conflicts.pirate.length > 0) && (
                <Hint tone="attention">
                  {bannerStatus.flip.conflicts.federation.length > 0 && `A Federation banner cannot hold your ${bannerStatus.flip.conflicts.federation.join(', ')} port(s). `}
                  {bannerStatus.flip.conflicts.pirate.length > 0 && `A Pirate banner cannot hold your ${bannerStatus.flip.conflicts.pirate.join(', ')} port(s). `}
                  Release them first — no port is released automatically.
                </Hint>
              )}

              {/* Name-typed confirm (house destructive-op rule); the SERVER
                  validates the typed name against the corp's own. */}
              {bannerTarget && (
                <View style={styles.confirmBox}>
                  <Hint>
                    Raising the {bannerTarget} banner is public galaxy news and starts a 48h clock for any crew it no longer covers. To confirm, type{' '}
                    <Text style={styles.confirmName}>{corpData.name}</Text> exactly:
                  </Hint>
                  <TextField placeholder="Corporation name" value={bannerConfirmText} onChangeText={setBannerConfirmText} autoCapitalize="none" autoCorrect={false} />
                  <ActionButton label={bannerFlipping ? 'Raising…' : `Raise the ${bannerTarget} Banner`} onPress={() => void handleSetBanner()} disabled={bannerFlipping || !confirmMatches} />
                  <TextLink
                    label="Cancel"
                    tone="dim"
                    onPress={() => {
                      setBannerTarget(null);
                      setBannerConfirmText('');
                    }}
                  />
                </View>
              )}
            </>
          )}
        </Panel>
      ) : null,
      /* Manage — Leader/Officer tools (crew actions live on Members now). */
      'corps.manage': () => canManage ? (
        <Panel title="Manage" emoji="🛠️" accent="legend" collapsible storageKey="corps.manage">
          <PanelSection title="Policies" />
          {/* Every C3 toggle the server enforces (#408). Leaders and
              officers always may; these switches govern plain members. */}
          {(
            [
              ['Members can withdraw from corp bank', bankSpendPolicy, setBankSpendPolicy],
              ['Members can deposit to corp planets', storageDepositPolicy, setStorageDepositPolicy],
              ['Members can withdraw from corp planets', storageWithdrawPolicy, setStorageWithdrawPolicy],
              ['Members can build on corp planets', planetBuildPolicy, setPlanetBuildPolicy],
            ] as const
          ).map(([label, value, set]) => (
            <Row key={label} title={label} value={<Switch value={value} onValueChange={set} trackColor={{ true: COLORS.TEAL, false: COLORS.BORDER }} />} />
          ))}
          <Hint>Leaders and officers always can. Building also covers laying mines from a corp planet's garrison.</Hint>
          <ActionButton label="Save Policies" onPress={() => void handlePolicyUpdate()} />

          {isLeader && (
            <>
              <PanelSection title="Join Policy" />
              <ChoiceChips
                options={(['open', 'request', 'invite'] as CorpJoinPolicy[]).map((p) => ({ key: p, label: JOIN_POLICY_LABELS[p] }))}
                value={corpData.joinPolicy || 'open'}
                onChange={handleSetJoinPolicy}
              />
              <Hint>{JOIN_POLICY_DESCRIPTIONS[corpData.joinPolicy || 'open']}</Hint>
            </>
          )}

          {/* Invite Member (#1130) — Leaders/Officers invite by gamer name */}
          <PanelSection title="Invite Member" />
          <TextField placeholder="Gamer name" value={inviteName} onChangeText={setInviteName} autoCapitalize="none" autoCorrect={false} />
          <ActionButton label={invitingSending ? 'Sending…' : 'Invite'} onPress={() => void handleSendInvite()} disabled={invitingSending || !inviteName.trim()} />
          <Hint>The player gets an invitation they can accept under Comms › Corp. Invite-only corps require this.</Hint>
        </Panel>
      ) : null,
      /* Leave Corporation — available to all members (#1075). */
      'corps.leave': () => (
      <Panel title="Membership" emoji="🚪" accent="danger" collapsible storageKey="corps.leave">
        <Row title="Leave Corporation" detail={isLeader ? 'Transfer leadership first, or leave as the last member to dissolve.' : undefined} action={{ label: 'Leave', tone: 'danger', onPress: handleLeaveCorp }} />
      </Panel>
      ),
    }} />
  );
};

const styles = StyleSheet.create({
  body: { ...TEXT.BODY },
  bannerValue: { ...TEXT.PANEL_VALUE },
  innerBanner: { marginTop: 10, marginBottom: 4 },
  confirmBox: { marginTop: 8 },
  confirmName: { color: COLORS.TEAL, fontWeight: '700' },
});
