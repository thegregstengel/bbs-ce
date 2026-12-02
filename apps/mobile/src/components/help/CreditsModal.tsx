import React from 'react';
import { Text, StyleSheet } from 'react-native';
import Constants from 'expo-constants';
import { COLORS, TEXT } from '../../theme';
import { BottomSheet, Panel } from '../ui';

/**
 * CreditsModal — the game's credits surface, reachable from Settings → Help
 * and from the Welcome screen (where the Trade Wars mark is named).
 *
 * It carries exactly three things and stays static — no server calls, no
 * dependencies:
 *
 *  1. The game and the studio.
 *  2. **The Trade Wars attribution.** John Pritchett — the Trade Wars 2002
 *     developer and the Trade Wars trademark holder — asked for a notice
 *     stating the copyright and the trademark are his. He compiles details on
 *     TW-inspired games and cannot have those rights read as lapsed. The
 *     wording below is the same text that ships on the marketing site; keep
 *     the two in sync and do not paraphrase it. Before this screen existed,
 *     the client named "TradeWars 2002" on the Welcome screen with no
 *     attribution at all.
 *  3. Thanks to the early bug hunters.
 *
 * 3.0 E5: THE BottomSheet, one Panel per block.
 */

/** The attribution, verbatim. Exported so a test can pin it. */
export const TRADE_WARS_ATTRIBUTION =
  'Big Bang Smugglers is an independent game, inspired by the classic BBS door ' +
  'game Trade Wars. Trade Wars 2002 is copyright © John Pritchett. Trade Wars™ ' +
  'is a trademark of John Pritchett. Big Bang Smugglers is not affiliated with ' +
  'or endorsed by John Pritchett.';

interface CreditsModalProps {
  visible: boolean;
  onClose: () => void;
}

export const CreditsModal: React.FC<CreditsModalProps> = ({ visible, onClose }) => {
  const appVersion = Constants.expoConfig?.version ?? '2.0.0';

  return (
    <BottomSheet visible={visible} onClose={onClose} title="Credits" emoji="🛰️" maxHeightFraction={0.85}>
      <Panel title="BIG BANG SMUGGLERS" accent="info" value={`v${appVersion}`}>
        <Text style={styles.studio}>Protovision Games</Text>
      </Panel>

      <Panel title="Trade Wars" accent="info">
        <Text style={styles.body}>{TRADE_WARS_ATTRIBUTION}</Text>
      </Panel>

      <Panel title="Thanks" accent="attention">
        <Text style={styles.body}>
          With thanks to <Text style={styles.handle}>The Plague</Text> and{' '}
          <Text style={styles.handle}>Lucifer</Text> — who broke things early,
          and told us how.
        </Text>
      </Panel>

      <Text style={styles.copyright}>© 2024–2026 Protovision Games</Text>
    </BottomSheet>
  );
};

const styles = StyleSheet.create({
  studio: { ...TEXT.ROW_TITLE, fontSize: 14 },
  body: { ...TEXT.BODY, lineHeight: 20 },
  handle: { color: COLORS.TEXT_PRIMARY, fontWeight: '700' },
  copyright: { ...TEXT.DIM, color: COLORS.TEXT_TERTIARY, fontSize: 12, textAlign: 'center', marginTop: 6 },
});
