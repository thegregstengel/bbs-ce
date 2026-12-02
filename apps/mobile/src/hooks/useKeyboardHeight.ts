/**
 * The on-screen keyboard's height (dp), 0 while it is closed.
 *
 * Replaces React Native's KeyboardAvoidingView at the tab-screen root
 * (v2.5.3). On Android RN 0.81 reports keyboardDidHide with
 * `screenY = visibleDisplayFrame.height()` — a height, not a coordinate —
 * and KeyboardAvoidingView keeps that event and computes an overlap from
 * it. On devices where the status bar / cutout / nav-bar math lands the
 * wrong side of zero the "closed" keyboard leaves a phantom overlap, and
 * the avoider pins its first-layout height (`flex: 0`), pushing the bottom
 * tab bar half off screen. Device-dependent, permanent after the first
 * keyboard use — the v2.5.2 "half the toolbar is missing" report.
 *
 * endCoordinates.height is the one number every native platform reports
 * reliably, so native uses nothing else: no frames, no window coordinates.
 * - Android (edge-to-edge): IME inset minus the system-bar inset, i.e.
 *   the keyboard ABOVE the navigation bar.
 * - iOS: the full keyboard frame from the screen bottom.
 * - Web: RN fires no keyboard events; derive occlusion from
 *   `window.visualViewport` vs the layout viewport (soft keyboards on
 *   mobile browsers shrink / offset the visual viewport).
 */
import { useEffect, useState } from 'react';
import { Keyboard, Platform } from 'react-native';
import { webKeyboardOcclusion } from '../utils/modalLayout';

export function useKeyboardHeight(): number {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    if (Platform.OS === 'web') {
      if (typeof window === 'undefined') return;
      const vv = window.visualViewport;
      if (!vv) return;
      const update = () => {
        setHeight(webKeyboardOcclusion(window.innerHeight, vv.height, vv.offsetTop));
      };
      update();
      vv.addEventListener('resize', update);
      vv.addEventListener('scroll', update);
      return () => {
        vv.removeEventListener('resize', update);
        vv.removeEventListener('scroll', update);
      };
    }

    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const show = Keyboard.addListener(showEvent, (e) => setHeight(Math.max(0, e.endCoordinates?.height ?? 0)));
    const hide = Keyboard.addListener(hideEvent, () => setHeight(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return height;
}
