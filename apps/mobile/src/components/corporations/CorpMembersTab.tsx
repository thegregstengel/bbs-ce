import React, { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { corpsManage } from '../../../services/actions';
import { useCorporation } from '../../contexts/CorporationContext';
import { useToast } from '../../contexts/ToastContext';
import { COLORS } from '../../theme';
import type { CorpJoinRequest } from '../../types/game';
import { Hint, TextLink } from '../ship/controls';
import { EmptyState, Panel, Row } from '../ui';
import { LayoutPanels } from '../../contexts/UiLayoutContext';

/**
 * Comms › Corp › Members (3.0 E6a, #512) — the roster and who gets in.
 * Join Requests (Leader/Officer; approve/reject) · Members (every member;
 * officers see the crew actions — Promote / Demote / Make Leader / Kick —
 * under each row, which is where the old Manage › Crew list went).
 * Registry keys `corps.requests` / `corps.members`.
 *
 * Handlers moved verbatim from the Ship-tab member view. Every rule is
 * enforced server-side; this collects intent and reports the answer.
 */
export const CorpMembersTab: React.FC = () => {
  const { toast, confirm } = useToast();
  const {
    corporation: corpData,
    members: corpMembers,
    pendingRequests: corpJoinRequests,
    playerRole: corpPlayerRole,
    bannerStatus,
    refreshCorp,
  } = useCorporation();
  // Leader/Officer-side: join request currently being approved/rejected
  const [handlingRequestId, setHandlingRequestId] = useState<string | null>(null);

  if (!corpData) return null;

  const isLeader = corpPlayerRole === 'Leader';
  const isOfficer = corpPlayerRole === 'Officer';
  const canManage = isLeader || isOfficer;

  const handleJoinRequest = (request: CorpJoinRequest, decision: 'approve' | 'reject') => {
    confirm({
      title: decision === 'approve' ? 'Approve Request' : 'Reject Request',
      message: decision === 'approve' ? `Approve ${request.displayName}'s request to join? They join the corporation immediately.` : `Reject ${request.displayName}'s request to join?`,
      confirmText: decision === 'approve' ? 'Approve' : 'Reject',
      destructive: decision === 'reject',
      onConfirm: async () => {
        setHandlingRequestId(request.playerId);
        try {
          const response = await corpsManage({ action: 'handleRequest', targetPlayerId: request.playerId, decision });
          if (response.ok) {
            toast.success(
              decision === 'approve' ? 'Request Approved' : 'Request Rejected',
              decision === 'approve' ? `${request.displayName} has joined the corporation.` : `${request.displayName}'s request was rejected.`,
            );
            // Don't wait on the corp-lane signal for the roster/queue.
            refreshCorp();
          } else {
            toast.error('Error', response.message || `Failed to ${decision} request`);
          }
        } catch (error) {
          toast.error('Error', `Failed to ${decision} request`);
        }
        setHandlingRequestId(null);
      },
    });
  };

  const handleMemberAction = async (action: 'kick' | 'promote' | 'demote' | 'transferLeadership', memberId: string) => {
    const member = corpMembers.find((m) => m.playerId === memberId);
    if (!member) return;
    const confirmText =
      action === 'kick'
        ? `Remove ${member.displayName}?`
        : action === 'promote'
          ? `Promote ${member.displayName} to Officer?`
          : action === 'transferLeadership'
            ? `Hand leadership to ${member.displayName}? You will become an Officer.`
            : `Demote ${member.displayName} to Member?`;
    const successText = action === 'transferLeadership' ? `${member.displayName} is now the leader` : `Member ${action}ed`;
    confirm({
      title: 'Confirm',
      message: confirmText,
      confirmText: 'Confirm',
      onConfirm: async () => {
        try {
          const response = await corpsManage({ action, targetPlayerId: memberId });
          if (response.ok) {
            toast.success('Success', successText);
          } else {
            toast.error('Error', response.message || `Failed to ${action} member`);
          }
        } catch (error) {
          toast.error('Error', `Failed to ${action} member`);
        }
      },
    });
  };

  // THROUGH the player's `comms` layout (3.0 E8, #514).
  return (
    <LayoutPanels tab="comms" renderers={{
      /* Pending join requests (Leader/Officer) — approvals join the player immediately (#1076). */
      'corps.requests': () => canManage ? (
        <Panel
          title="Join Requests"
          emoji="📥"
          value={corpJoinRequests.length > 0 ? `${corpJoinRequests.length}` : undefined}
          accent={corpJoinRequests.length > 0 ? 'attention' : 'legend'}
          collapsible
          storageKey="corps.requests"
        >
          {corpJoinRequests.length === 0 ? (
            <EmptyState text="No pending requests." />
          ) : (
            <>
              {corpJoinRequests.map((request) => (
                <View key={request.playerId} style={styles.requestRow}>
                  <Row
                    title={request.displayName}
                    detail={`Requested ${request.requestedAt?.seconds ? new Date(request.requestedAt.seconds * 1000).toLocaleDateString() : 'recently'}`}
                    action={{ label: 'Approve', onPress: () => handleJoinRequest(request, 'approve'), disabled: handlingRequestId === request.playerId }}
                  />
                  <TextLink label="Reject" tone="danger" onPress={() => handleJoinRequest(request, 'reject')} disabled={handlingRequestId === request.playerId} style={styles.reject} />
                </View>
              ))}
              <Hint>Approved players join the next time they tap the corporation in the browser.</Hint>
            </>
          )}
        </Panel>
      ) : null,
      /* Members — the whole crew; officers get the crew actions under each row. */
      'corps.members': () => (
      <Panel title="Members" emoji="👥" value={`${corpMembers.length}/${corpData.maxMembers}`} accent="legend" collapsible storageKey="corps.members">
        {corpMembers.map((member) => {
          const isTheLeader = member.playerId === corpData.leaderId;
          const manageable = canManage && !isTheLeader;
          return (
            <View key={member.playerId} style={manageable ? styles.memberRow : undefined}>
              <Row
                title={member.displayName}
                // #1130: surface the leader's stored title (Commodore/Overlord/Director)
                detail={
                  (member.role === 'Leader' && (corpData as any)?.leaderTitle ? `${(corpData as any).leaderTitle} (Leader)` : member.role) +
                  // §3.3 — the grace clock, visible to the whole crew so nobody is discharged as a surprise.
                  (bannerStatus && member.outOfBannerSince ? ' · ⏳ Out of banner tolerance' : '')
                }
                value={`Joined ${member.joinedAt?.seconds ? new Date(member.joinedAt.seconds * 1000).toLocaleDateString() : 'Unknown'}`}
              />
              {manageable && (
                <View style={styles.memberActions}>
                  {member.role === 'Member' && <TextLink label="Promote" onPress={() => void handleMemberAction('promote', member.playerId)} />}
                  {member.role === 'Officer' && isLeader && <TextLink label="Demote" tone="dim" onPress={() => void handleMemberAction('demote', member.playerId)} />}
                  {member.role === 'Officer' && isLeader && <TextLink label="Make Leader" onPress={() => void handleMemberAction('transferLeadership', member.playerId)} />}
                  <TextLink label="Kick" tone="danger" onPress={() => void handleMemberAction('kick', member.playerId)} />
                </View>
              )}
            </View>
          );
        })}
        {canManage && corpMembers.filter((m) => m.playerId !== corpData.leaderId).length === 0 && <EmptyState text="No crew to manage yet." />}
      </Panel>
      ),
    }} />
  );
};

const styles = StyleSheet.create({
  requestRow: { marginBottom: 2 },
  reject: { alignSelf: 'flex-end' },
  memberRow: { borderBottomWidth: 1, borderBottomColor: COLORS.BORDER, paddingBottom: 4, marginBottom: 2 },
  memberActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 14, paddingLeft: 2 },
});
