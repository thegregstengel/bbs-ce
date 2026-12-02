import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { FAVORITE_TAG_MAX_LENGTH, normalizeFavoriteTag } from '@bbs/domain';
import { CHART_LAYERS, CHART_LAYER_MIN_LEVEL } from '@bbs/contracts/schemas';
import { trpc } from '../../../services/backend';
import { ordnanceAttack, ordnanceAttackPreview } from '../../../services/actions';
import { useToast } from '../../contexts/ToastContext';
import { chartStore, type ChartStore } from '../../../services/chart';
import { useNavActions } from '../../hooks/useNavActions';
import { COLORS, RADIUS, SPACING, SURFACE, TEXT } from '../../theme';
import { sectorActions, turnsLabel, hopsLabel, type BuyVisitSlot, type ScanRadius, type SectorAction, type WarpQuote } from '../../utils/chart/actions';
import { formatAge } from '../../utils/chart/age';
import { portHeading, priceLines, priceText } from '../../utils/chart/prices';
import { controlLine } from '../../utils/chart/control';
import { visibleLayers } from '../../utils/chart/layers';
import { routeText, type ChartOverlay } from '../../utils/chart/route';
import { ageLine, contactsLine, poiLine, regionChip, sectorFacts, type PeekRow } from '../../utils/chart/sectorFacts';
import { BoundedModalCard, Button, Chips, Field, KV, Note } from '../ui';
import { ChartCanvas, type ChartCanvasHandle } from './ChartCanvas';

/**
 * SectorDetail (3.0 E11 leg 3, starnav-spec v1.0 §6) — THE one sector sheet.
 * Chart taps (panel + full screen), Contacts-row taps and Sector Peek all
 * open this card (leg 4 retired the ScannerCard + Bridge scan surfaces). It shows what
 * the chart knows at the captain's layers, with age, and offers the §6
 * actions `sectorActions` decides apply — each a button with its cost.
 *
 * Every action backs onto the EXISTING write path: Move / Peek through the
 * NavScreen handlers (props), Warp / Tesseract / Scan / Beacon / Wormhole /
 * ★-tag-note through hooks/useNavActions (the same copy the panels use).
 * After any action the caller refreshes the chart (`onChanged`).
 */

export interface SectorDetailTarget {
  number: number;
}

/** `ordnance.attackPreview` — the SERVER's maths; the sheet never estimates odds. */
interface OrdnancePreview {
  stacks: Array<{ kind: string; name: string; quantity: number }>;
  hostileUnits: number;
  playerPower: number;
  ordnancePower: number;
  winChance: number;
  swing: number;
  turnCost: number;
  canAttack: boolean;
  blockedReason: string | null;
}

export interface SectorDetailProps {
  target: SectorDetailTarget | null;
  onClose: () => void;
  store?: ChartStore;
  /** The captain's current sector number and its id (the seam's sector id). */
  here: number;
  hereSectorId: string;
  /** Neighbor sector ids out of `here` (adjacency + the id `onMove` takes). */
  neighbors: ReadonlyArray<string>;
  /** Neighbor ids the captain has visited (prod visit knowledge without the chart). */
  visitedNeighborIds?: ReadonlySet<string>;
  turns: number;
  connected: boolean;
  warpInstalled: boolean;
  tesseractInstalled: boolean;
  wormholes: ReadonlyArray<{ id: string; name: string; stability?: string; destination?: string | null }>;
  beaconsAboard: number | null;
  /** The captain's saved note for the target (sectorNotes), if any. */
  note?: { favorite: boolean; note: string; tag?: string | null } | null;
  /** The radius-1 peek for `here`: row for the target when cached. */
  peek: { loading: boolean; cached: boolean; row: PeekRow | null; hint: string | null };
  /** Leg 6: "Buy the visit" — passed only while docked where intel is sold (§9 Q1a). */
  buyVisit?: BuyVisitSlot;
  onMove: (sectorId: string) => void;
  onPeek: (sectorId: string) => void;
  /** After a warp / tesseract jump (the screen reloads + surfaces encounters). */
  onWarped: (data: any) => void;
  /** After a scan / beacon / transit / note — the screen reloads what it shows. */
  onChanged: (what: 'scan' | 'beacon' | 'transit' | 'note' | 'intel' | 'ordnance') => void;
  /** Route + scan rings drawn on the chart(s). */
  overlay: ChartOverlay | null;
  onOverlayChange: (overlay: ChartOverlay | null) => void;
}

