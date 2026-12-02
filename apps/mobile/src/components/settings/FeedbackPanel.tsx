import React, { useState } from 'react';
import { Linking, Platform, StyleSheet, Text, TouchableOpacity } from 'react-native';
import Constants from 'expo-constants';
import { useGalaxy } from '../../contexts/GalaxyContext';
import { useToast } from '../../contexts/ToastContext';
import { submitFeedback } from '../../../services/actions';
import { OFFICIAL_FEEDBACK_EMAIL } from '../../../services/hosted/support';
import { isSelfHosted } from '../../../config/runtimeConfig';
import { useSiteInfo } from '../../hooks/useSiteInfo';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { Panel } from '../ui';
import { SettingInput } from './SettingInput';

/**
 * FeedbackPanel (3.0 E5, registry key `settings.feedback`) — "Provide
 * Feedback": the message box, the submit (signed with the captain's visible
 * name, galaxy, platform and version) and the mailto for screenshots.
 */
export const FeedbackPanel: React.FC<{ playerName: string }> = ({ playerName }) => {
  const { currentGalaxy } = useGalaxy();
  const { toast } = useToast();
  // Unknown (and never asked for) on the hosted game; see services/siteInfo.ts.
  const sysopContact = useSiteInfo().sysopContact;
  const [feedbackMessage, setFeedbackMessage] = useState('');
  const [feedbackSubmitting, setFeedbackSubmitting] = useState(false);

  const handleSubmitFeedback = async () => {
    const trimmed = feedbackMessage.trim();
    if (!trimmed) return;
    setFeedbackSubmitting(true);
    try {
      const response = await submitFeedback({
        message: trimmed,
        playerName,
        galaxyName: currentGalaxy?.name || null,
        seasonId: currentGalaxy?.galaxyId || null,
        platform: Platform.OS === 'web' ? 'web' : 'app',
        appVersion: Constants.expoConfig?.version || '2.0.0',
      });
      if (response.ok) {
        toast.success('Thank You!', 'Your feedback has been submitted.');
        setFeedbackMessage('');
      } else {
        toast.error('Error', response.message || 'Failed to submit feedback');
      }
    } catch {
      toast.error('Error', 'Failed to submit feedback. Please try again.');
    } finally {
      setFeedbackSubmitting(false);
    }
  };

  const disabled = !feedbackMessage.trim() || feedbackSubmitting;

  return (
    <Panel title="Provide Feedback" emoji="💬" accent="info" subtitle="Let us know how we can improve your experience." panelKey="settings.feedback">
      <SettingInput
        value={feedbackMessage}
        onChangeText={setFeedbackMessage}
        placeholder="Type your feedback here..."
        multiline
        maxLength={2000}
        editable={!feedbackSubmitting}
        accessibilityLabel="Feedback"
      />
      <TouchableOpacity
        style={[styles.submit, disabled && styles.submitDisabled]}
        onPress={handleSubmitFeedback}
        disabled={disabled}
        accessibilityRole="button"
        accessibilityLabel="Submit Feedback"
      >
        <Text style={styles.submitText}>{feedbackSubmitting ? 'Submitting...' : 'Submit Feedback'}</Text>
      </TouchableOpacity>
      {isSelfHosted() || !OFFICIAL_FEEDBACK_EMAIL ? (
        // A self-hosted BBS is run by its sysop, not by us: feedback sent
        // above goes to their console, and the official address is not theirs.
        <Text style={styles.hint}>
          {sysopContact
            ? `To send screenshots, contact your sysop: ${sysopContact}`
            : 'To send screenshots or reach the people who run this BBS, contact your sysop.'}
        </Text>
      ) : (
        <Text style={styles.hint}>
          Or send us an email with screenshots at{' '}
          <Text style={styles.link} onPress={() => Linking.openURL(`mailto:${OFFICIAL_FEEDBACK_EMAIL}`)}>
            {OFFICIAL_FEEDBACK_EMAIL}
          </Text>
        </Text>
      )}
    </Panel>
  );
};

const styles = StyleSheet.create({
  submit: {
    backgroundColor: COLORS.TEAL,
    paddingVertical: SPACING.MD,
    borderRadius: RADIUS.SM,
    alignItems: 'center',
    marginTop: SPACING.SM,
  },
  submitDisabled: { opacity: 0.5 },
  submitText: { ...TEXT.BUTTON, fontSize: 15 },
  hint: { ...TEXT.ROW_DETAIL, fontSize: 13, textAlign: 'center', marginTop: SPACING.MD },
  link: { color: COLORS.TEAL, textDecorationLine: 'underline' },
});
