import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View, type StyleProp, type ViewStyle } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Constants from 'expo-constants';
import { getRuntimeVersion } from '../../../config/runtimeConfig';
import { useSiteInfo } from '../../hooks/useSiteInfo';
import { CreditsModal } from '../../components/help/CreditsModal';
import { StatusBanner } from '../../components/ui';
import { COLORS, SPACING, TEXT } from '../../theme';
import { currentPageAddress, shouldWarnPlainHttp } from '../../utils/plainHttpWarning';

/**
 * The frame every built-in-accounts screen sits in (self-hosted BBS, web):
 * the BBS's name, the plain-HTTP warning when it applies, the form, and the
 * version + credits line.
 *
 * The warning: a BBS may be served over plain HTTP, and on a home network
 * that is fine. On any other address a password typed here crosses the
 * network readable — say so before the player types one
 * (utils/plainHttpWarning.ts has the rule).
 */
export const LocalAuthShell: React.FC<{ title: string; subtitle?: string; children: React.ReactNode }> = ({ title, subtitle, children }) => {
  const [creditsVisible, setCreditsVisible] = useState(false);
  const siteName = useSiteInfo().name;
  // The server's version when it said (it is the server the player is on);
  // else the client's own.
  const version = getRuntimeVersion() ?? Constants.expoConfig?.version ?? null;

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <View style={styles.header}>
          <Text style={styles.site}>{siteName ?? 'BIG BANG SMUGGLERS'}</Text>
          <Text style={styles.title}>{title}</Text>
          {subtitle ? <Text style={styles.subtitle}>{subtitle}</Text> : null}
        </View>

        <PlainHttpWarning />

        {children}

        <View style={styles.footer}>
          {version ? <Text style={styles.footerText}>{/^\d/.test(version) ? `v${version}` : version}</Text> : null}
          <TouchableOpacity
            onPress={() => setCreditsVisible(true)}
            accessibilityRole="button"
            accessibilityLabel="Credits and attribution"
            hitSlop={{ top: 10, bottom: 10, left: 16, right: 16 }}
          >
            <Text style={styles.footerLink}>Credits & Attribution</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
      <CreditsModal visible={creditsVisible} onClose={() => setCreditsVisible(false)} />
    </SafeAreaView>
  );
};

/**
 * The plain-HTTP warning, when it applies — on EVERY screen that takes a
 * password: the shell above puts it on the sign-in, sign-up and reset-code
 * screens, and the change-password form in Settings renders it itself.
 * Renders nothing over HTTPS or on a local / private address.
 */
export const PlainHttpWarning: React.FC<{ style?: StyleProp<ViewStyle> }> = ({ style }) => {
  const address = currentPageAddress();
  if (address === null || !shouldWarnPlainHttp(address)) return null;
  return (
    <StatusBanner
      accent="danger"
      emoji="⚠️"
      title="This connection is not encrypted"
      detail="This BBS is being served over plain HTTP. Your login name and password would cross the network unprotected. Use a password you use nowhere else, and ask the sysop to turn on HTTPS."
      style={style}
      testID="plain-http-warning"
    />
  );
};

/** A labelled form field with its hint and its error line. */
export const LabelledField: React.FC<{ label: string; hint?: string; error?: string | null; children: React.ReactNode }> = ({ label, hint, error, children }) => (
  <View style={styles.group}>
    <Text style={styles.label}>{label}</Text>
    {children}
    {error ? <Text style={styles.error} accessibilityRole="alert">{error}</Text> : hint ? <Text style={styles.hint}>{hint}</Text> : null}
  </View>
);

export const localFormStyles = StyleSheet.create({
  /** Applied to a ui `Field` on these full-page forms: a little taller than in a Panel. */
  field: { paddingVertical: SPACING.MD, fontSize: 16, backgroundColor: COLORS.SURFACE },
  fieldError: { borderColor: COLORS.DANGER },
  formError: { ...TEXT.BODY, color: COLORS.DANGER, marginTop: SPACING.MD, textAlign: 'center' },
  button: { marginTop: SPACING.LG, paddingVertical: SPACING.MD },
  linkRow: { flexDirection: 'row', justifyContent: 'center', flexWrap: 'wrap', marginTop: SPACING.XL },
  linkLead: { ...TEXT.BODY, color: COLORS.TEXT_SECONDARY },
  link: { ...TEXT.BODY, color: COLORS.TEAL, fontWeight: '600' },
  note: { ...TEXT.ROW_DETAIL, textAlign: 'center', marginTop: SPACING.LG },
  /** A quiet second line under a form error (a hint, not a state). */
  formHint: { ...TEXT.ROW_DETAIL, textAlign: 'center', marginTop: SPACING.SM },
  /** A StatusBanner above the first field. */
  banner: { marginBottom: SPACING.LG },
});

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.BACKGROUND },
  scroll: { flexGrow: 1, paddingHorizontal: SPACING.XL, paddingTop: SPACING.XXL, paddingBottom: SPACING.XXL },
  header: { marginBottom: SPACING.XL },
  site: { ...TEXT.MODAL_LABEL, color: COLORS.TEAL, letterSpacing: 3, marginBottom: SPACING.MD },
  title: { ...TEXT.PAGE_TITLE, fontSize: 26 },
  subtitle: { ...TEXT.BODY, color: COLORS.TEXT_SECONDARY, fontSize: 15, lineHeight: 22, marginTop: SPACING.SM },
  group: { marginBottom: SPACING.LG },
  label: { ...TEXT.ROW_TITLE, fontSize: 14, marginBottom: SPACING.SM },
  hint: { ...TEXT.ROW_DETAIL, marginTop: SPACING.XS },
  error: { ...TEXT.ROW_DETAIL, color: COLORS.DANGER, marginTop: SPACING.XS },
  footer: { alignItems: 'center', marginTop: SPACING.XXL, gap: SPACING.SM },
  footerText: { ...TEXT.DIM, color: COLORS.TEXT_TERTIARY },
  footerLink: { ...TEXT.DIM, color: COLORS.TEXT_SECONDARY, textDecorationLine: 'underline' },
});
