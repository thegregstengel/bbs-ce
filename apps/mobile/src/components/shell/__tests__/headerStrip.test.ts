/**
 * #588 / #580 — the header strip and the bars/tier layout guards.
 *
 * The strip's items are pure data (headerStrip.ts): credits must be in the
 * line at every width and only turns may shrink. The style guards read the
 * component sources (same approach as the raw-hex ratchet): VitalBar's root
 * must not be `flex: 1` (flexBasis 0 in a column parent = the label row
 * clipped on native) and the NPC tier must not ride at the tail of the class
 * line again.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatCredits, headerStripLayout } from '../headerStrip';

const base = { turns: 1000, maxTurns: 1000, credits: 12_345_678, shieldPct: '84%', hullPct: '60%' };

describe('headerStripLayout (#588)', () => {
  it.each([320, 360, 412, 768])('keeps turns · credits · shields · hull at %ipx', (windowWidth) => {
    const { items } = headerStripLayout({ ...base, windowWidth });
    expect(items.map(i => i.key)).toEqual(['turns', 'credits', 'shields', 'hull']);
    expect(items.find(i => i.key === 'credits')?.text).toBe(`💰 ${formatCredits(base.credits)}`);
  });

  it('only turns may shrink — credits, shields and hull never ellipsize', () => {
    const { items } = headerStripLayout({ ...base, windowWidth: 320 });
    expect(items.filter(i => i.canShrink).map(i => i.key)).toEqual(['turns']);
  });

  it('goes compact on a narrow phone and keeps the /max on a wide one', () => {
    expect(headerStripLayout({ ...base, windowWidth: 320 }).items[0].text).toBe('⏳ 1,000');
    expect(headerStripLayout({ ...base, windowWidth: 320 }).fontSize).toBe(12);
    expect(headerStripLayout({ ...base, windowWidth: 412 }).items[0].text).toBe('⏳ 1,000/1,000');
    expect(headerStripLayout({ ...base, windowWidth: 412 }).fontSize).toBe(13);
  });

  it('shows credits even at zero and drops only the absent vitals', () => {
    const { items } = headerStripLayout({ ...base, credits: 0, shieldPct: null, hullPct: null, windowWidth: 320 });
    expect(items.map(i => i.text)).toEqual(['⏳ 1,000', '💰 0']);
  });
});

const read = (...p: string[]) => readFileSync(join(__dirname, '..', '..', ...p), 'utf8');

describe('layout guards (#588, #580)', () => {
  it('VitalBar root does not flex (stacked in auto-height columns)', () => {
    const src = read('shell', 'VitalBar.tsx');
    const wrap = src.match(/^\s*wrap:\s*\{[^}]*\}/m)?.[0] ?? '';
    expect(wrap).not.toBe('');
    expect(wrap).not.toMatch(/\bflex:\s*1\b/);
    expect(src).not.toMatch(/alignItems:\s*'baseline'/);
  });

  it('the header strip never wraps', () => {
    const src = read('HeaderBar.tsx');
    const items = src.match(/^\s*stripItems:\s*\{[^}]*\}/m)?.[0] ?? '';
    expect(items).toMatch(/flexWrap:\s*'nowrap'/);
  });

  it('NPC tier is its own badge, not the tail of the class line', () => {
    for (const f of ['NpcEngageModal.tsx', 'NPCEncounterModal.tsx']) {
      const src = read('npc', f);
      expect(src).toMatch(/<TierBadge\b/);
      expect(src).not.toMatch(/\(Tier \{/);
      expect(src).not.toMatch(/\(Tier \$\{/);
    }
  });
});
