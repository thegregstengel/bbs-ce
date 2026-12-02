import React, { useState } from 'react';
import { StyleSheet, Text } from 'react-native';
import { corpsBank } from '../../../services/actions';
import { useCorporation } from '../../contexts/CorporationContext';
import { useToast } from '../../contexts/ToastContext';
import { COLORS, TEXT } from '../../theme';
import { PlanetListCard } from '../PlanetListCard';
import { ActionButton, ChoiceChips, TextField, TextLink } from '../ship/controls';
import { EmptyState, Panel, Row } from '../ui';
import { LayoutPanels } from '../../contexts/UiLayoutContext';
import { corpLedgerAmountSign, describeCorpLedgerEntry } from './corpLedgerText';

/**
 * Comms › Corp › Assets (3.0 E6a, #512) — what the corporation OWNS.
 * Corp Planets (PlanetListCard, corp scope) · Banking (deposit/withdraw) ·
 * Corporation Ledger (every bank movement and management action).
 * Registry keys `corps.planets` / `corps.banking` / `corps.ledger`.
 *
 * The corp SHIP POOL is not here: it is a per-starbase surface
 * (`CorpShipPoolCard` takes a planetId; donate/claim require co-location),
 * so it stays on the planet's Ships panel.
 *
 * Handlers moved verbatim from the Ship-tab member view.
 */
export const CorpAssetsTab: React.FC = () => {
  const { toast } = useToast();
  const {
    corporation: corpData,
    recentLogs: corpLogs,
    refreshCorp,
    ledger: corpLedger,
    ledgerCursor: corpLedgerCursor,
    ledgerLoading: corpLedgerLoading,
    loadMoreLedger: loadMoreCorpLedger,
  } = useCorporation();
  // Banking inline
  const [bankingAction, setBankingAction] = useState<'deposit' | 'withdraw'>('deposit');
  const [bankingAmount, setBankingAmount] = useState('');

  if (!corpData) return null;

  const handleBanking = async () => {
    const amount = parseInt(bankingAmount);
    if (!amount || amount <= 0) {
      toast.error('Error', 'Please enter a valid amount');
      return;
    }
    try {
      const response = await corpsBank({ action: bankingAction, amount });
      if (response.ok) {
        toast.success('Success', `Successfully ${bankingAction}ed ${amount} credits`);
        setBankingAmount('');
        // Reload the treasury now — the corp view otherwise waits for a
        // corp-lane live event, which a flaky socket may never deliver.
        refreshCorp();
      } else {
        toast.error('Error', response.message || `Failed to ${bankingAction} credits`);
      }
    } catch (error) {
      toast.error('Error', `Failed to ${bankingAction} credits`);
    }
  };

  // THROUGH the player's `comms` layout (3.0 E8, #514).
  return (
    <LayoutPanels tab="comms" renderers={{
      /* Corp planet inventory — Epic #830 / #812 */
      'corps.planets': () => (
      <Panel title="Corp Planets" emoji="🪐" accent="economy" collapsible storageKey="corps.planets">
        <PlanetListCard scope="corp" bare />
      </Panel>
      ),
      /* Banking */
      'corps.banking': () => (
      <Panel title="Banking" emoji="🏦" value={`${corpData.bank.credits.toLocaleString()} cr`} accent="economy" collapsible storageKey="corps.banking">
        <ChoiceChips
          options={[
            { key: 'deposit', label: 'Deposit' },
            { key: 'withdraw', label: 'Withdraw' },
          ]}
          value={bankingAction}
          onChange={setBankingAction}
        />
        <TextField placeholder="Amount" value={bankingAmount} onChangeText={setBankingAmount} keyboardType="numeric" />
        <ActionButton label={bankingAction === 'deposit' ? 'Deposit' : 'Withdraw'} onPress={() => void handleBanking()} />
      </Panel>
      ),
      /* Ledger (gap #27). Every bank movement and every management action,
         in the order they happened. Members-only server-side. */
      'corps.ledger': () => (
      <Panel title="Corporation Ledger" emoji="📒" value={corpLedger.length > 0 ? `${corpLedger.length}` : undefined} accent="economy" collapsible storageKey="corps.ledger" defaultCollapsed>
        {corpLedger.length === 0 ? (
          corpLogs.length === 0 ? <EmptyState text="Nothing recorded yet." /> : null
        ) : (
          <>
            {corpLedger.map((entry) => {
              const sign = corpLedgerAmountSign(entry);
              return (
                <Row
                  key={entry.id}
                  title={`${entry.actorHandle ? `${entry.actorHandle} ` : ''}${describeCorpLedgerEntry(entry)}`}
                  detail={new Date(entry.at).toLocaleString()}
                  value={
                    sign ? (
                      <Text style={[styles.ledgerAmount, sign === 'in' ? styles.ledgerIn : styles.ledgerOut]}>
                        {sign === 'in' ? '+' : '−'}
                        {Math.abs(entry.amount ?? 0).toLocaleString()}
                      </Text>
                    ) : undefined
                  }
                />
              );
            })}
            {corpLedgerCursor !== null && <TextLink label={corpLedgerLoading ? 'Loading…' : 'Load older entries'} onPress={loadMoreCorpLedger} disabled={corpLedgerLoading} style={styles.loadMore} />}
          </>
        )}
        {/* Legacy (Firestore) seasons still serve the old subcollection —
            keep rendering it there so nothing regresses pre-cutover. */}
        {corpLedger.length === 0 &&
          corpLogs.length > 0 &&
          corpLogs.slice(0, 10).map((log) => (
            <Row
              key={log.id}
              title={`${log.playerName} - ${log.data.action}${log.data.amount ? ` (${log.data.amount} credits)` : ''}`}
              detail={log.timestamp?.seconds ? new Date(log.timestamp.seconds * 1000).toLocaleTimeString() : ''}
            />
          ))}
      </Panel>
      ),
    }} />
  );
};

const styles = StyleSheet.create({
  ledgerAmount: { ...TEXT.PANEL_VALUE, marginLeft: 8 },
  ledgerIn: { color: COLORS.TEAL },
  ledgerOut: { color: COLORS.RED },
  loadMore: { alignSelf: 'center', paddingVertical: 6 },
});
