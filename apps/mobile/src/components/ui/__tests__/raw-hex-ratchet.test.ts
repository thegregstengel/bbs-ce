/**
 * Raw-hex ratchet (3.0 E1, #507). theme.ts is the one copy of every colour.
 *
 * Every other file under apps/mobile/src may only carry as many hex literals
 * as the baseline recorded when the rule landed; new files must carry none.
 * A file that SHRINKS can lower the baseline (run with RATCHET_WRITE=1), so
 * the number only ever goes down. Regenerate deliberately, never to pass.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '..', '..', '..');
const BASELINE_PATH = join(__dirname, 'raw-hex-baseline.json');
// A colour is a hex run INSIDE a string literal (`'#64ffda'`); `#507` in a
// comment is an issue number, not a colour.
const HEX = /#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?(?:[0-9a-fA-F]{2})?(?=['"`])/g;
const ALLOW = new Set(['theme.ts']);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === 'node_modules' || name === '__tests__') continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(tsx?|js)$/.test(name)) out.push(p);
  }
  return out;
}

function count(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const file of walk(SRC)) {
    const rel = relative(SRC, file).split('\\').join('/');
    if (ALLOW.has(rel)) continue;
    const n = (readFileSync(file, 'utf8').match(HEX) ?? []).length;
    if (n > 0) counts[rel] = n;
  }
  return counts;
}

describe('raw hex ratchet', () => {
  it('no file carries more raw hex colours than the baseline; new files carry none', () => {
    const now = count();
    if (process.env.RATCHET_WRITE === '1') {
      writeFileSync(BASELINE_PATH, JSON.stringify(now, null, 2) + '\n');
    }
    const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Record<string, number>;
    const offenders: string[] = [];
    for (const [file, n] of Object.entries(now)) {
      const allowed = baseline[file] ?? 0;
      if (n > allowed) offenders.push(`${file}: ${n} raw hex literal(s), baseline ${allowed} — use theme.ts tokens`);
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
    const shrunk = Object.entries(baseline).filter(([f, n]) => (now[f] ?? 0) < n);
    if (shrunk.length > 0 && process.env.CI) {
      console.log(`raw-hex ratchet: ${shrunk.length} file(s) shrank — run RATCHET_WRITE=1 pnpm --filter @bbs/mobile test to lower the baseline`);
    }
  });

  it('the 3.0 primitives carry no raw hex at all', () => {
    const now = count();
    const dirty = Object.keys(now).filter((f) => f.startsWith('components/ui/') || f === 'screens/DesignGalleryScreen.tsx');
    expect(dirty).toEqual([]);
  });
});