const PREVIEW_HEIGHT = 170;

/** `nav.warpPreview` → the matrix's quote (null on failure; the matrix then hides warp/plan). */
async function fetchQuote(toSector: number): Promise<WarpQuote | null> {
  try {
    const r = await trpc.nav.warpPreview.query({ toSector });
    return {
      reachable: r.reachable,
      visited: r.visited,
      allowed: r.allowed ?? r.visited,
      distance: r.distance,
      cost: r.cost,
      tesseractCost: r.tesseractCost,
      canAfford: r.canAfford,
      tesseractCanAfford: r.tesseractCanAfford,
      routeMasked: r.routeMasked ?? r.route.map((n) => (n < 0 ? null : n)),
    };
  } catch {
    return null;
  }
}

export const SectorDetail: React.FC<SectorDetailProps> = (props) => {
  const { target, onClose, store = chartStore, here, hereSectorId, neighbors, turns, connected, peek, overlay, onOverlayChange } = props;
  const chart = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const { executeWarp, transitWormhole, deployBeacon, saveNote, scan, buyVisit } = useNavActions();
  const n = target?.number ?? null;
  const isHere = n === here;

  const neighborId = useMemo(() => (n == null ? null : neighbors.find((id) => (String(id).split('-').pop() || id) === String(n)) ?? null), [neighbors, n]);
  const adjacent = neighborId != null;

  // ── warpPreview on open (a free query): visited / reachable / cost / route ──
  const [quote, setQuote] = useState<WarpQuote | null | 'loading'>(null);
  // Bumped after a bought visit: the sector is visited now, so the quote offers Warp.
  const [quoteNonce, setQuoteNonce] = useState(0);
  useEffect(() => {
    if (n == null || isHere) {
      setQuote(null);
      return;
    }
    let live = true;
    setQuote('loading');
    void fetchQuote(n).then((q) => {
      if (live) setQuote(q);
    });
    return () => {
      live = false;
    };
  }, [n, isHere, here, quoteNonce]);

  // ── hostile ordnance in my own sector (the retired Bridge deployables modal's attack) ──
  const { toast, confirm } = useToast();
  const [ordnance, setOrdnance] = useState<OrdnancePreview | null>(null);
  const [ordnanceNonce, setOrdnanceNonce] = useState(0);
  useEffect(() => {
    setOrdnance(null);
    if (n == null || !isHere) return;
    let live = true;
    void ordnanceAttackPreview().then((r: any) => {
      if (live && r?.ok && (r.data?.hostileUnits ?? 0) > 0) setOrdnance(r.data as OrdnancePreview);
    });
    return () => {
      live = false;
    };
  }, [n, isHere, ordnanceNonce]);

  // ── per-open UI state ──
  const [open, setOpen] = useState<'plan' | 'scan' | 'beacon' | 'note' | 'ordnance' | null>(null);
  /** The last scan's sensor hint (deployables below the detection level). */
  const [scanHint, setScanHint] = useState<string | null>(null);
  const [radius, setRadius] = useState<ScanRadius | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [beaconName, setBeaconName] = useState('');
  const [noteDraft, setNoteDraft] = useState('');
  const [tagDraft, setTagDraft] = useState('');
  const [favDraft, setFavDraft] = useState(false);
  useEffect(() => {
    setOpen(null);
    setRadius(null);
    setBusy(null);
    setBeaconName('');
    setScanHint(null);
  }, [n]);

  const row = n != null ? chart.byNumber.get(n) ?? null : null;
  const sweepRow = n != null ? chart.meta?.sweep?.sectors.find((s) => s.number === n) ?? null : null;
  const peekRow = n != null && peek.row && peek.row.sectorId === String(n) ? peek.row : null;
  const now = Date.now();
  const facts = useMemo(
    () =>
      n == null
        ? null
        : sectorFacts({
            number: n,
            here,
            chart: row,
            sweep: sweepRow,
            peek: peekRow,
            note: props.note ?? null,
            hops: adjacent ? 1 : quote && quote !== 'loading' && quote.reachable ? quote.distance : null,
            nowIso: new Date(now).toISOString(),
          }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [n, here, row, sweepRow, peekRow, props.note, adjacent, quote],
  );

  // Seed the note editor from the saved note whenever the sheet (re)targets.
  useEffect(() => {
    setNoteDraft(props.note?.note ?? '');
    setTagDraft(props.note?.tag ?? row?.favoriteTag ?? '');
    setFavDraft(props.note?.favorite ?? row?.favorite ?? false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [n, props.note]);

  const visitedKnown = !!row?.visited || (neighborId != null && !!props.visitedNeighborIds?.has(neighborId));
  const actions = useMemo<SectorAction[]>(
    () =>
      n == null
        ? []
        : sectorActions({
            target: n,
            here,
            adjacent,
            visited: visitedKnown,
            quote,
            warpInstalled: props.warpInstalled,
            tesseractInstalled: props.tesseractInstalled,
            turns,
            connected,
            peekCached: peek.cached,
            wormholes: props.wormholes,
            beaconsAboard: props.beaconsAboard,
            ...(props.buyVisit ? { buyVisit: props.buyVisit } : {}),
            hostileOrdnance: ordnance ? { units: ordnance.hostileUnits, turnCost: ordnance.turnCost, canAttack: ordnance.canAttack, blockedReason: ordnance.blockedReason } : null,
          }),
    [n, here, adjacent, visitedKnown, quote, props.warpInstalled, props.tesseractInstalled, turns, connected, peek.cached, props.wormholes, props.beaconsAboard, props.buyVisit, ordnance],
  );

  // Scan rings: drawn while a radius is picked; cleared when the picker closes.
  useEffect(() => {
    if (open === 'scan' && radius) onOverlayChange({ ...(overlay ?? {}), scanRings: radius });
    else if (overlay?.scanRings) onOverlayChange({ ...overlay, scanRings: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, radius]);

  const close = () => {
    if (overlay?.scanRings) onOverlayChange({ ...overlay, scanRings: null });
    onClose();
  };

  if (!target || !facts || n == null) return null;

  const resolvedQuote = quote && quote !== 'loading' ? quote : null;

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
    } finally {
      setBusy(null);
    }
  };

  const onAction = (a: SectorAction) => {
    switch (a.kind) {
      case 'move':
        if (!neighborId) return;
        close();
        props.onMove(neighborId);
        return;
      case 'peek':
        if (neighborId) props.onPeek(neighborId);
        return;
      case 'warp':
      case 'tesseract': {
        const tesseract = a.kind === 'tesseract';
        void run(a.key, async () => {
          const data = await executeWarp(String(n), tesseract, 'chart');
          if (!data) return;
          onOverlayChange(null);
          onClose();
          props.onWarped(data);
        });
        return;
      }
      case 'plan':
        if (!resolvedQuote) return;
        setOpen('plan');
        onOverlayChange({ ...(overlay ?? {}), route: { from: here, hops: resolvedQuote.routeMasked } });
        return;
      case 'scan':
        setOpen(open === 'scan' ? null : 'scan');
        if (!radius) setRadius(1);
        return;
      case 'beacon':
        setOpen(open === 'beacon' ? null : 'beacon');
        return;
      case 'wormhole': {
        const w = props.wormholes.find((x) => x.id === a.wormholeId);
        if (!w) return;
        close();
        transitWormhole(w, () => props.onChanged('transit'));
        return;
      }
      case 'note':
        setOpen(open === 'note' ? null : 'note');
        return;
      case 'ordnance':
        setOpen(open === 'ordnance' ? null : 'ordnance');
        return;
      case 'buyVisit':
        buyVisit(n, a.credits ?? props.buyVisit?.price ?? 0, (bought) => {
          void store.refresh();
          props.onChanged('intel');
          if (bought) setQuoteNonce((x) => x + 1);
        });
        return;
    }
  };

  const doScan = () => {
    if (!radius) return;
    void run('scan', async () => {
      const res = await scan(hereSectorId, radius);
      if (!res) return;
      setOpen(null);
      setRadius(null);
      // Deployables below the detection level: say what would reveal them.
      setScanHint(res.sensors && !res.sensors.deployablesVisible ? res.sensors.hint : null);
      setOrdnanceNonce((x) => x + 1);
      props.onChanged('scan');
    });
  };

  /** Clear the hostile ordnance here (ordnance.attack) — the confirm quotes the SERVER's odds. */
  const doAttackOrdnance = () => {
    const p = ordnance;
    if (!p || !p.canAttack) return;
    const odds = Math.round(p.winChance * 100);
    confirm({
      title: 'Attack Hostile Ordnance',
      message:
        `Engage ${p.hostileUnits} hostile unit${p.hostileUnits === 1 ? '' : 's'} ` +
        `(${p.stacks.map((s) => `${s.quantity}× ${s.name}`).join(', ')})?\n\n` +
        `Win chance: ${odds}% (±${Math.round(p.swing * 100)}% on the roll)\n` +
        `Cost: ${turnsLabel(p.turnCost)}\n\n` +
        'Win and every hostile stack here is destroyed. Lose and you shed fighters, shields and hull — a bad enough roll destroys your ship.',
      confirmText: 'Attack',
      destructive: true,
      onConfirm: async () => {
        setBusy('ordnance');
        try {
          const res: any = await ordnanceAttack();
          if (!res?.ok) {
            toast.error('Attack Failed', res?.message || 'Unable to attack the ordnance');
            return;
          }
          const o = res.data;
          if (o.shipDestroyed) toast.error('Ship Destroyed', 'The field beat you — your escape pod fired.');
          else if (o.won) toast.success('Sector Cleared', `${o.destroyedUnits} hostile unit${o.destroyedUnits === 1 ? '' : 's'} destroyed.`);
          else toast.warning('Beaten Back', `Lost ${o.losses.fighters} fighters and ${o.losses.shields} shields${o.losses.hullDamage > 0 ? ` · ${o.losses.hullDamage} hull` : ''}. Odds rolled: ${Math.round(o.winChance * 100)}%.`);
          setOpen(null);
          setOrdnanceNonce((x) => x + 1);
          props.onChanged('ordnance');
        } finally {
          setBusy(null);
        }
      },
    });
  };

  const doBeacon = () => {
    void run('beacon', async () => {
      if (await deployBeacon(hereSectorId, beaconName)) {
        setOpen(null);
        setBeaconName('');
        props.onChanged('beacon');
      }
    });
  };

  const doSaveNote = (favorite: boolean) => {
    void run('note', async () => {
      const tag = favorite ? tagDraft : '';
      const ok = await saveNote(String(n), { favorite, note: noteDraft, tag });
      if (!ok) return;
      setFavDraft(favorite);
      store.patchSector(n, { favorite, favoriteTag: favorite ? normalizeFavoriteTag(tagDraft) : null, hasNote: noteDraft.trim().length > 0 });
      props.onChanged('note');
    });
  };

  // ── body facts ──
  const chip = regionChip(facts);
  const poi = poiLine(facts);
  const contacts = contactsLine(facts);
  // Price memory (L3, leg 5): the captain's own quotes + Exchange refreshes, aged.
  const prices = priceLines(row?.prices, now);
  const portCount = new Set(prices.map((p) => p.portId)).size;
  const portsUnlocked = (chart.meta?.layersUnlocked ?? []).includes('ports');
  const marks: string[] = [];
  if (facts.favorite) marks.push(facts.tag ? `★ ${facts.tag}` : '★ starred');
  if (facts.hasNote) marks.push('✎ note');
  // Control (memo reply 4): "Yours: …" (live) / "Enemy held …, 2 h ago" (as last seen) / "Contested — …".
  // Without a chart row (a peek-only sector) fall back to the old ownership marks.
  const control = row ? controlLine(row, now) : null;
  if (!row) {
    if (facts.ownedPlanets) marks.push(`${facts.ownedPlanets} planet${facts.ownedPlanets === 1 ? '' : 's'} yours`);
    if (facts.corpPlanets) marks.push(`${facts.corpPlanets} corp planet${facts.corpPlanets === 1 ? '' : 's'}`);
    if (facts.portsHeld) marks.push(`${facts.portsHeld} port${facts.portsHeld === 1 ? '' : 's'} held`);
  }

  const footerActions = actions;
  const disabledReasons = footerActions.filter((a) => a.disabled && a.disabled !== 'Plotting…').map((a) => `${a.label}: ${a.disabled}`);

  // Mini chart preview for the route / rings (only when the chart is loaded).
  const meta = chart.meta;
  const showPreview = !!meta && ((open === 'plan' && !!overlay?.route) || (open === 'scan' && !!radius));

  const header = (
    <View style={styles.header}>
      <View style={styles.headerTop}>
        <Text style={styles.title} numberOfLines={1}>
          Sector {facts.number}
          {facts.name ? <Text style={styles.name}>{`  ${facts.name}`}</Text> : null}
        </Text>
        <TouchableOpacity onPress={close} hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }} accessibilityRole="button" accessibilityLabel="Close">
          <Text style={styles.close}>✕</Text>
        </TouchableOpacity>
      </View>
      <View style={styles.chipRow}>
        {chip ? (
          <View style={styles.chip}>
            <Text style={styles.chipText}>{chip}</Text>
          </View>
        ) : null}
        {facts.hops != null && !facts.isHere ? <Text style={styles.age}>{hopsLabel(facts.hops)} away</Text> : null}
      </View>
      <Text style={styles.age}>{ageLine(facts, now)}</Text>
    </View>
  );

  return (
    <BoundedModalCard
      visible
      onClose={close}
      header={header}
      cardStyle={SURFACE.modal}
      footer={
        <View style={styles.footer}>
          <View style={styles.actions}>
            {footerActions.map((a) => (
              <Button
                key={a.key}
                label={`${a.label} · ${a.cost}`}
                onPress={() => onAction(a)}
                disabled={!!a.disabled}
                busy={busy === a.key}
                tone={a.kind === 'move' || a.kind === 'warp' ? 'primary' : a.kind === 'note' ? 'ghost' : a.kind === 'plan' ? 'gold' : 'ghost'}
                block={false}
                style={styles.action}
                testID={`sector-action-${a.kind}`}
              />
            ))}
          </View>
          {disabledReasons.length > 0 ? <Note style={styles.reasons}>{disabledReasons.join(' · ')}</Note> : null}
        </View>
      }
    >
      {/* What the chart knows, at the captain's layers, with age. */}
      {peek.loading && adjacent && !peekRow ? <Note>Peeking…</Note> : null}
      {poi ? <KV label="Here" value={poi} /> : <Note>Nothing resolved here yet.</Note>}
      {contacts ? (
        <KV label={facts.contacts?.live ? 'Contacts (live)' : `Contacts (${formatAge(facts.contacts?.seenAt, now)})`} value={contacts} warn={(facts.contacts?.hostileNpcs ?? 0) > 0} />
      ) : null}
      {facts.hazards.length > 0 ? <Note tone="warn">⚠ {facts.hazards.map((h) => h.replace(/_/g, ' ')).join(', ')}</Note> : null}
      {facts.deployables ? (
        facts.deployables.length > 0 ? (
          <Note tone="warn">▣ {facts.deployables.map((d) => `${d.quantity} ${d.kind.replace(/_/g, ' ')}`).join(', ')}{facts.seenAt && !peekRow ? ` · ${formatAge(facts.seenAt, now)}` : ''}</Note>
        ) : (
          <Note>No deployed ordnance detected.</Note>
        )
      ) : peekRow && peek.hint ? (
        <Note>{peek.hint}</Note>
      ) : scanHint ? (
        <Note>🔭 {scanHint}</Note>
      ) : null}
      {control ? <Note tone={control.warn ? 'warn' : 'ok'}>{control.text}</Note> : null}
      {marks.length > 0 ? <Note tone="gold">{marks.join(' · ')}</Note> : null}
      {prices.length > 0 ? (
        portsUnlocked ? (
          <View style={styles.block}>
            <Text style={styles.blockTitle}>Last-known prices</Text>
            {prices.map((p, i) => {
              const heading = i === 0 || prices[i - 1]!.portId !== p.portId ? portHeading(p, row?.portNames, portCount) : null;
              return (
                <React.Fragment key={`${p.portId}:${p.commodity}`}>
                  {heading ? (
                    <Text style={styles.portName} numberOfLines={1}>
                      {heading}
                    </Text>
                  ) : null}
                  <View style={[styles.priceRow, { opacity: p.opacity }]}>
                    <Text style={styles.priceName} numberOfLines={1}>
                      {p.commodity}
                    </Text>
                    <Text style={styles.priceValue}>{priceText(p)}</Text>
                    <Text style={styles.priceAge}>{p.age}</Text>
                  </View>
                </React.Fragment>
              );
            })}
            <Note>Your own quotes and the Exchange board — memory, not a live feed.</Note>
          </View>
        ) : (
          <Note>Prices remembered here — the Ports & prices layer unlocks at StarNav L{CHART_LAYER_MIN_LEVEL.ports}.</Note>
        )
      ) : null}
      {facts.note ? <Note tone="body">“{facts.note}”</Note> : null}

      {showPreview && meta ? (
        <SheetPreview
          store={store}
          overlay={overlay}
          routeSectors={open === 'plan' && overlay?.route ? (overlay.route.hops.filter((h): h is number => h != null && h >= 0)) : null}
        />
      ) : null}

      {open === 'plan' && resolvedQuote ? (
        <View style={styles.block}>
          <Text style={styles.blockTitle}>Route</Text>
          <Text style={styles.route}>{routeText({ from: here, hops: resolvedQuote.routeMasked })}</Text>
          <Note>
            {hopsLabel(resolvedQuote.distance)}
            {resolvedQuote.cost != null ? ` · ${turnsLabel(resolvedQuote.cost)}` : ' · no warp drive'}
            {resolvedQuote.routeMasked.some((h) => h == null) ? ' · "?" = a sector you have never visited' : ''}
          </Note>
          <View style={styles.inline}>
            {actions.some((a) => a.kind === 'warp') ? (
              <Button
                label={`Warp · ${resolvedQuote.cost != null ? turnsLabel(resolvedQuote.cost) : '—'}`}
                onPress={() => onAction(actions.find((a) => a.kind === 'warp')!)}
                disabled={!!actions.find((a) => a.kind === 'warp')?.disabled}
                busy={busy === 'warp'}
                block={false}
                style={styles.action}
              />
            ) : (
              <Note>Visit it first to warp there.</Note>
            )}
            <Button label="Clear route" tone="ghost" block={false} style={styles.action} onPress={() => { onOverlayChange({ ...(overlay ?? {}), route: null }); setOpen(null); }} />
          </View>
        </View>
      ) : null}

      {open === 'scan' ? (
        <View style={styles.block}>
          <Text style={styles.blockTitle}>Scan around me</Text>
          <Chips
            options={(actions.find((a) => a.kind === 'scan')?.radii ?? []).map((r) => ({ id: String(r.radius) as '1' | '2' | '3', label: `${r.radius} ring${r.radius === 1 ? '' : 's'} · ${turnsLabel(r.turns)}`, disabled: !!r.disabled }))}
            value={radius ? (String(radius) as '1' | '2' | '3') : null}
            onChange={(id) => setRadius(Number(id) as ScanRadius)}
          />
          <Note>Rings are drawn on the chart; results paint onto it and stay.</Note>
          <Button label={radius ? `Scan radius ${radius}` : 'Pick a radius'} onPress={doScan} disabled={!radius || !connected} busy={busy === 'scan'} />
        </View>
      ) : null}

      {open === 'ordnance' && ordnance ? (
        <View style={styles.block}>
          <Text style={styles.blockTitle}>Hostile ordnance</Text>
          <KV label="Hostile units" value={`${ordnance.hostileUnits}${ordnance.stacks.length > 0 ? ` (${ordnance.stacks.map((s) => `${s.quantity}× ${s.name}`).join(', ')})` : ''}`} warn />
          <KV label="Combat weight" value={`you ${ordnance.playerPower} vs field ${ordnance.ordnancePower}`} />
          <KV label="Win chance" value={`${Math.round(ordnance.winChance * 100)}% (±${Math.round(ordnance.swing * 100)}%)`} />
          {ordnance.canAttack ? (
            <Button label={`Attack · ${turnsLabel(ordnance.turnCost)}`} tone="danger" onPress={doAttackOrdnance} busy={busy === 'ordnance'} disabled={!connected} style={styles.gap} />
          ) : (
            <Note tone="warn">🚫 {ordnance.blockedReason}</Note>
          )}
        </View>
      ) : null}

      {open === 'beacon' ? (
        <View style={styles.block}>
          <Text style={styles.blockTitle}>Deploy beacon</Text>
          <Field value={beaconName} onChangeText={(t) => setBeaconName(t.slice(0, 15))} placeholder="Beacon name (max 15)" maxLength={15} />
          <Button label="Deploy" onPress={doBeacon} disabled={!beaconName.trim() || !connected} busy={busy === 'beacon'} style={styles.gap} />
        </View>
      ) : null}

      {open === 'note' ? (
        <View style={styles.block}>
          <Text style={styles.blockTitle}>★ / tag / note</Text>
          <Button label={favDraft ? '★ Starred — unstar' : '☆ Star this sector'} tone={favDraft ? 'gold' : 'ghost'} onPress={() => doSaveNote(!favDraft)} busy={busy === 'note'} disabled={!connected} />
          {favDraft ? (
            <Field value={tagDraft} onChangeText={setTagDraft} placeholder="Tag (e.g. ore run)" maxLength={FAVORITE_TAG_MAX_LENGTH} autoCapitalize="none" style={styles.gap} />
          ) : null}
          <Field value={noteDraft} onChangeText={(t) => setNoteDraft(t.slice(0, 200))} placeholder="Note" multiline maxLength={200} style={[styles.gap, styles.noteField]} />
          <Note>{noteDraft.length}/200</Note>
          <Button label="Save" onPress={() => doSaveNote(favDraft)} busy={busy === 'note'} disabled={!connected} style={styles.gap} />
        </View>
      ) : null}
    </BoundedModalCard>
  );
};

/** The chart around me inside the sheet — the route / rings are visible above the scrim. */
const SheetPreview: React.FC<{ store: ChartStore; overlay: ChartOverlay | null; routeSectors: number[] | null }> = ({ store, overlay, routeSectors }) => {
  const chart = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const canvas = useRef<ChartCanvasHandle>(null);
  const meta = chart.meta;
  const layers = useMemo(() => visibleLayers(meta?.layersUnlocked ?? ['chart'], new Set(CHART_LAYERS)), [meta?.layersUnlocked]);
  const key = routeSectors?.join(',') ?? '';
  useEffect(() => {
    if (!routeSectors || routeSectors.length === 0) return;
    // Frame the route once the canvas has laid out.
    const t = setTimeout(() => canvas.current?.fitSectors(routeSectors), 120);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  if (!meta) return null;
  return (
    <View style={styles.preview}>
      <ChartCanvas
        ref={canvas}
        sectors={chart.sectors}
        byNumber={chart.byNumber}
        me={meta.me}
        range={meta.range}
        sweep={meta.sweep}
        layers={layers}
        trail={[]}
        now={Math.floor(Date.now() / 60_000) * 60_000}
        initialZoom={0.9}
        overlay={overlay}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  header: { marginBottom: SPACING.SM },
  headerTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { ...TEXT.PANEL_TITLE, fontSize: 17, flex: 1 },
  name: { ...TEXT.PANEL_VALUE, fontSize: 15 },
  close: { color: COLORS.TEXT_SECONDARY, fontSize: 18, fontWeight: '700', paddingHorizontal: 4 },
  chipRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.SM, marginTop: SPACING.XS },
  chip: { borderRadius: RADIUS.SM, borderWidth: 1, borderColor: COLORS.BORDER, paddingHorizontal: SPACING.SM, paddingVertical: 2 },
  chipText: { ...TEXT.DIM, textTransform: 'capitalize' },
  age: { ...TEXT.ROW_DETAIL, marginTop: 2 },
  footer: { marginTop: SPACING.SM },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.SM },
  action: { flexGrow: 1 },
  reasons: { marginTop: SPACING.XS },
  block: { marginTop: SPACING.MD, paddingTop: SPACING.SM, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: COLORS.BORDER },
  blockTitle: { ...TEXT.MODAL_LABEL, marginBottom: SPACING.XS, textTransform: 'uppercase' },
  route: { ...TEXT.BODY, marginBottom: SPACING.XS },
  inline: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.SM, marginTop: SPACING.SM, alignItems: 'center' },
  gap: { marginTop: SPACING.SM },
  noteField: { minHeight: 64, textAlignVertical: 'top' },
  portName: { ...TEXT.ROW_TITLE, marginTop: SPACING.XS },
  priceRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.SM, paddingVertical: 2 },
  priceName: { ...TEXT.ROW_DETAIL, flex: 1, textTransform: 'capitalize' },
  priceValue: { ...TEXT.PANEL_VALUE, fontSize: 13 },
  priceAge: { ...TEXT.DIM, minWidth: 64, textAlign: 'right' },
  preview: { height: PREVIEW_HEIGHT, marginTop: SPACING.SM, borderRadius: RADIUS.SM, overflow: 'hidden', borderWidth: 1, borderColor: COLORS.BORDER },
});
