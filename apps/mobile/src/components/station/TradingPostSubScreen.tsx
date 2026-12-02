import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, StyleSheet, TextInput, TouchableOpacity } from 'react-native';
import { tradingPostShelf, tradingPostBuy } from '../../../services/actions';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { useToast } from '../../contexts/ToastContext';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { EmptyState, ErrorState, LoadingState, Panel, Row, SubScreen } from '../ui';

interface ShelfItem {
  commodity: string;
  units: number;
  unitPrice: number;
  localPortPrice: number | null;
  volumePerUnit: number;
}

interface Shelf {
  postId: string;
  planetId: string;
  planetName: string;
  level: number;
  ownerHandle: string | null;
  mine: boolean;
  items: ShelfItem[];
  shipHolds: { max: number; used: number } | null;
}

interface TradingPostSubScreenProps {
  /** Posts are PLANET structures — `tradingPosts.shelf/buy` key off the planet. */
  planetId: string;
  stationName: string;
  onBack: () => void;
  /**
   * Owner management (refill / collect the till / upgrade) lives on the
   * planet's Trading Post tab — the one implementation. When the sector's
   * planet tab can reach THIS planet, NavScreen passes a jump to it rather
   * than growing a second copy of those controls here.
   */
  onManage?: () => void;
}

/**
 * A player-built trading post's storefront (3.0 E2: SubScreen + Panels).
 *
 * Until v2.0.16 this screen was an apology: it said the storefront "hasn't
 * opened on next-generation seasons yet". That stopped being true when
 * `tradingPosts.shelf` / `tradingPosts.buy` shipped (#207) — the text simply
 * outlived the gap, and it was the ONLY thing a captain (owner included) saw
 * when they tapped a post in the Stations tab.
 *
 * Every number here is server-priced: the shelf quote is produced by the same
 * domain call the buy transaction charges, and `localPortPrice` is what a port
 * in THIS sector charges, so the discount is legible without the client doing
 * any pricing of its own.
 */
export const TradingPostSubScreen: React.FC<TradingPostSubScreenProps> = ({
  planetId, stationName, onBack, onManage,
}) => {
  const { refreshProfile, playerProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const [shelf, setShelf] = useState<Shelf | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [buying, setBuying] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const response = await tradingPostShelf({ planetId });
      if (response.ok) setShelf(response.data as Shelf);
      else setError(response.message || 'Could not read the shelves');
    } catch (err: any) {
      setError(err?.message || 'Could not read the shelves');
    } finally {
      setLoading(false);
    }
  }, [planetId]);

  useEffect(() => { load(); }, [load]);

  const credits = playerProfile?.credits ?? 0;
  const freeHolds = shelf?.shipHolds ? Math.max(0, shelf.shipHolds.max - shelf.shipHolds.used) : null;

  const handleBuy = (item: ShelfItem, units: number) => {
    if (!units || units <= 0 || buying) return;
    const total = item.unitPrice * units;
    const holdsNeeded = units * (item.volumePerUnit || 1);
    confirm({
      title: 'Confirm Purchase',
      message:
        `Buy ${units} ${item.commodity} from ${shelf?.planetName ?? stationName}?\n\n` +
        `Unit price: ${item.unitPrice.toLocaleString()} cr\n` +
        `Total: ${total.toLocaleString()} cr\n` +
        `Cargo space: ${holdsNeeded} holds\n\n` +
        `The credits go to the owner's till, not their wallet.`,
      confirmText: 'Buy',
      onConfirm: async () => {
        setBuying(item.commodity);
        try {
          const response = await tradingPostBuy({ planetId, commodity: item.commodity, units });
          if (response.ok) {
            toast.success(
              'Purchase Complete',
              `Bought ${response.data.units} ${item.commodity} at ${response.data.unitPrice.toLocaleString()} cr — ` +
                `${response.data.total.toLocaleString()} cr total. ${response.data.remainingStock.toLocaleString()} left on the shelf.`
            );
            await Promise.all([load(), refreshProfile()]);
          } else {
            toast.error('Purchase Failed', response.message || 'Unable to buy from this post.');
          }
        } catch (err: any) {
          toast.error('Purchase Failed', err?.message || 'Unable to buy from this post.');
        } finally {
          setBuying(null);
        }
      },
    });
  };

  const subtitle = `🏪 Player Trading Post${shelf ? ` · Level ${shelf.level}` : ''}${shelf?.ownerHandle ? ` · ${shelf.ownerHandle}` : ''}`;

  return (
    <SubScreen
      title={shelf?.planetName ?? stationName}
      subtitle={subtitle}
      value={freeHolds !== null ? `${freeHolds.toLocaleString()} / ${(shelf?.shipHolds?.max ?? 0).toLocaleString()} holds` : `${credits.toLocaleString()} cr`}
      onBack={onBack}
      backLabel="Ports"
    >
      {loading && !shelf ? (
        <LoadingState panels={2} />
      ) : error ? (
        <ErrorState message={error} onRetry={load} />
      ) : (
        <>
          {shelf?.mine && (
            <Panel
              title="This is your post"
              emoji="🏪"
              accent="attention"
              subtitle="You can't buy from your own shelves — the takings already land in your till. Restock it from planet storage, collect the till and upgrade it from the planet's Trading Post tab."
            >
              {onManage && <Row emoji="🛠️" title="Manage this post" detail="Restock · collect the till · upgrade" onPress={onManage} />}
            </Panel>
          )}

          <Panel title="Shelves" emoji="📦" value={`${credits.toLocaleString()} cr`} accent="economy">
            {(shelf?.items.length ?? 0) === 0 ? (
              <EmptyState text="The shelves are bare right now. The owner restocks from planet storage, and the 4-hour tick refills the counter — check back later." />
            ) : (
              shelf!.items.map((item) => (
                <ShelfRow
                  key={item.commodity}
                  item={item}
                  credits={credits}
                  freeHolds={freeHolds}
                  disabled={!!shelf?.mine}
                  busy={buying === item.commodity}
                  onBuy={(units) => handleBuy(item, units)}
                />
              ))
            )}
          </Panel>
        </>
      )}
    </SubScreen>
  );
};

