import React, { useEffect, useState } from 'react';
import { corpsBannerRules, corpsCreate, corpsGetInvites, corpsJoin, corpsList, corpsProfile, type CorpBannerRules } from '../../../services/actions';
import { isPg } from '../../../services/backend';
import { subscribeLiveEvents } from '../../../services/live';
import { useCorporation } from '../../contexts/CorporationContext';
import { useToast } from '../../contexts/ToastContext';
import type { CorpAlignment, CorpJoinPolicy, CorpsListItem } from '../../types/game';
import { corpJoinButtonLabel, corpJoinPrompt } from '../../utils/corpBrowse';
import { CorpDiscoveryView } from './CorpDiscoveryView';
import { CorpProfileModal } from './CorpProfileModal';
import { JOIN_POLICY_LABELS } from './corpText';

/**
 * CorpDiscovery (3.0 E6a, #512) — the NO-CORP side of Comms › Corp. Mounted
 * by CorpSurface only while the player has no corporation, so "mount" =
 * "surface opened without a corp" (the old ShipScreen activeTab === 'corps'
 * effects are mount effects here). Owns the discovery-side state (browse
 * list, invites, create form, banner rules, the foreign-corp dossier) and
 * renders CorpDiscoveryView + the CorpProfileModal read-through.
 *
 * The member side is CorpMembersTab / CorpAssetsTab / CorpManageTab,
 * composed by `components/comms/CorpSurface.tsx`.
 */
