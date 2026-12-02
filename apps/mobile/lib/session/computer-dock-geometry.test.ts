import { describe, expect, test } from 'bun:test';
import {
  DOCK_REFERENCE_TRAY_WIDTH,
  computeComputerDockGeometry,
  resolveDockDirectionalLayout,
} from './computer-dock-geometry';

describe('computer-dock-geometry pure layout helper', () => {
  test('matches reference geometry and ±10% ratios at 380dp tray width', () => {
    const g = computeComputerDockGeometry(DOCK_REFERENCE_TRAY_WIDTH);

    expect(g.trayWidth).toBe(380);
    expect(g.bandHeight).toBe(44);
    expect(g.windowWidth).toBe(60);
    expect(g.windowHeight).toBe(40);
    expect(g.windowAspectRatio).toBe(1.5);
    expect(g.windowInsetStart).toBe(16);
    expect(g.protrusion).toBe(8);
    expect(g.windowComposerGap).toBe(12);
    expect(g.orbSize).toBe(10);
    expect(g.orbGapFromWindow).toBe(12);
    expect(g.trayRadius).toBe(24);
    expect(g.labelFontSize).toBe(15);
    expect(g.detailFontSize).toBe(12.5);

    // Exact vertical invariants (no negative margins, Android touch-safe)
    expect(g.trayTop - g.windowTop).toBe(8);
    expect(g.composerTop - g.windowBottom).toBe(12);
    expect(g.composerTop - g.trayTop).toBe(44);
    expect(g.tapTargetHeight).toBeGreaterThanOrEqual(44);
    expect(g.windowTop).toBeGreaterThanOrEqual(0);

    // Status row centers on the 44dp BAND, NOT on the protruding window
    expect(g.bandCenterY).toBe(g.trayTop + g.bandHeight / 2);
    expect(g.bandCenterY).not.toBe(g.windowCenterY);

    // Target ratios within ±10%
    expect(Math.abs(g.bandHeightRatio - 0.116) / 0.116).toBeLessThanOrEqual(0.1);
    expect(Math.abs(g.windowWidthRatio - 0.157) / 0.157).toBeLessThanOrEqual(0.1);
    expect(Math.abs(g.windowHeightRatio - 0.104) / 0.104).toBeLessThanOrEqual(0.1);
  });

  test('stays well-proportioned on 360dp small screens (328dp tray) and mirrors cleanly in RTL', () => {
    const small = computeComputerDockGeometry(328);
    expect(small.bandHeight).toBe(44);
    expect(small.windowWidth).toBe(60);
    expect(small.windowHeight).toBe(40);
    expect(small.textMaxWidth).toBeGreaterThanOrEqual(180);

    const ltr = resolveDockDirectionalLayout(small, false);
    const rtl = resolveDockDirectionalLayout(small, true);

    expect(ltr.windowLeft).toBe(32); // 16 tray inset + 16 start inset
    expect(ltr.windowRight).toBeUndefined();
    expect(rtl.windowRight).toBe(32);
    expect(rtl.windowLeft).toBeUndefined();
    expect(ltr.statusRowInsetStart).toBe(88); // 16 + 60 + 12
    expect(rtl.statusRowInsetStart).toBe(88);
  });
});
