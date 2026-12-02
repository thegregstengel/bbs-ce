import {
  MIN_MODAL_CARD_HEIGHT,
  modalCardMaxHeight,
  overlayInsetPadding,
  sheetBodyMaxHeight,
  sheetInsetPadding,
  webKeyboardOcclusion,
} from '../modalLayout';

describe('overlayInsetPadding', () => {
  it('adds the gutter to every inset', () => {
    // landscape phone: cutout on the left, 3-button nav on the right
    expect(overlayInsetPadding({ top: 0, bottom: 0, left: 32, right: 48 }, 16)).toEqual({
      paddingTop: 16,
      paddingBottom: 16,
      paddingLeft: 48,
      paddingRight: 64,
    });
  });

  it('is just the gutter when there are no insets (web)', () => {
    expect(overlayInsetPadding({ top: 0, bottom: 0, left: 0, right: 0 }, 24)).toEqual({
      paddingTop: 24,
      paddingBottom: 24,
      paddingLeft: 24,
      paddingRight: 24,
    });
  });
});

describe('sheetInsetPadding', () => {
  it('clears the nav bar and side insets but leaves the top alone', () => {
    // portrait phone, 3-button nav bar 48dp
    const p = sheetInsetPadding({ top: 40, bottom: 48, left: 0, right: 0 }, 16);
    expect(p).toEqual({ paddingBottom: 64, paddingLeft: 16, paddingRight: 16 });
    expect(p).not.toHaveProperty('paddingTop');
  });
});

describe('webKeyboardOcclusion', () => {
  it('is zero when the visual viewport fills the layout viewport', () => {
    expect(webKeyboardOcclusion(800, 800, 0)).toBe(0);
  });

  it('returns the soft-keyboard band when the visual viewport shrinks', () => {
    // mobile browser: 800 layout, 500 visible, no pan
    expect(webKeyboardOcclusion(800, 500, 0)).toBe(300);
  });

  it('counts visualViewport.offsetTop when the browser pans the page', () => {
    expect(webKeyboardOcclusion(800, 500, 40)).toBe(260);
  });

  it('never goes negative', () => {
    expect(webKeyboardOcclusion(500, 800, 0)).toBe(0);
  });
});

describe('sheetBodyMaxHeight', () => {
  it('matches the pre-keyboard BottomSheet formula', () => {
    // 800 window, 40 top inset, 0.8 fraction → floor((800-40)*0.8) = 608
    expect(sheetBodyMaxHeight(800, 40, 0.8)).toBe(608);
  });

  it('shrinks by the keyboard lift so the sheet fits above the IME', () => {
    // 300dp keyboard → floor((800-40-300)*0.8) = 368
    expect(sheetBodyMaxHeight(800, 40, 0.8, 300)).toBe(368);
  });

  it('never goes negative when the keyboard eats the window', () => {
    expect(sheetBodyMaxHeight(800, 40, 0.9, 900)).toBe(0);
  });
});

describe('modalCardMaxHeight', () => {
  it('subtracts safe-area insets and the gutter on both edges', () => {
    // 800px phone, 24 notch + 16 home bar, 24px gutter → 800 - 40 - 48
    expect(modalCardMaxHeight(800, { top: 24, bottom: 16 }, 24)).toBe(712);
  });

  it('uses the full window minus gutters when there are no insets (web)', () => {
    expect(modalCardMaxHeight(640, { top: 0, bottom: 0 }, 24)).toBe(592);
  });

  it('always leaves the card shorter than the window on normal sizes', () => {
    for (const h of [568, 640, 740, 844, 1080]) {
      expect(modalCardMaxHeight(h, { top: 0, bottom: 0 }, 24)).toBeLessThan(h);
    }
  });

  it('never collapses below the floor on tiny windows', () => {
    expect(modalCardMaxHeight(200, { top: 20, bottom: 20 }, 24)).toBe(MIN_MODAL_CARD_HEIGHT);
  });

  it('returns an integer', () => {
    expect(Number.isInteger(modalCardMaxHeight(733.5, { top: 0, bottom: 0 }, 24))).toBe(true);
  });
});