export const CorpDiscovery: React.FC = () => {
  const { toast, confirm } = useToast();
  const { isInCorp, syncMembership } = useCorporation();

  const [corpList, setCorpList] = useState<CorpsListItem[]>([]);
  const [myInvites, setMyInvites] = useState<Array<{ corpId: string; corpName: string }>>([]);
  const [acceptingInviteId, setAcceptingInviteId] = useState<string | null>(null);
  // Corp alignment spec §3/§4 — the server-supplied ceiling; null = banners
  // are cosmetic this season, so the create form hides its banner copy.
  const [bannerRules, setBannerRules] = useState<CorpBannerRules | null>(null);
  // Create Corp form
  const [createCorpName, setCreateCorpName] = useState('');
  const [createCorpAlignment, setCreateCorpAlignment] = useState<CorpAlignment>('Independent');
  const [createCorpJoinPolicy, setCreateCorpJoinPolicy] = useState<CorpJoinPolicy>('open');
  // Foreign-corp profile (gap #26) — tapping a row in the browser opens the
  // public read-through instead of jumping straight to a join confirm.
  const [profileCorp, setProfileCorp] = useState<CorpsListItem | null>(null);
  const [profileData, setProfileData] = useState<any>(null);
  const [profileLoading, setProfileLoading] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);

  // Corp alignment spec §3.1 — the ceiling in force, straight from the
  // server. Refreshed with the tab so a mid-season config flip is felt.
  const loadBannerRules = async () => {
    setBannerRules(await corpsBannerRules());
  };

  /** Re-reads the browse list; returns the fresh rows so a caller can act on one without waiting for a render. */
  const loadCorpList = async (): Promise<CorpsListItem[]> => {
    try {
      const response = await corpsList({ limit: 50, offset: 0 });
      if (response.ok) {
        const rows: CorpsListItem[] = response.data.corporations || [];
        setCorpList(rows);
        return rows;
      }
      console.error('Failed to load corporation list:', response.message);
      setCorpList([]);
      return [];
    } catch (error) {
      console.error('Unexpected error loading corporation list:', error);
      setCorpList([]);
      return [];
    }
  };

  // #1130: invitee inbox — the caller's pending corp invitations (served by a
  // callable since non-members can't read the invites subcollection).
  const loadMyInvites = async () => {
    try {
      const response = await corpsGetInvites();
      setMyInvites(response?.ok ? response.data?.invites || [] : []);
    } catch (error) {
      console.error('Unexpected error loading corp invites:', error);
      setMyInvites([]);
    }
  };

  useEffect(() => {
    // The banner ceiling is needed on BOTH sides of the tab: the create form
    // and browse list warn before a refusal, the corp card explains the flag.
    void loadBannerRules();
    if (!isInCorp) {
      void loadCorpList();
      void loadMyInvites(); // #1130: pending invites for the invitee inbox
      // An officer's approval joins a requester server-side (#1076); the live
      // notice normally flips isInCorp, but a dropped socket must not leave
      // them staring at the browse list until a relog (2026-09-29 report).
      void syncMembership();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isInCorp]);

  // The applicant's own join-request state ("Pending" / "Declined") rides
  // on corps.list (`myRequest`) — server truth, nothing on the device. An
  // officer's rejection reaches the applicant as a PRIVATE CorpRequestRejected
  // notice (they're not a member, so the corp-lane signal never would);
  // re-read the list so the label flips while they watch. Approval flips
  // isInCorp through the profile stream, which retires this whole list.
  useEffect(() => {
    if (isInCorp || !isPg()) return;
    const unsubscribe = subscribeLiveEvents(
      (event) => {
        if (event.private && event.eventType === 'CorpRequestRejected') void loadCorpList();
      },
      (err) => console.error('corp browse live stream error:', err),
    );
    return unsubscribe;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isInCorp]);

  // #1130: accept a pending invite → join the inviting corp.
  const handleAcceptInvite = async (corpId: string, corpName: string) => {
    setAcceptingInviteId(corpId);
    try {
      const response = await corpsJoin({ corpId });
      if (response?.ok && response.data?.joined) {
        toast.success('Joined', `You joined ${corpName}!`);
        setMyInvites((prev) => prev.filter((i) => i.corpId !== corpId));
        // Membership derives from the profile — re-read it now rather than
        // trusting the live stream to deliver the notice.
        await syncMembership();
      } else if (response?.ok) {
        // `ok` alone is NOT a join (the 2026-09-29 bug toasted "Joined" here
        // while the server had only filed a request).
        toast.info('Request Pending', response.data?.message || `Your request to join ${corpName} is awaiting approval.`);
        void loadMyInvites();
      } else if (response?.code === 'ALREADY_IN_CORP') {
        await syncMembership();
        toast.info('Already Crewed', 'You are already in a corporation.');
      } else {
        toast.error('Failed', response?.message || response?.error?.message || 'Could not accept invite');
      }
    } catch (error: any) {
      toast.error('Error', error?.message || 'Could not accept invite');
    } finally {
      setAcceptingInviteId(null);
    }
  };

  const handleCreateCorp = async () => {
    if (!createCorpName.trim()) {
      toast.error('Error', 'Please enter a corporation name');
      return;
    }
    try {
      const response = await corpsCreate({ name: createCorpName.trim(), alignment: createCorpAlignment, joinPolicy: createCorpJoinPolicy });
      if (response.ok) {
        toast.success('Success', 'Corporation created successfully!');
        setCreateCorpName('');
        setCreateCorpJoinPolicy('open');
      } else {
        toast.error('Error', response.message || 'Failed to create corporation');
      }
    } catch (error) {
      toast.error('Error', 'Failed to create corporation');
    }
  };

  /**
   * Gap #26 — open a rival's profile. v1's `corpsGetInfo({ corpId })` let you
   * read another corporation before committing to it; v2 shipped a browse
   * table that jumped straight to a join confirm, so recruiting and rivalry
   * both lost the read-through. The server withholds treasury, policies,
   * notice, ledger and pending requests — this only renders what it sends.
   */
  const handleOpenCorpProfile = async (corp: CorpsListItem) => {
    setProfileCorp(corp);
    setProfileData(null);
    setProfileError(null);
    setProfileLoading(true);
    try {
      const response = await corpsProfile({ corpId: corp.corpId });
      if (response.ok) setProfileData(response.data.profile);
      else setProfileError(response.message || 'Unable to load that corporation');
    } catch {
      setProfileError('Unable to load that corporation');
    } finally {
      setProfileLoading(false);
    }
  };

  const handleJoinCorp = async (corp: CorpsListItem) => {
    if (!corp.hasOpenings) {
      toast.error('Full', 'This corporation has no open spots');
      return;
    }
    // The prompt derives from the SERVER's view of the applicant's request
    // (corps.list myRequest) — a pending request offers a status check that
    // never re-files; a declined one says so and re-files only on an
    // explicit "Request Again".
    const prompt = corpJoinPrompt(corp);
    confirm({
      title: prompt.title,
      message: prompt.message,
      confirmText: prompt.confirmText,
      onConfirm: async () => {
        if (prompt.action === 'check') {
          // Refresh only — corps.join is NOT called here.
          const fresh = await loadCorpList();
          const row = fresh.find((c) => c.corpId === corp.corpId);
          if (row?.myRequest === 'rejected') {
            toast.info('Request Declined', `${corp.name} declined your request. You can request again from its profile.`);
          } else if (row?.myRequest === 'pending') {
            toast.info('Still Pending', `Your request to join ${corp.name} is awaiting approval.`);
          } else {
            // No live request any more and not declined: an approval joined
            // you server-side (#1076) — re-read membership so the tab flips.
            await syncMembership();
            toast.info('Request Resolved', `Your request to join ${corp.name} is no longer pending.`);
          }
          return;
        }
        try {
          const response = await corpsJoin({ corpId: corp.corpId });
          if (response.ok && response.data?.requested) {
            toast.info('Request Sent', response.data.message || `Your request to join ${corp.name} is awaiting approval.`);
            // The "Pending" label now comes back from the server.
            void loadCorpList();
          } else if (response.ok && response.data?.joined) {
            toast.success('Joined', `Welcome to ${corp.name}!`);
            await syncMembership();
          } else if (response.code === 'ALREADY_IN_CORP') {
            // Most often: the request was approved (which joins you) and this
            // screen hadn't caught up yet.
            await syncMembership();
            toast.info('Already Crewed', 'You are already in a corporation.');
          } else if (response.code === 'ALIGNMENT_BANNER') {
            // Corp alignment spec §3.2 — the banner refused the record, not
            // the roster. Say so plainly and name the way back in.
            toast.error('Vetting Refused', `${response.message} Shift your alignment back inside ${'±'}${bannerRules?.joinTolerance ?? 300} and apply again.`);
          } else {
            toast.error('Error', response.message || response.error?.message || 'Failed to join corporation');
          }
        } catch (error) {
          toast.error('Error', 'Failed to join corporation');
        }
      },
    });
  };

  // The LIVE list row: a rejection that landed while the modal was open has
  // already refreshed corpList. The profile read is fresher for door/openings;
  // the list row carries the viewer's own request state.
  const liveProfileRow = profileCorp ? (corpList.find((c) => c.corpId === profileCorp.corpId) ?? profileCorp) : null;
  const joinSubject = liveProfileRow
    ? {
        ...liveProfileRow,
        joinPolicy: profileData?.joinPolicy ?? liveProfileRow.joinPolicy,
        hasOpenings: profileData ? !!profileData.hasOpenings : liveProfileRow.hasOpenings,
      }
    : null;

  return (
    <>
      <CorpDiscoveryView
        invites={myInvites}
        acceptingInviteId={acceptingInviteId}
        onAcceptInvite={(id, name) => void handleAcceptInvite(id, name)}
        corpList={corpList}
        onOpenProfile={(corp) => void handleOpenCorpProfile(corp)}
        bannerRules={bannerRules}
        createName={createCorpName}
        onCreateName={setCreateCorpName}
        createAlignment={createCorpAlignment}
        onCreateAlignment={setCreateCorpAlignment}
        createJoinPolicy={createCorpJoinPolicy}
        onCreateJoinPolicy={setCreateCorpJoinPolicy}
        onCreate={() => void handleCreateCorp()}
      />

      {/* Foreign-corp profile (gap #26) — the v1 read-through, on the shared
          CorpProfileModal. Joining is a deliberate second tap from here. */}
      <CorpProfileModal
        visible={profileCorp !== null}
        onClose={() => setProfileCorp(null)}
        fallbackName={profileCorp?.name}
        loading={profileLoading}
        error={profileError}
        dossier={
          profileData
            ? {
                name: profileData.name,
                alignment: profileData.alignment,
                memberCount: profileData.memberCount,
                memberCap: profileData.memberCap,
                joinPolicyLabel: JOIN_POLICY_LABELS[profileData.joinPolicy as CorpJoinPolicy] ?? profileData.joinPolicy,
                leaderHandle: profileData.leader?.handle ?? null,
                foundedAt: profileData.foundedAt ?? null,
                members: profileData.members ?? [],
              }
            : null
        }
        action={
          !isInCorp && profileCorp && joinSubject && !profileData?.viewerIsMember
            ? {
                label: corpJoinButtonLabel(joinSubject),
                disabled: !!profileData && !profileData.hasOpenings,
                onPress: () => {
                  const corp = joinSubject as CorpsListItem;
                  setProfileCorp(null);
                  void handleJoinCorp(corp);
                },
              }
            : undefined
        }
      />
    </>
  );
};
