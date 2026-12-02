import React from 'react';
import { Linking } from 'react-native';
import { isSelfHosted } from '../../../config/runtimeConfig';
import { Panel, Row } from '../ui';

/**
 * HelpPanel (3.0 E5, registry key `settings.help`, #1230 / NPE-1) — the
 * glossary page and the credits sheet. On a self-hosted BBS it also links to
 * the documentation the BBS serves itself at `/docs/` (player guide, sysop
 * manual) — a path on the page's own origin, opened in a new tab.
 */
export const HelpPanel: React.FC<{ onOpenGlossary: () => void; onOpenCredits: () => void }> = ({ onOpenGlossary, onOpenCredits }) => (
  <Panel title="Help" emoji="📖" accent="info" panelKey="settings.help">
    <Row emoji="📖" title="Game Glossary" detail="Turns, alignment, contraband, ports, corps, seasons — explained" onPress={onOpenGlossary} />
    {isSelfHosted() && (
      <Row
        emoji="📚"
        title="Player Guide & Docs"
        detail="How to play, and how this BBS is run"
        onPress={() => { Linking.openURL('/docs/').catch(() => {}); }}
      />
    )}
    <Row emoji="🛰️" title="Credits" detail="The studio, the Trade Wars attribution, and our thanks" onPress={onOpenCredits} />
  </Panel>
);
