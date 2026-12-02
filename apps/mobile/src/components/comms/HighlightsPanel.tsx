import React from 'react';
import { Panel } from '../ui';
import { GalaxyFeedItem, type GalaxyFeedItemData } from './GalaxyFeedItem';

/**
 * HighlightsPanel (3.0 E5, registry key `comms.highlights`, hideable) —
 * "Your Recent Highlights": the server's one recommended story for this
 * captain, inside a collapsible Panel. Renders nothing when there is none.
 */
export const HighlightsPanel: React.FC<{
  items: GalaxyFeedItemData[];
  onToggleReaction?: (feedId: string, reactionType: string) => void;
}> = ({ items, onToggleReaction }) => {
  if (items.length === 0) return null;
  return (
    <Panel title="Your Recent Highlights" emoji="✨" accent="attention" collapsible storageKey="comms.highlights">
      {items.slice(0, 1).map((item) => (
        <GalaxyFeedItem key={`rec-${item.id}`} item={item} myReactions={item.myReactions ?? []} onToggleReaction={onToggleReaction} />
      ))}
    </Panel>
  );
};
