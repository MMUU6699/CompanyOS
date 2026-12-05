import { describe, expect, test } from 'bun:test';
import {
  DOCK_REFERENCE_TRAY_WIDTH,
  computeComputerDockGeometry,
  resolveDockDirectionalLayout,
} from './computer-dock-geometry';

describe('computer-dock-geometry flush crown layout', () => {
  test('enforces flush 44dp crown invariants with zero protrusion at 380dp tray width', () => {
    const g = computeComputerDockGeometry(DOCK_REFERENCE_TRAY_WIDTH);

    expect(g.trayWidth).toBe(380);
    expect(g.bandHeight).toBe(44);
    expect(g.trayTop).toBe(0);
    expect(g.dockSlotHeight).toBe(40);
    expect(g.composerTop).toBe(44);
    expect(g.composerTop - g.trayTop).toBe(44);
    expect(g.tapTargetHeight).toBeGreaterThanOrEqual(44);
    expect(g.bandCenterY).toBe(22);
    expect(g.orbStageSize).toBe(22);
    expect(g.previewWidth).toBe(28);
    expect(g.previewHeight).toBe(18);
    expect(g.trayRadius).toBe(24);
    expect(g.labelFontSize).toBe(14);
    expect(g.detailFontSize).toBe(12.5);
  });

  test('stays well-proportioned on 360dp small screens (328dp tray) and mirrors cleanly in RTL', () => {
    const small = computeComputerDockGeometry(328);
    expect(small.bandHeight).toBe(44);
    expect(small.dockSlotHeight).toBe(40);
    expect(small.textMaxWidth).toBeGreaterThanOrEqual(160);

    const ltr = resolveDockDirectionalLayout(small, false);
    const rtl = resolveDockDirectionalLayout(small, true);

    expect(ltr.isRtl).toBe(false);
    expect(ltr.flexDirection).toBe('row');
    expect(ltr.textAlign).toBe('left');

    expect(rtl.isRtl).toBe(true);
    expect(rtl.flexDirection).toBe('row-reverse');
    expect(rtl.textAlign).toBe('right');
  });
});
