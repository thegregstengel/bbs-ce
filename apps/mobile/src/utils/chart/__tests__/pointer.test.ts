import { describe, expect, it } from 'vitest';
import { DRAG_PRESS_SUPPRESS_MS, pressPoint, suppressPressAfterDrag } from '../pointer';
import { hitTest, project, type Camera, type Viewport } from '../projection';
import { resultLabel } from '../search';
import type { ChartSector } from '@bbs/contracts/schemas';

describe('pressPoint (#579 web chart taps)', () => {
  it('native: uses locationX/Y', () => {
    expect(pressPoint({ locationX: 12, locationY: 34, clientX: 999, clientY: 999 }, { left: 1, top: 1 })).toEqual({ x: 12, y: 34 });
  });

  it('web: a DOM MouseEvent (no locationX/Y) maps clientX/Y into the element via its rect', () => {
    expect(pressPoint({ clientX: 150, clientY: 260, offsetX: 3, offsetY: 4 }, { left: 100, top: 200 })).toEqual({ x: 50, y: 60 });
  });

  it('web without a rect falls back to offsetX/Y', () => {
    expect(pressPoint({ clientX: 150, clientY: 260, offsetX: 3, offsetY: 4 }, null)).toEqual({ x: 3, y: 4 });
  });

  it('no usable coordinates → null', () => {
    expect(pressPoint(undefined)).toBeNull();
    expect(pressPoint({})).toBeNull();
    expect(pressPoint({ locationX: Number.NaN, locationY: 1 })).toBeNull();
  });

  it('a web click resolves to the sector drawn under it', () => {
    const viewport: Viewport = { width: 400, height: 300 };
    const camera: Camera = { cx: 10, cy: 10, zoom: 1 };
    const sectors = [
      { number: 1, gridX: 10, gridY: 10 },
      { number: 2, gridX: 12, gridY: 10 },
    ];
    const at = project(12, 10, camera, viewport);
    const rect = { left: 37, top: 145 };
    const point = pressPoint({ clientX: rect.left + at.x, clientY: rect.top + at.y }, rect);
    expect(point).not.toBeNull();
    expect(hitTest(sectors, point!, camera, viewport)?.number).toBe(2);
  });
});

describe('suppressPressAfterDrag', () => {
  it('drops a click that ends a drag, not later ones', () => {
    expect(suppressPressAfterDrag(null, 1000)).toBe(false);
    expect(suppressPressAfterDrag(1000, 1000)).toBe(true);
    expect(suppressPressAfterDrag(1000, 1000 + DRAG_PRESS_SUPPRESS_MS - 1)).toBe(true);
    expect(suppressPressAfterDrag(1000, 1000 + DRAG_PRESS_SUPPRESS_MS)).toBe(false);
    expect(suppressPressAfterDrag(2000, 1000)).toBe(false);
  });
});

describe('resultLabel (Favorites strip)', () => {
  const row = (over: Partial<ChartSector>): ChartSector => ({ number: 73, favorite: false, favoriteTag: null, name: null, ...over }) as ChartSector;
  it('star + number + tag, else name, else bare number', () => {
    expect(resultLabel(73, row({ favorite: true, favoriteTag: 'fuel' }))).toBe('★ 73 · fuel');
    expect(resultLabel(73, row({ favorite: true, name: 'Vega' }))).toBe('★ 73 · Vega');
    expect(resultLabel(73, row({}))).toBe('73');
    expect(resultLabel(73, undefined)).toBe('73');
    expect(resultLabel(73, row({ name: 'Old' }), { names: new Map([[73, 'New']]) })).toBe('73 · New');
  });
});
