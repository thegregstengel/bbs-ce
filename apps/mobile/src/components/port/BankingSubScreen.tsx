import React, { useState } from 'react';
import { View, Text, StyleSheet, TextInput, TouchableOpacity } from 'react-native';
import { bankDeposit, bankWithdraw } from '../../../services/actions';
import { handleMissionNotifications } from '../../utils/missionNotifications';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { usePort } from '../../contexts/PortContext';
import { useToast } from '../../contexts/ToastContext';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { Panel, Row, SubScreen } from '../ui';
import { usePanelVisible } from '../../contexts/UiLayoutContext';
import { BondsCard } from './BondsCard';

interface BankingSubScreenProps {
  onBack: () => void;
}

/**
 * Banking (3.0 E2): three Panels — Account (balance as value), ONE Transfer
 * (one amount input, Deposit / Withdraw buttons), Bonds (economy, collapsible).
 * The old four-bullet "Banking Information" box is the Account subtitle.
 */
export const BankingSubScreen: React.FC<BankingSubScreenProps> = ({ onBack }) => {
  const { currentPort } = usePort();
  const { playerProfile: profile, updateCredits, refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const bondsVisible = usePanelVisible('port.bonds');
  const [amountText, setAmountText] = useState('');
  const [processing, setProcessing] = useState<string | null>(null);

  const wallet = profile?.credits || 0;
  const bank = profile?.bankCredits || 0;

  const handleDeposit = async () => {
    const amount = parseInt(amountText);
    if (!amount || amount <= 0) {
      toast.error('Invalid Amount', 'Please enter a valid deposit amount');
      return;
    }

    if (amount > wallet) {
      toast.error('Insufficient Funds', 'You do not have enough credits to deposit');
      return;
    }

    confirm({
      title: 'Confirm Deposit',
      message: `Deposit ${amount.toLocaleString()} credits to your bank account? This will be immediately available for withdrawal at any banking facility.`,
      confirmText: 'Deposit',
      onConfirm: async () => {
        try {
          setProcessing('deposit');

          // Optimistic update
          updateCredits(-amount);

          const response = await bankDeposit({ amount });

          if (response.ok) {
            setAmountText('');
            toast.success(
              'Deposit Successful',
              `Deposited ${amount.toLocaleString()} credits. Bank Balance: ${response.data.bankBalance.toLocaleString()} credits`
            );
            handleMissionNotifications(response.data.missionNotifications, toast);
          } else {
            toast.error('Deposit Failed', response.message);
          }
        } catch (err) {
          console.error('Deposit error:', err);
          toast.error('Deposit Failed', 'Unable to complete deposit');
        } finally {
          setProcessing(null);
        }
      },
    });
  };

  const handleWithdraw = async () => {
    const amount = parseInt(amountText);
    if (!amount || amount <= 0) {
      toast.error('Invalid Amount', 'Please enter a valid withdrawal amount');
      return;
    }

    confirm({
      title: 'Confirm Withdrawal',
      message: `Withdraw ${amount.toLocaleString()} credits from your bank account? Credits will be immediately available in your wallet.`,
      confirmText: 'Withdraw',
      onConfirm: async () => {
        try {
          setProcessing('withdraw');

          // Optimistic update
          updateCredits(amount);

          const response = await bankWithdraw({ amount });

          if (response.ok) {
            setAmountText('');
            toast.success(
              'Withdrawal Successful',
              `Withdrew ${amount.toLocaleString()} credits. Bank Balance: ${response.data.bankBalance.toLocaleString()} credits`
            );
            handleMissionNotifications(response.data.missionNotifications, toast);
          } else {
            toast.error('Withdrawal Failed', response.message);
          }
        } catch (err) {
          console.error('Withdrawal error:', err);
          toast.error('Withdrawal Failed', 'Unable to complete withdrawal');
        } finally {
          setProcessing(null);
        }
      },
    });
  };

  return (
    <SubScreen title="Banking" emoji="🏦" subtitle={currentPort?.name || 'Unknown Port'} value={`${bank.toLocaleString()} cr`} onBack={onBack} backLabel="Port">
      <Panel
        title="Account"
        emoji="🏦"
        value={`${bank.toLocaleString()} cr`}
        accent="economy"
        subtitle="Your bank account is accessible from any banking facility. Credits in the bank cannot be lost in combat; deposits and withdrawals are fee-free."
      >
        <Row title="Wallet" value={`${wallet.toLocaleString()} cr`} />
        <Row title="Bank" value={`${bank.toLocaleString()} cr`} />
      </Panel>

      <Panel title="Transfer" emoji="💸" subtitle="Deposit from your wallet, or withdraw to it.">
        <View style={styles.inputGroup}>
          <TextInput
            style={styles.amountInput}
            placeholder="Amount"
            placeholderTextColor={COLORS.TEXT_PLACEHOLDER}
            value={amountText}
            onChangeText={setAmountText}
            keyboardType="numeric"
            editable={!processing}
          />
          <TouchableOpacity
            style={[styles.depositButton, processing === 'deposit' && styles.processingButton]}
            onPress={handleDeposit}
            disabled={!!processing}
            accessibilityRole="button"
          >
            <Text style={styles.depositButtonText}>{processing === 'deposit' ? 'Processing…' : 'Deposit'}</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.withdrawButton, processing === 'withdraw' && styles.processingButton]}
            onPress={handleWithdraw}
            disabled={!!processing}
            accessibilityRole="button"
          >
            <Text style={styles.withdrawButtonText}>{processing === 'withdraw' ? 'Processing…' : 'Withdraw'}</Text>
          </TouchableOpacity>
        </View>
      </Panel>

      {/* Investments — bonds are bought from your bank balance. `port.bonds` is
          this page's one routed panel (3.0 E8): hideable, no order to keep. */}
      {bondsVisible && <BondsCard onBankChanged={() => refreshProfile({ silent: true })} />}
    </SubScreen>
  );
};

const styles = StyleSheet.create({
  inputGroup: { flexDirection: 'row', gap: SPACING.SM, alignItems: 'center' },
  amountInput: {
    flex: 1,
    minWidth: 0,
    backgroundColor: COLORS.BACKGROUND,
    borderRadius: RADIUS.SM,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: COLORS.TEXT_PRIMARY,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    fontSize: 16,
  },
  depositButton: { backgroundColor: COLORS.TEAL, paddingHorizontal: 14, paddingVertical: 10, borderRadius: RADIUS.SM, alignItems: 'center' },
  depositButtonText: { ...TEXT.BUTTON, fontSize: 13 },
  withdrawButton: { borderWidth: 1, borderColor: COLORS.TEAL, paddingHorizontal: 14, paddingVertical: 10, borderRadius: RADIUS.SM, alignItems: 'center' },
  withdrawButtonText: { color: COLORS.TEAL, fontWeight: '700', fontSize: 13 },
  processingButton: { opacity: 0.6 },
});
