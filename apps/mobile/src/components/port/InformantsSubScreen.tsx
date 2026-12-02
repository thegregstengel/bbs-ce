/**
 * Port informants (#374) — pay the dock's barflies to tell you who enters
 * THIS sector for N hours: one named captain, or anyone. Tips arrive as
 * private `InformantTip` feed events. Cloaked ships slip past unless your
 * own sensors see through cloaks. The server owns the price sheet; this
 * screen only multiplies it for display.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, TextInput } from 'react-native';
import { informantsList, informantHire, informantDismiss, playerSearch } from '../../../services/actions';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { usePort } from '../../contexts/PortContext';
import { useToast } from '../../contexts/ToastContext';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { LoadingState, Panel, PanelSection, Row, SegmentedTabs, SubScreen } from '../ui';

interface Pricing {
  costPerHour: number;
  anyoneMultiplier: number;
  minHours: number;
  maxHours: number;
  maxActive: number;
}

interface Informant {
  id: string;
  sectorNumber: number;
  portName: string;
  targetPlayerId: string | null;
  targetHandle: string | null;
  cost: number;
  expiresAt: string;
}

interface Props {
  onBack: () => void;
}

const HOUR_CHOICES = [1, 4, 12, 24];

function timeLeft(iso: string): string {
  const ms = Date.parse(iso) - Date.now();
  if (ms <= 0) return 'done';
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return h > 0 ? `${h}h ${m}m left` : `${m}m left`;
}

export const InformantsSubScreen: React.FC<Props> = ({ onBack }) => {
  const { currentPort } = usePort();
  const { playerProfile: profile, refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const [pricing, setPricing] = useState<Pricing | null>(null);
  const [informants, setInformants] = useState<Informant[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [hours, setHours] = useState(4);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Array<{ playerId: string; displayName: string }>>([]);
  const [target, setTarget] = useState<{ playerId: string; displayName: string } | null>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const credits = profile?.credits || 0;

  const load = useCallback(async () => {
    const r = await informantsList();
    if (r.ok) {
      setPricing(r.data.pricing);
      setInformants(r.data.informants);
    } else {
      toast.error('Informants', r.message || 'Unable to reach your informants');
    }
    setLoading(false);
  }, [toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const onSearch = (text: string) => {
    setQuery(text);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    if (text.trim().length < 2) {
      setResults([]);
      return;
    }
    searchTimer.current = setTimeout(async () => {
      const r = await playerSearch({ query: text });
      setResults(r.ok ? r.data.players : []);
    }, 300);
  };

  const hourChoices = pricing ? HOUR_CHOICES.filter((h) => h >= pricing.minHours && h <= pricing.maxHours) : HOUR_CHOICES;
  const cost = pricing
    ? target
      ? pricing.costPerHour * hours
      : Math.ceil(pricing.costPerHour * hours * pricing.anyoneMultiplier)
    : 0;
  const atCap = !!pricing && informants.length >= pricing.maxActive;

  const hire = () => {
    confirm({
      title: 'Hire an informant',
      message: `${cost.toLocaleString()} cr for ${hours}h: report ${
        target ? target.displayName : 'anyone'
      } entering this sector. Paid up front, no refunds.`,
      confirmText: 'Hire',
      onConfirm: async () => {
        setBusy(true);
        try {
          const r = await informantHire({ hours, ...(target ? { targetPlayerId: target.playerId } : {}) });
          if (r.ok) {
            toast.success('Informant hired', 'You will be told who comes through.');
            setTarget(null);
            await Promise.all([load(), refreshProfile()]);
          } else {
            toast.error('No deal', r.message || 'The informant would not take the job');
          }
        } finally {
          setBusy(false);
        }
      },
    });
  };

  const dismiss = (inf: Informant) => {
    confirm({
      title: 'Dismiss informant',
      message: `Stop watching ${inf.portName} (sector ${inf.sectorNumber})? No refund.`,
      confirmText: 'Dismiss',
      destructive: true,
      onConfirm: async () => {
        const r = await informantDismiss({ informantId: inf.id });
        if (r.ok) await load();
        else toast.error('Informants', r.message || 'Unable to dismiss');
      },
    });
  };

  return (
    <SubScreen
      title={currentPort?.name || 'Port'}
      emoji="🕵️"
      subtitle="Informants · the dock crews see every ship that comes in"
      value={`${credits.toLocaleString()} cr`}
      onBack={onBack}
      backLabel="Port"
    >
      {loading ? (
        <LoadingState panels={2} />
      ) : (
        <Panel
          title="Watch this sector"
          emoji="👁️"
          value={`${cost.toLocaleString()} cr`}
          subtitle="One named captain, or anyone at all. Cloaked ships slip past them unless your own sensors see through cloaks."
        >
          <PanelSection title="Who" />
          {target ? (
            <Row emoji="🎯" title={target.displayName} action={{ label: 'Anyone instead', onPress: () => setTarget(null), tone: 'ghost' }} />
          ) : (
            <>
              <Text style={styles.hint}>Anyone (×{pricing?.anyoneMultiplier ?? 2} price) — or search for one captain:</Text>
              <TextInput
                style={styles.input}
                value={query}
                onChangeText={onSearch}
                placeholder="Captain name"
                placeholderTextColor={COLORS.TEXT_PLACEHOLDER}
                autoCapitalize="none"
              />
              {results.slice(0, 5).map((p) => (
                <Row
                  key={p.playerId}
                  title={p.displayName}
                  onPress={() => {
                    setTarget(p);
                    setQuery('');
                    setResults([]);
                  }}
                />
              ))}
            </>
          )}

          <PanelSection title="How long" />
          <SegmentedTabs
            variant="chips"
            tabs={hourChoices.map((h) => ({ id: String(h), label: `${h}h` }))}
            active={String(hours)}
            onChange={(id) => setHours(Number(id))}
          />

          <TouchableOpacity
            style={[styles.actionBtn, (busy || atCap || credits < cost) && styles.actionBtnDisabled]}
            onPress={hire}
            disabled={busy || atCap || credits < cost}
            accessibilityRole="button"
          >
            <Text style={styles.actionBtnText}>
              {atCap ? `On the payroll: ${pricing?.maxActive} max` : `Hire — ${cost.toLocaleString()} cr`}
            </Text>
          </TouchableOpacity>
        </Panel>
      )}

      {informants.length > 0 && (
        <Panel title="On the payroll" emoji="💼" value={informants.length} accent="economy">
          {informants.map((inf) => (
            <Row
              key={inf.id}
              title={`${inf.portName} · sector ${inf.sectorNumber}`}
              detail={`${inf.targetHandle ? `Watching for ${inf.targetHandle}` : 'Watching for anyone'} · ${timeLeft(inf.expiresAt)}`}
              action={{ label: 'Dismiss', onPress: () => dismiss(inf), tone: 'ghost' }}
            />
          ))}
        </Panel>
      )}
    </SubScreen>
  );
};

const styles = StyleSheet.create({
  hint: { ...TEXT.ROW_DETAIL, marginBottom: 6 },
  input: {
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    backgroundColor: COLORS.BACKGROUND,
    borderRadius: RADIUS.SM,
    padding: 10,
    color: COLORS.TEXT_PRIMARY,
    fontSize: 14,
    marginBottom: 6,
  },
  actionBtn: { backgroundColor: COLORS.TEAL, borderRadius: RADIUS.SM, padding: 12, alignItems: 'center', marginTop: SPACING.XS },
  actionBtnDisabled: { opacity: 0.4 },
  actionBtnText: { ...TEXT.BUTTON },
});
