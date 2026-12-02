import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  TextInput,
  ActivityIndicator,
} from 'react-native';
import { accountDelete, accountGetProfileName } from '../../../services/actions';
import { COLORS, RADIUS, SPACING, SURFACE, TEXT, withAlpha } from '../../theme';
import { BoundedModalCard } from '../ui';

interface DeleteAccountModalProps {
  visible: boolean;
  onClose: () => void;
  /** Called after the server confirms deletion — the screen signs out. */
  onDeleted: () => void;
}

/**
 * Self-service account deletion (Play Store compliance) — per-env (pg)
 * builds only; SettingsScreenV2 shows the legacy support note on classic
 * builds. Two steps: what-happens explanation → name-typed confirmation
 * (repo doctrine for destructive ops). The server rule: type your captain
 * name exactly — or the literal DELETE if the account has no profile yet
 * (mirrors DELETE_CONFIRM_LITERAL in @bbs/contracts, which the RN bundle
 * doesn't import at runtime).
 *
 * 3.0 E5: on BoundedModalCard with the danger accent; the typed confirm and
 * both steps are unchanged.
 */
export const DeleteAccountModal: React.FC<DeleteAccountModalProps> = ({ visible, onClose, onDeleted }) => {
  const [step, setStep] = useState<'explain' | 'confirm'>('explain');
  const [expected, setExpected] = useState<string>('DELETE');
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    setStep('explain');
    setTyped('');
    setError(null);
    // The confirm phrase is the server's copy of the captain name — the pg
    // profile, not the Firebase Auth displayName, so the typed text always
    // matches what the server checks.
    accountGetProfileName().then((r) => {
      setExpected(r?.ok && r.data?.displayName ? r.data.displayName : 'DELETE');
    });
  }, [visible]);

  const handleDelete = async () => {
    if (busy || typed !== expected) return;
    setBusy(true);
    setError(null);
    const r = await accountDelete({ confirmText: typed });
    setBusy(false);
    if (r?.ok) onDeleted();
    else setError(r?.message ?? 'Account deletion failed — please try again.');
  };

  const footer = step === 'explain' ? (
    <>
      <TouchableOpacity style={styles.dangerButton} onPress={() => setStep('confirm')} accessibilityRole="button" accessibilityLabel="Continue">
        <Text style={styles.dangerButtonText}>Continue</Text>
      </TouchableOpacity>
      <TouchableOpacity style={styles.cancelButton} onPress={onClose} accessibilityRole="button" accessibilityLabel="Cancel">
        <Text style={styles.cancelButtonText}>Cancel</Text>
      </TouchableOpacity>
    </>
  ) : (
    <>
      <TouchableOpacity
        style={[styles.dangerButton, (typed !== expected || busy) && styles.dangerButtonDisabled]}
        onPress={handleDelete}
        disabled={typed !== expected || busy}
        accessibilityRole="button"
        accessibilityLabel="Delete My Account Forever"
      >
        {busy ? (
          <ActivityIndicator color={COLORS.RED} />
        ) : (
          <Text style={styles.dangerButtonText}>Delete My Account Forever</Text>
        )}
      </TouchableOpacity>
      <TouchableOpacity style={styles.cancelButton} onPress={onClose} disabled={busy} accessibilityRole="button" accessibilityLabel="Cancel">
        <Text style={styles.cancelButtonText}>Cancel</Text>
      </TouchableOpacity>
    </>
  );

  return (
    <BoundedModalCard
      visible={visible}
      {...(busy ? { dismissable: false as const } : { onClose })}
      closeLabel="Cancel"
      overlayColor={COLORS.SCRIM_HEAVY}
      cardStyle={styles.card}
      bodyStyle={styles.body}
      header={
        <View style={styles.header}>
          <Text style={styles.icon}>⚠️</Text>
          <Text style={styles.title}>DELETE ACCOUNT</Text>
        </View>
      }
      footer={<View style={styles.footer}>{footer}{error ? <Text style={styles.error}>{error}</Text> : null}</View>}
    >
      {step === 'explain' ? (
        <>
          <Text style={styles.bodyText}>This permanently deletes:</Text>
          <View style={styles.list}>
            <Text style={styles.listItem}>• Your login — you will be signed out and cannot sign back in</Text>
            <Text style={styles.listItem}>• Your personal data — email, display name, devices, notification settings</Text>
          </View>
          <Text style={styles.bodyText}>What remains (anonymized):</Text>
          <View style={styles.list}>
            <Text style={styles.listItem}>• Aggregate game history — season records, stats, and leaderboard entries, no longer linked to you personally</Text>
          </View>
          <Text style={styles.bodyStrong}>
            If you are in a season, you will leave it first. This cannot be undone.
          </Text>
        </>
      ) : (
        <>
          <Text style={styles.bodyText}>
            To confirm, type <Text style={styles.expectedText}>{expected}</Text> exactly:
          </Text>
          <TextInput
            style={styles.input}
            value={typed}
            onChangeText={setTyped}
            placeholder={expected}
            placeholderTextColor={COLORS.TEXT_PLACEHOLDER}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!busy}
            accessibilityLabel="Type your captain name to confirm"
          />
        </>
      )}
    </BoundedModalCard>
  );
};

