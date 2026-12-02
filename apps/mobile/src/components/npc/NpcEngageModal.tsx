import React, { useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';
import { useToast } from '../../contexts/ToastContext';
import { npcBribePirate, npcTradeWithTrader, npcRobTrader, npcTraderManifest } from '../../../services/actions';
import { combatInitiate } from '../../../services/actions';
import { isPg } from '../../../services/backend';
import { CombatRecapModal, CombatRecapData, buildRecapData } from '../combat/CombatRecapModal';
import { ACCENT, COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { BottomSheet, Panel, Row } from '../ui';
import { oddsBand } from './NPCEncounterModal';
import { TierBadge, npcClassLabel } from './TierBadge';

// ── Bribe costs (mirrors functions/src/npc/interactV1.ts) ────────────
const BRIBE_COST_BY_TIER: Record<number, number> = {
  1: 500,
  2: 1500,
  3: 4000,
  4: 10000,
  5: 25000,
};

// ── Trader pricing ───────────────────────────────────────────────────
// 2.0 has NO price mirror here: `npc.traderManifest` returns the trader's
// stock already priced through the market catalog's anchors and the player's
// Guild band (mercenaries & trader-interactions spec §4.1). The legacy
// fixed-price constants that used to live here are gone with the callables.
// Legacy seasons keep their own commodity list for the offline path.
const LEGACY_COMMODITIES = [
  { key: 'fuel', label: 'Fuel', icon: '⛽' },
  { key: 'organics', label: 'Organics', icon: '🌿' },
  { key: 'equipment', label: 'Equipment', icon: '⚙️' },
];

const COMMODITY_ICONS: Record<string, string> = { fuel: '⛽', organics: '🌿', equipment: '⚙️' };

const NPC_TYPE_ICONS: Record<string, string> = {
  PIRATE: '☠️',
  TRADER: '🚛',
  PATROL: '🛡️',
};

const NPC_TYPE_LABELS: Record<string, string> = {
  PIRATE: 'Pirate',
  TRADER: 'Trader',
  PATROL: 'Federation Patrol',
};

const ALIGNMENT_COLORS: Record<string, string> = {
  pirate: ACCENT.danger,
  federation: ACCENT.federation,
  neutral: ACCENT.attention,
};

interface NpcEngageModalProps {
  visible: boolean;
  npc: {
    id: string;
    name: string;
    type: 'PIRATE' | 'TRADER' | 'PATROL';
    /** Optional (v2.0.3): old sector payloads lacked it — never assume it. */
    classKey?: string;
    alignment: string;
    tier: number;
    fighters: number;
    shields: number;
    torpedoes: number;
  } | null;
  myShipStats?: {
    fighters: number;
    shields: number;
    torps: number;
    techUpgrades: any;
  } | null;
  portPrices?: Record<string, number> | null;
  onDismiss: () => void;
  onActionComplete: () => void;
}

/** One engage action: label + hint, toned by meaning (danger fills, the rest outline). */
const Choice: React.FC<{ label: string; hint?: string; tone: 'info' | 'attention' | 'danger' | 'economy' | 'ghost'; disabled: boolean; busy?: boolean; onPress: () => void }> = ({ label, hint, tone, disabled, busy, onPress }) => {
  const filled = tone === 'danger';
  const colour = tone === 'ghost' ? COLORS.TEXT_SECONDARY : ACCENT[tone];
  return (
    <TouchableOpacity
      style={[styles.actionBtn, filled ? { backgroundColor: colour } : { borderWidth: 1, borderColor: colour }, disabled && styles.disabledButton]}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
    >
      {busy ? (
        <ActivityIndicator color={filled ? COLORS.TEXT_ON_PRIMARY : colour} size="small" />
      ) : (
        <>
          <Text style={[styles.actionBtnText, { color: filled ? COLORS.TEXT_ON_PRIMARY : colour }]}>{label}</Text>
          {hint ? <Text style={[styles.actionBtnHint, filled && { color: COLORS.TEXT_ON_PRIMARY }]}>{hint}</Text> : null}
        </>
      )}
    </TouchableOpacity>
  );
};

/** Engage sheet (3.0 E2: onto BottomSheet) — attack / bribe / trade / rob an NPC in the sector. */
export const NpcEngageModal: React.FC<NpcEngageModalProps> = ({
  visible,
  npc,
  myShipStats,
  portPrices,
  onDismiss,
  onActionComplete,
}) => {
  const { toast } = useToast();
  const [acting, setActing] = useState(false);
  const [recapData, setRecapData] = useState<CombatRecapData | null>(null);
  const [showRecap, setShowRecap] = useState(false);
  const [showTradePanel, setShowTradePanel] = useState(false);
  const [tradeQuantity, setTradeQuantity] = useState(5);
  /** Server-priced manifest (spec §4.1) — null on legacy seasons. */
  const [manifest, setManifest] = useState<any | null>(null);
  const [manifestLoading, setManifestLoading] = useState(false);

  if (!npc) return null;

  const typeIcon = NPC_TYPE_ICONS[npc.type] || '👾';
  const typeLabel = NPC_TYPE_LABELS[npc.type] || npc.type;
  const alignmentColor = ALIGNMENT_COLORS[npc.alignment] || COLORS.TEXT_SECONDARY;

  // Combat power preview — ASYMMETRIC attack vs defense to match CombatResolver
  // (#1050). The player is always attacker: attack power = fighters×2.0 +
  // torps×5.0 + base (shields add ZERO attack). The NPC is always defender:
  // defense power = shields×3.0 + base (fighters/torps add zero defense). These
  // match COMBAT_STAT_CONFIG's attackWeight/defenseWeight and mirror
  // NPCEncounterModal so the two modals agree. The old symmetric siege-weight
  // formula wrongly inflated the player's shown "attack" with shields.
  const ATK_F = 2.0, ATK_T = 5.0, DEF_S = 3.0, BASE = 50;

  const myF = myShipStats?.fighters ?? 0;
  const myS = myShipStats?.shields ?? 0;
  const myT = myShipStats?.torps ?? 0;
  const myTechUpgrades = myShipStats?.techUpgrades || {};
  const myRawAtk = BASE + ATK_F * myF + ATK_T * myT;
  const myPower = Math.round(myRawAtk * (1.0 + (myTechUpgrades['attack_systems'] ? 0.10 : 0)));

  const npcPower = Math.round(BASE + DEF_S * npc.shields);

  const winProb = npcPower > 0 ? myPower / (myPower + npcPower) : 0.5;
  const winPct = Math.round(winProb * 100);
  const oddsLabel = oddsBand(winProb);

  // Bribe cost for pirates
  const bribeCost = BRIBE_COST_BY_TIER[npc.tier] || BRIBE_COST_BY_TIER[1];

  // Plain function, not a hook: this file returns early on `!npc` above, so a
  // useCallback here would be a conditional hook.
  const loadManifest = async () => {
    setManifestLoading(true);
    try {
      const response = await npcTraderManifest({ npcId: npc.id });
      setManifest(response.ok ? response.data : null);
      if (!response.ok) toast.error('No manifest', response.message || 'They keep their hold closed.');
    } finally {
      setManifestLoading(false);
    }
  };

  const openTradePanel = async () => {
    setShowTradePanel(true);
    if (isPg() && !manifest) await loadManifest();
  };

  const handleAttack = async () => {
    setActing(true);
    try {
      const response = await combatInitiate({ targetNPCId: npc.id, allowRetreat: false });
      if (response.ok) {
        const recap = buildRecapData(response.data, 'Your Ship', npc.name);
        setRecapData(recap);
        setShowRecap(true);
      } else {
        toast.error('Attack Failed', response.message || 'Failed to attack');
        onDismiss();
      }
    } catch (error: any) {
      toast.error('Combat Error', error.message || 'An error occurred during combat');
      onDismiss();
    } finally {
      setActing(false);
    }
  };

  const handleBribe = async () => {
    setActing(true);
    try {
      const response = await npcBribePirate({ npcId: npc.id });
      if (response.ok) {
        if (response.data?.success) {
          toast.success('Bribe Accepted', response.data.message);
          onDismiss();
          onActionComplete();
        } else if (response.data?.triggerCombat) {
          toast.error('Bribe Failed!', response.data.message);
          // Failed bribe triggers immediate combat
          const combatResponse = await combatInitiate({ targetNPCId: npc.id, allowRetreat: false });
          if (combatResponse.ok) {
            const recap = buildRecapData(combatResponse.data, 'Your Ship', npc.name);
            setRecapData(recap);
            setShowRecap(true);
          } else {
            onDismiss();
            onActionComplete();
          }
        }
      } else {
        toast.error('Error', response.message || 'Failed to bribe');
      }
    } catch (err) {
      toast.error('Error', 'Failed to bribe pirate');
    } finally {
      setActing(false);
    }
  };

  const handleRob = async () => {
    setActing(true);
    try {
      const response = await npcRobTrader({ npcId: npc.id });
      if (response.ok) {
        const data = response.data ?? {};
        const won = data.yielded || data.combat?.winner === 'attacker';
        if (won) toast.success('Shakedown', data.message || 'You robbed the trader.');
        else toast.error('They fought back', data.message || 'The trader drove you off.');
        if (data.consequences?.wanted) {
          toast.error(
            'WANTED',
            `The Federation posts ${Number(data.consequences.bountyAmount).toLocaleString()} cr on your head. ` +
              `Patrols will shoot on sight.`
          );
        }
        if (data.mercsDeserted) toast.error('Retinue gone', 'Your escorts break contract — mercenaries follow winners.');
        onDismiss();
        onActionComplete();
      } else {
        toast.error('Rob Failed', response.message || 'Failed to rob trader');
      }
    } catch (err) {
      toast.error('Error', 'Failed to rob trader');
    } finally {
      setActing(false);
    }
  };

  const handleTrade = async (action: 'buy' | 'sell', commodity: string, quantity: number) => {
    setActing(true);
    try {
      const response = await npcTradeWithTrader({ npcId: npc.id, action, commodity, quantity });
      if (response.ok) {
        toast.success('Trade Complete', response.data?.message || 'Trade successful');
        if (isPg()) await loadManifest(); // stock + the 3-deal counter move
        onActionComplete();
      } else {
        toast.error('Trade Failed', response.message || 'Failed to trade');
      }
    } catch (err) {
      toast.error('Error', 'Failed to trade with trader');
    } finally {
      setActing(false);
    }
  };

  const renderStatBar = (label: string, value: number, max: number, color: string) => {
    const pct = Math.min(100, (value / max) * 100);
    return (
      <View style={styles.statRow}>
        <Text style={styles.statLabel}>{label}</Text>
        <View style={styles.statBarContainer}>
          <View style={[styles.statBarFill, { width: `${pct}%`, backgroundColor: color }]} />
        </View>
        <Text style={styles.statValue}>{value}</Text>
      </View>
    );
  };

  /** Buy / Sell pair for one manifest row. */
  const tradeButtons = (key: string, buyQty: number, canSell: boolean, disabled: boolean) => (
    <View style={styles.tradeRowActions}>
      <TouchableOpacity style={[styles.tradeBtn, styles.tradeBtnBuy, disabled && styles.disabledButton]} onPress={() => handleTrade('buy', key, buyQty)} disabled={disabled} accessibilityRole="button">
        <Text style={styles.tradeBtnText}>Buy {buyQty}</Text>
      </TouchableOpacity>
      {canSell && (
        <TouchableOpacity style={[styles.tradeBtn, styles.tradeBtnSell, disabled && styles.disabledButton]} onPress={() => handleTrade('sell', key, tradeQuantity)} disabled={disabled} accessibilityRole="button">
          <Text style={styles.tradeBtnText}>Sell {tradeQuantity}</Text>
        </TouchableOpacity>
      )}
    </View>
  );

  /** Legacy seasons: the offline callable prices its own three commodities. */
  const renderLegacyTradePanel = () => (
    <>
      {LEGACY_COMMODITIES.map(({ key, label, icon }) => (
        <View key={key} style={styles.tradeRow}>
          <Row emoji={icon} title={label} />
          {tradeButtons(key, tradeQuantity, true, acting)}
        </View>
      ))}
    </>
  );

  /** 2.0: the real manifest, priced server-side (spec §4.1). */
  const renderManifestRows = () => {
    if (manifestLoading && !manifest) return <ActivityIndicator size="small" color={COLORS.TEAL} />;
    if (!manifest) return <Text style={styles.tradePanelSubtitle}>They will not open their hold.</Text>;
    const soldOut = manifest.transactionsRemaining <= 0;
    return (
      <>
        {manifest.rows.map((row: any) => (
          <View key={`${row.key}:${row.contraband}`} style={styles.tradeRow}>
            <Row
              emoji={row.contraband ? '🕴️' : COMMODITY_ICONS[row.key] || '📦'}
              title={`${row.name}${row.contraband ? '  (off the books)' : ''}`}
              detail={`Buy ${row.buyUnitPrice.toLocaleString()}cr${row.sellUnitPrice !== null ? ` · Sell ${row.sellUnitPrice.toLocaleString()}cr` : ' · they won’t buy it back'}  ·  ${row.units} in the hold`}
            />
            {tradeButtons(row.key, Math.min(tradeQuantity, row.units), row.sellUnitPrice !== null, acting || soldOut)}
          </View>
        ))}
        <Text style={styles.tradePanelSubtitle}>
          {soldOut
            ? 'They wave you off — a trader is a stop, not a port.'
            : `${manifest.transactionsRemaining} deal${manifest.transactionsRemaining === 1 ? '' : 's'} left with this trader · 1 turn each`}
        </Text>
      </>
    );
  };

  const renderTradePanel = () => (
    <Panel title="Trader Manifest" emoji="📦" accent="economy" subtitle="Roadside prices — worse than any port on both sides. You pay for skipping the docking.">
      {isPg() ? renderManifestRows() : renderLegacyTradePanel()}
      <Choice tone="ghost" label="Back" disabled={acting} onPress={() => setShowTradePanel(false)} />
    </Panel>
  );

  const renderActions = () => {
    if (showTradePanel) return renderTradePanel();

    return (
      <View style={styles.actionsContainer}>
        {/* Attack — available for all NPC types */}
        <Choice tone="danger" label="Attack" hint={`${winPct}% win chance`} disabled={acting} busy={acting} onPress={handleAttack} />

        {/* Bribe — Pirates only */}
        {npc.type === 'PIRATE' && (
          <Choice tone="attention" label="Bribe" hint={`${bribeCost.toLocaleString()} credits`} disabled={acting} onPress={handleBribe} />
        )}

        {/* Trade — Traders only (spec §4: a 1-turn roadside deal) */}
        {npc.type === 'TRADER' && (
          <Choice tone="info" label="Trade" hint="Open their manifest · 1 turn per deal" disabled={acting} onPress={openTradePanel} />
        )}

        {/* Rob — Traders only (spec §5: yield or resist, real consequences) */}
        {npc.type === 'TRADER' && (
          <Choice
            tone="economy"
            label="Rob"
            hint={isPg() && manifest
              ? `${Math.round(manifest.robYieldChance * 100)}% they hand it over — otherwise they fight. Alignment falls, the Guild remembers, and the lanes get you WANTED.`
              : 'Demand their cargo at gunpoint. They may yield — or they may fight.'}
            disabled={acting}
            onPress={handleRob}
          />
        )}

        {/* Leave — always available */}
        <Choice tone="ghost" label="Leave" disabled={acting} onPress={onDismiss} />
      </View>
    );
  };

  return (
    <>
      <BottomSheet
        visible={visible && !showRecap}
        onClose={onDismiss}
        title={npc.name}
        emoji={typeIcon}
        subtitle={[typeLabel, npcClassLabel(npc.classKey)].filter(Boolean).join(' · ')}
        closeLabel="Leave"
      >
        {/* Tier on its own chip (#580) — never the clipped tail of the class line. */}
        <View style={styles.engageRow}>
          <Text style={[styles.engageLabel, { color: alignmentColor }]} numberOfLines={1}>ENGAGE</Text>
          <TierBadge tier={npc.tier} />
        </View>

        {/* Stats */}
        <View style={styles.statsContainer}>
          {renderStatBar('Fighters', npc.fighters, 500, COLORS.RED)}
          {renderStatBar('Shields', npc.shields, 600, COLORS.BLUE)}
          {renderStatBar('Torpedoes', npc.torpedoes, 90, COLORS.GOLD)}
        </View>

        {/* Power Comparison */}
        <View style={styles.powerCompare}>
          <View style={styles.powerCompareCol}>
            <Text style={styles.powerCompareHeader}>YOU</Text>
            <Text style={[styles.powerCompareValue, { color: myPower > npcPower ? COLORS.TEAL : COLORS.TEXT_PRIMARY }]}>{myPower}</Text>
            <Text style={styles.powerCompareLabel}>atk power</Text>
          </View>
          <View style={styles.powerCompareCenter}>
            <Text style={[styles.oddsLabel, { color: oddsLabel.color }]}>{oddsLabel.text}</Text>
            <Text style={styles.oddsSubLabel}>{winPct}% win chance</Text>
          </View>
          <View style={styles.powerCompareCol}>
            <Text style={styles.powerCompareHeader}>THEM</Text>
            <Text style={[styles.powerCompareValue, { color: npcPower > myPower ? COLORS.RED : COLORS.TEXT_PRIMARY }]}>{npcPower}</Text>
            <Text style={styles.powerCompareLabel}>combat power</Text>
          </View>
        </View>

        {/* Actions */}
        {renderActions()}
      </BottomSheet>

      <CombatRecapModal
        visible={showRecap}
        data={recapData}
        onClose={() => {
          setShowRecap(false);
          setRecapData(null);
          setShowTradePanel(false);
          onDismiss();
          onActionComplete();
        }}
      />
    </>
  );
};

// ── Styles ───────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  engageRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: SPACING.MD },
  engageLabel: { fontSize: 12, fontWeight: '700', letterSpacing: 2, flexShrink: 1, minWidth: 0, marginRight: SPACING.SM },
  statsContainer: { marginBottom: SPACING.LG },
  statRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 10 },
  statLabel: { ...TEXT.ROW_DETAIL, fontSize: 13, width: 80 },
  statBarContainer: { flex: 1, height: 8, backgroundColor: COLORS.BORDER, borderRadius: 4, marginHorizontal: SPACING.SM, overflow: 'hidden' },
  statBarFill: { height: '100%', borderRadius: 4 },
  statValue: { ...TEXT.ROW_TITLE, width: 40, textAlign: 'right' },
  powerCompare: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.BACKGROUND,
    borderRadius: RADIUS.MD,
    padding: SPACING.MD,
    marginBottom: SPACING.LG,
  },
  powerCompareCol: { flex: 1, alignItems: 'center' },
  powerCompareHeader: { ...TEXT.DIM, fontSize: 10, fontWeight: '700', letterSpacing: 1, marginBottom: 2 },
  powerCompareValue: { fontSize: 22, fontWeight: '800' },
  powerCompareLabel: { ...TEXT.DIM, fontSize: 10, marginTop: 2 },
  powerCompareCenter: { flex: 1.2, alignItems: 'center' },
  oddsLabel: { fontSize: 12, fontWeight: '700', textAlign: 'center' },
  oddsSubLabel: { ...TEXT.DIM, fontSize: 10, marginTop: 2 },
  actionsContainer: { gap: 10 },
  actionBtn: { borderRadius: RADIUS.MD, paddingVertical: 14, paddingHorizontal: SPACING.LG, alignItems: 'center' },
  actionBtnText: { fontSize: 16, fontWeight: '700' },
  actionBtnHint: { ...TEXT.DIM, marginTop: 2, textAlign: 'center' },
  disabledButton: { opacity: 0.5 },
  // Trade panel styles
  tradePanelSubtitle: { ...TEXT.DIM, fontStyle: 'italic', marginBottom: SPACING.SM },
  tradeRow: { paddingBottom: SPACING.SM, marginBottom: SPACING.XS, borderBottomWidth: 1, borderBottomColor: COLORS.BORDER },
  tradeRowActions: { flexDirection: 'row', gap: SPACING.SM },
  tradeBtn: { flex: 1, paddingVertical: 8, borderRadius: RADIUS.SM, alignItems: 'center', borderWidth: 1 },
  tradeBtnBuy: { borderColor: COLORS.TEAL },
  tradeBtnSell: { borderColor: COLORS.GOLD },
  tradeBtnText: { ...TEXT.ROW_TITLE },
});
