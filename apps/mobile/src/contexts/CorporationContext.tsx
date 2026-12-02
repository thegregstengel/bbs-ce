import React, { createContext, useContext, useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { usePlayerProfile } from './PlayerProfileContext';
import { trpc } from '../../services/backend';
import { subscribeLiveEvents } from '../../services/live';
import { bumpCommsUnread } from '../../services/commsBadge';
import { corpsLedger } from '../../services/actions';
import type { CorpLedgerEntry } from '../components/corporations/corpLedgerText';
import type { Corporation, CorpBannerStatus, CorpMember, CorpLogEntry, CorpRole, CorpJoinRequest } from '../types/game';

export interface CorpMessage {
  id: string;
  authorId: string;
  authorName: string;
  /** Season insignia byline — "the skin is wherever other players read your name." */
  decoratedHandle?: string;
  epithet?: string | null;
  role?: string;
  text: string;
  createdAt: any;
}

/** A transient roster/notice line rendered inline in the Corp channel (never stored). */
export interface CorpSystemLine {
  id: string;
  text: string;
  at: string;
}

export interface CorpPresence {
  total: number;
  online: number;
  onlinePlayerIds: string[];
}

interface CorporationContextType {
  // Core data (corps.my, kept fresh by corp-lane live events)
  corporation: Corporation | null;
  members: CorpMember[];
  recentLogs: CorpLogEntry[];

  /**
   * The corp ledger (gap #27) — every bank movement and management action,
   * newest first. Member-visible by construction: the server refuses a
   * non-member outright, so there is nothing to gate on the client.
   */
  ledger: CorpLedgerEntry[];
  ledgerCursor: number | null;
  ledgerLoading: boolean;
  /** Pull the next page (no-op when `ledgerCursor` is null). */
  loadMoreLedger: () => void;

  // Corp chat (real-time, newest-first; #878 → the Comms Corp channel, comms-hub v0.3 leg 3)
  messages: CorpMessage[];
  /** Pull-up to load older: null once the channel's beginning is loaded. */
  messagesCursor: number | null;
  messagesLoadingOlder: boolean;
  loadOlderMessages: () => void;
  /**
   * Re-pull the newest page and merge it in. The live stream misses rows
   * while the app is backgrounded or the socket is down; the server's unread
   * count does not, so a channel that never re-pulled marked read an older
   * id and left a Corp badge nothing could clear (v2.5.2 report).
   */
  refreshMessages: () => Promise<void>;
  /** The composer's rules, from the server — never mirrored on the client. */
  chatRules: { maxLength: number; enabled: boolean; silencedUntil: string | null };
  /** "3 of 12 online" + who; refreshed by the channel while it is on screen. */
  presence: CorpPresence | null;
  refreshPresence: () => Promise<void>;
  /** Joins/leaves/promotions/notice edits as short inline lines. */
  systemLines: CorpSystemLine[];

  // Pending join requests (real-time; only populated for Leaders/Officers)
  pendingRequests: CorpJoinRequest[];

  /**
   * Corp alignment spec §12 — banner gameplay state (null on legacy seasons
   * and whenever `corp_alignment.enabled` is false, so every banner control
   * is inert by construction rather than by a client-side flag check).
   */
  bannerStatus: CorpBannerStatus | null;

  /** Re-pull corps.my — used after a banner flip so the card updates at once. */
  refreshCorp: () => void;

  /**
   * Re-sync MEMBERSHIP itself: `isInCorp`/`corpId` derive from the player
   * profile, so a join (open door, accepted invite, approved request) is
   * only felt once the profile re-reads players.corpId. The live stream
   * normally delivers that (the private CorpMemberJoined notice), but a
   * dropped socket left players "not in a corp" until they relogged
   * (player report 2026-09-29). Call after any join; it is silent (no
   * loading flash) and also re-pulls corps.my.
   */
  syncMembership: () => Promise<void>;

  // Derived state
  isInCorp: boolean;
  corpId: string | null;
  playerRole: CorpRole | null;

  // Loading state
  loading: boolean;

  // Manual refresh for logs (not real-time)
  refreshLogs: () => void;
}

const CorporationContext = createContext<CorporationContextType | undefined>(undefined);

export const useCorporation = () => {
  const context = useContext(CorporationContext);
  if (context === undefined) {
    throw new Error('useCorporation must be used within a CorporationProvider');
  }
  return context;
};

interface CorporationProviderProps {
  children: React.ReactNode;
}

function toCorpMessage(m: any): CorpMessage {
  return {
    id: String(m.id),
    authorId: m.playerId,
    authorName: m.handle,
    decoratedHandle: m.decoratedHandle ?? m.handle,
    epithet: m.epithet ?? null,
    text: m.body,
    createdAt: m.at,
  };
}

/** Corp-lane roster/notice events → one short line for the channel (v0.2 §2.3 "system lines"). */
function describeCorpLaneEvent(eventType: string, payload: any): string | null {
  const who = payload?.handle ? String(payload.handle) : 'A captain';
  if (eventType === 'CorpNoticeUpdated') return `📌 ${payload?.by ?? 'An officer'} ${payload?.notice ? 'updated the notice' : 'cleared the notice'}`;
  if (eventType !== 'CorpRosterChanged') return null;
  switch (payload?.reason) {
    case 'member_joined': return `➕ ${who} joined the corporation`;
    case 'member_left': return `➖ ${who} left the corporation`;
    case 'member_kicked': return `⛔ ${who} was discharged`;
    case 'role_changed': return `🎖️ A rank changed on the roster`;
    case 'request_filed': return `📨 ${who} asked to join`;
    case 'request_rejected': return null;
    default: return null;
  }
}

export const CorporationProvider: React.FC<CorporationProviderProps> = ({ children }) => {
  const { playerProfile, loading: profileLoading, refreshProfile } = usePlayerProfile();
  // The live handler is armed per corp; it reads MY id through a ref so a
  // profile refresh never re-arms the stream.
  const myPlayerIdRef = useRef<string | undefined>(playerProfile?.playerId);
  myPlayerIdRef.current = playerProfile?.playerId;
  // Live message ids already handled (the instant + dispatcher copies share one id).
  const seenMessageIdsRef = useRef<Set<string>>(new Set());
  const corpId = playerProfile?.corpId || null;
  const profileSettled = !profileLoading && playerProfile !== null;

  const [corporation, setCorporation] = useState<Corporation | null>(null);
  const [members, setMembers] = useState<CorpMember[]>([]);
  const [recentLogs, setRecentLogs] = useState<CorpLogEntry[]>([]);
  const [messages, setMessages] = useState<CorpMessage[]>([]);
  const [messagesCursor, setMessagesCursor] = useState<number | null>(null);
  const [messagesLoadingOlder, setMessagesLoadingOlder] = useState(false);
  const [chatRules, setChatRules] = useState<{ maxLength: number; enabled: boolean; silencedUntil: string | null }>({ maxLength: 500, enabled: true, silencedUntil: null });
  const [presence, setPresence] = useState<CorpPresence | null>(null);
  const [systemLines, setSystemLines] = useState<CorpSystemLine[]>([]);
  const [pendingRequests, setPendingRequests] = useState<CorpJoinRequest[]>([]);
  const [bannerStatus, setBannerStatus] = useState<CorpBannerStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [ledger, setLedger] = useState<CorpLedgerEntry[]>([]);
  const [ledgerCursor, setLedgerCursor] = useState<number | null>(null);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  // Bumping this re-runs the corp-view effect (post-flip refresh).
  const [refreshNonce, setRefreshNonce] = useState(0);
  const refreshCorp = useCallback(() => setRefreshNonce((n) => n + 1), []);
  const syncMembership = useCallback(async () => {
    await refreshProfile({ silent: true });
    setRefreshNonce((n) => n + 1);
  }, [refreshProfile]);

  // The role comes from corps.my (the profile has no corpRole).
  const [pgRole, setPgRole] = useState<CorpRole | null>(null);

  // Listen to corp document
  useEffect(() => {
    if (!corpId) {
      setCorporation(null);
      setMembers([]);
      setRecentLogs([]);
      setMessages([]);
      setMessagesCursor(null);
      setPresence(null);
      setSystemLines([]);
      setPgRole(null);
      setBannerStatus(null);
      setLedger([]);
      setLedgerCursor(null);
      return;
    }

    setLoading(true);

    // corps.my + corps.messages are the corp view; corp-lane live events
    // (payload.corpId) keep them fresh.
    let cancelled = false;
    const roleName = (r: string): CorpRole => (r === 'leader' ? 'Leader' : r === 'officer' ? 'Officer' : 'Member') as CorpRole;
    const loadCorpView = async () => {
      try {
        const [view, msgRes, ledgerRes] = await Promise.all([
          trpc.corps.my.query() as Promise<any>,
          trpc.corps.messages.query({}).catch(() => ({ messages: [] as any[] })) as Promise<any>,
          // Gap #27 — the activity feed. A ledger failure must never take
          // the corp card down with it, so it degrades to an empty feed.
          corpsLedger({ corpId, limit: 25 }).catch(() => ({ ok: false })),
        ]);
        if (cancelled) return;
        if (!view) {
          setCorporation(null);
          setMembers([]);
          setMessages([]);
          setPendingRequests([]);
          setPgRole(null);
          setBannerStatus(null);
          setLedger([]);
          setLedgerCursor(null);
          setLoading(false);
          return;
        }
        setLedger(ledgerRes?.ok ? (ledgerRes.data.entries as CorpLedgerEntry[]) : []);
        setLedgerCursor(ledgerRes?.ok ? (ledgerRes.data.nextCursor ?? null) : null);
        const leader = (view.members as any[]).find((m) => m.role === 'leader');
        setCorporation({
          id: view.corp.id,
          name: view.corp.name,
          galaxyId: playerProfile?.galaxyId ?? '',
          // Real banner alignment (v2.0.7, display-only) — capitalized like
          // the legacy labels the My Corp card renders.
          alignment: view.corp.alignment
            ? String(view.corp.alignment).charAt(0).toUpperCase() + String(view.corp.alignment).slice(1)
            : 'Independent',
          leaderId: leader?.playerId ?? '',
          joinPolicy: view.corp.joinPolicy,
          memberCount: view.members.length,
          maxMembers: view.corp.memberCap,
          bank: { credits: view.corp.bankCredits ?? 0 },
          policies: view.policies,
          notices: view.corp.notice ? { text: view.corp.notice } : undefined,
          createdAt: null,
        } as unknown as Corporation);
        const roleOrder: Record<string, number> = { Leader: 0, Officer: 1, Member: 2 };
        const memberList = (view.members as any[])
          .map((m) => ({
            playerId: m.playerId,
            displayName: m.handle,
            role: roleName(m.role),
            joinedAt: m.joinedAt,
            lastActive: null,
            outOfBannerSince: m.outOfBannerSince ?? null,
          }))
          .sort((a, b) => (roleOrder[a.role] ?? 2) - (roleOrder[b.role] ?? 2));
        setMembers(memberList as unknown as CorpMember[]);
        setRecentLogs([]);
        const hydrated = ((msgRes.messages ?? []) as any[]).map(toCorpMessage);
        hydrated.forEach(m => seenMessageIdsRef.current.add(m.id));
        setMessages(hydrated);
        setMessagesCursor(msgRes.nextBefore ?? null);
        if (typeof msgRes.maxLength === 'number') setChatRules({ maxLength: msgRes.maxLength, enabled: msgRes.enabled !== false, silencedUntil: msgRes.silencedUntil ?? null });
        setPendingRequests(
          ((view.pendingRequests ?? []) as any[]).map((r) => ({
            playerId: r.playerId,
            displayName: r.handle,
            requestedAt: null,
            status: 'pending',
          })) as unknown as CorpJoinRequest[]
        );
        setPgRole(roleName(view.myRole));
        // Only a banner-enabled season yields a status; everywhere else the
        // banner stays the badge it has always been.
        setBannerStatus(view.bannerStatus?.enabled ? (view.bannerStatus as CorpBannerStatus) : null);
        setLoading(false);
      } catch (err) {
        console.error('CorporationContext: pg corp view failed:', err);
        setLoading(false);
      }
    };
    void loadCorpView();
    const unsubscribe = subscribeLiveEvents((event) => {
      const scope = event.payload?.corpId;
      if (!scope || scope !== corpId) return;
      if (event.eventType === 'CorpMessagePosted') {
        const m = event.payload;
        // Arrives twice by design (instant synthetic envelope, then the
        // outbox dispatcher's copy ~2s later). Dedupe BOTH the row and the
        // badge on the message id: the duplicate used to re-bump the Corp
        // count after the channel had already marked it read, leaving a
        // dot nothing could clear until the next server refresh.
        const id = String(m.messageId);
        if (seenMessageIdsRef.current.has(id)) return;
        seenMessageIdsRef.current.add(id);
        // Crewmates' messages badge the Corp channel; CorpChannel clears it
        // the moment it is on screen (markCommsRead on the newest id).
        if (m.playerId && m.playerId !== myPlayerIdRef.current) bumpCommsUnread('corp');
        setMessages(prev =>
          prev.some(x => x.id === id)
            ? prev
            : [toCorpMessage({ id: m.messageId, playerId: m.playerId, handle: m.handle, decoratedHandle: m.decoratedHandle, epithet: m.epithet, body: m.body, at: m.at }), ...prev]
        );
      } else {
        // Roster/policy/bank change — a short inline line, then reload the view.
        const line = describeCorpLaneEvent(event.eventType, event.payload);
        if (line) setSystemLines(prev => [{ id: `${event.eventType}-${event.at}-${prev.length}`, text: line, at: event.at }, ...prev].slice(0, 30));
        void loadCorpView();
      }
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [corpId, refreshNonce]);

  const refreshLogs = useCallback(() => {
    // No-op: kept so the context's shape is unchanged for its consumers.
  }, []);

  /**
   * Ledger paging (gap #27). Keyset on the last row's id, so a row appended
   * while the player is reading can never shift a page or duplicate an entry.
   */
  const loadMoreLedger = useCallback(() => {
    if (!corpId || ledgerCursor === null || ledgerLoading) return;
    setLedgerLoading(true);
    void (async () => {
      try {
        const res = await corpsLedger({ corpId, limit: 25, cursor: ledgerCursor });
        if (res?.ok) {
          const page = res.data.entries as CorpLedgerEntry[];
          setLedger((prev) => {
            const seen = new Set(prev.map((e) => e.id));
            return [...prev, ...page.filter((e) => !seen.has(e.id))];
          });
          setLedgerCursor(res.data.nextCursor ?? null);
        }
      } finally {
        setLedgerLoading(false);
      }
    })();
  }, [corpId, ledgerCursor, ledgerLoading]);

  const loadOlderMessages = useCallback(() => {
    if (!corpId || messagesCursor === null || messagesLoadingOlder) return;
    setMessagesLoadingOlder(true);
    (async () => {
      try {
        const page = (await trpc.corps.messages.query({ limit: 50, before: messagesCursor })) as any;
        setMessages(prev => {
          const seen = new Set(prev.map(m => m.id));
          return [...prev, ...((page.messages ?? []) as any[]).map(toCorpMessage).filter(m => !seen.has(m.id))];
        });
        setMessagesCursor(page.nextBefore ?? null);
      } catch (err) {
        console.error('Failed to load older corp messages:', err);
      } finally {
        setMessagesLoadingOlder(false);
      }
    })();
  }, [corpId, messagesCursor, messagesLoadingOlder]);

  const refreshMessages = useCallback(async () => {
    if (!corpId) return;
    try {
      const page = (await trpc.corps.messages.query({})) as any;
      const fresh = ((page.messages ?? []) as any[]).map(toCorpMessage);
      fresh.forEach(m => seenMessageIdsRef.current.add(m.id));
      setMessages(prev => {
        const byId = new Map(prev.map(m => [m.id, m]));
        fresh.forEach(m => byId.set(m.id, m));
        return [...byId.values()].sort((a, b) => Number(b.id) - Number(a.id));
      });
    } catch (err) {
      console.error('Failed to refresh corp messages:', err);
    }
  }, [corpId]);

  const refreshPresence = useCallback(async () => {
    if (!corpId) return;
    try {
      setPresence((await trpc.corps.presence.query()) as CorpPresence);
    } catch {
      // Not a member any more, or offline — the header just shows nothing.
    }
  }, [corpId]);

  const value = useMemo<CorporationContextType>(() => ({
    corporation,
    members,
    recentLogs,
    messages,
    messagesCursor,
    messagesLoadingOlder,
    loadOlderMessages,
    refreshMessages,
    chatRules,
    presence,
    refreshPresence,
    systemLines,
    pendingRequests,
    isInCorp: !!corpId,
    corpId,
    playerRole: pgRole,
    loading: loading || !profileSettled,
    bannerStatus,
    refreshCorp,
    syncMembership,
    refreshLogs,
    ledger,
    ledgerCursor,
    ledgerLoading,
    loadMoreLedger,
  }), [corporation, members, recentLogs, messages, messagesCursor, messagesLoadingOlder, loadOlderMessages, refreshMessages, chatRules, presence, refreshPresence, systemLines, pendingRequests, corpId, pgRole, loading, profileSettled, bannerStatus, refreshCorp, syncMembership, refreshLogs, ledger, ledgerCursor, ledgerLoading, loadMoreLedger]);

  return (
    <CorporationContext.Provider value={value}>
      {children}
    </CorporationContext.Provider>
  );
};