interface ShelfRowProps {
  item: ShelfItem;
  credits: number;
  freeHolds: number | null;
  disabled: boolean;
  busy: boolean;
  onBuy: (units: number) => void;
}

const ShelfRow: React.FC<ShelfRowProps> = ({ item, credits, freeHolds, disabled, busy, onBuy }) => {
  const [amount, setAmount] = useState('');
  const volume = item.volumePerUnit || 1;
  const affordable = item.unitPrice > 0 ? Math.floor(credits / item.unitPrice) : 0;
  const fitting = freeHolds === null ? item.units : Math.floor(freeHolds / volume);
  const maxBuy = Math.max(0, Math.min(item.units, affordable, fitting));
  // The comparison that makes the shop legible: a post undercuts the port in
  // its own sector, and the server proves the round trip back can't profit.
  const discountPct =
    item.localPortPrice && item.localPortPrice > 0
      ? Math.round((1 - item.unitPrice / item.localPortPrice) * 100)
      : null;

  const detail = [
    `Stock: ${item.units.toLocaleString()} · ${volume} hold${volume === 1 ? '' : 's'} per unit`,
    item.localPortPrice !== null
      ? `Local port charges ${item.localPortPrice.toLocaleString()} cr${discountPct !== null && discountPct > 0 ? ` — ${discountPct}% cheaper here` : ''}`
      : '',
    disabled ? 'Your own stock — sold to visiting captains.' : '',
  ].filter(Boolean).join('\n');

  return (
    <View style={styles.item}>
      <Row
        title={item.commodity.charAt(0).toUpperCase() + item.commodity.slice(1)}
        detail={detail}
        value={`${item.unitPrice.toLocaleString()} cr`}
      />
      {!disabled && (
        <View style={styles.buyRow}>
          <TextInput
            style={styles.amountInput}
            placeholder="Amount"
            placeholderTextColor={COLORS.TEXT_PLACEHOLDER}
            value={amount}
            onChangeText={setAmount}
            keyboardType="numeric"
            editable={!busy}
          />
          <TouchableOpacity style={styles.maxButton} disabled={busy} onPress={() => setAmount(String(maxBuy))} accessibilityRole="button">
            <Text style={styles.maxButtonText}>Max</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.buyButton, (busy || maxBuy === 0) && styles.buttonDisabled]}
            disabled={busy || maxBuy === 0}
            onPress={() => onBuy(parseInt(amount, 10) || 0)}
            accessibilityRole="button"
          >
            <Text style={styles.buyButtonText}>{busy ? 'Buying…' : 'Buy'}</Text>
          </TouchableOpacity>
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  item: { paddingBottom: SPACING.SM, borderBottomWidth: 1, borderBottomColor: COLORS.BORDER, marginBottom: SPACING.XS },
  buyRow: { flexDirection: 'row', alignItems: 'center', marginTop: SPACING.XS },
  amountInput: {
    flex: 1,
    minWidth: 0,
    backgroundColor: COLORS.BACKGROUND,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    borderRadius: RADIUS.SM,
    color: COLORS.TEXT_PRIMARY,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
  },
  maxButton: { marginLeft: SPACING.SM, paddingHorizontal: 12, paddingVertical: 9, borderRadius: RADIUS.SM, borderWidth: 1, borderColor: COLORS.BORDER },
  maxButtonText: { color: COLORS.TEXT_SECONDARY, fontSize: 13, fontWeight: '600' },
  buyButton: { marginLeft: SPACING.SM, paddingHorizontal: 16, paddingVertical: 9, borderRadius: RADIUS.SM, backgroundColor: COLORS.TEAL },
  buyButtonText: { ...TEXT.BUTTON, fontSize: 13 },
  buttonDisabled: { opacity: 0.4 },
});