const styles = StyleSheet.create({
  card: {
    ...SURFACE.modal,
    maxWidth: 420,
    padding: SPACING.XL - 4,
    borderLeftWidth: 3,
    borderLeftColor: COLORS.RED,
  },
  header: { alignItems: 'center', marginBottom: SPACING.MD },
  body: { alignItems: 'center' },
  footer: { marginTop: SPACING.XS },
  icon: { fontSize: 34, marginBottom: 6 },
  title: { color: COLORS.RED, fontSize: 20, fontWeight: '800', letterSpacing: 2 },
  bodyText: { ...TEXT.BODY, fontSize: 14, textAlign: 'center', marginBottom: SPACING.SM, lineHeight: 20 },
  bodyStrong: {
    color: COLORS.RED,
    fontSize: 13,
    textAlign: 'center',
    marginTop: 4,
    marginBottom: SPACING.MD,
    lineHeight: 19,
    fontWeight: '600',
  },
  list: { alignSelf: 'stretch', marginBottom: SPACING.MD },
  listItem: { ...TEXT.ROW_DETAIL, fontSize: 13, lineHeight: 19, marginBottom: 4 },
  expectedText: { color: COLORS.RED, fontWeight: '700' },
  input: {
    alignSelf: 'stretch',
    backgroundColor: COLORS.BACKGROUND,
    borderWidth: 1,
    borderColor: withAlpha(COLORS.RED, 0.4),
    borderRadius: RADIUS.SM,
    paddingHorizontal: SPACING.MD,
    paddingVertical: 10,
    color: COLORS.TEXT_PRIMARY,
    fontSize: 15,
    marginBottom: SPACING.SM,
  },
  dangerButton: {
    alignSelf: 'stretch',
    backgroundColor: withAlpha(COLORS.RED, 0.12),
    borderWidth: 1,
    borderColor: withAlpha(COLORS.RED, 0.45),
    borderRadius: RADIUS.MD,
    paddingVertical: SPACING.MD,
    alignItems: 'center',
    marginTop: 4,
    minHeight: 46,
    justifyContent: 'center',
  },
  dangerButtonDisabled: { opacity: 0.4 },
  dangerButtonText: { color: COLORS.RED, fontSize: 15, fontWeight: '700' },
  cancelButton: {
    alignSelf: 'stretch',
    borderRadius: RADIUS.MD,
    paddingVertical: SPACING.MD,
    alignItems: 'center',
    marginTop: SPACING.SM,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
  },
  cancelButtonText: { ...TEXT.ROW_DETAIL, fontSize: 14, fontWeight: '500' },
  error: { color: COLORS.RED, fontSize: 12, marginTop: SPACING.MD, textAlign: 'center' },
});

export default DeleteAccountModal;
