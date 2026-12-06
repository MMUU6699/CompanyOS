import { describe, expect, test } from 'bun:test';
import {
  DOCK_REFERENCE_TRAY_WIDTH,
  computeComputerDockGeometry,
  resolveDockDirectionalLayout,
} from './computer-dock-geometry';

describe('computer-dock-geometry Manus 3-plane floating card layout', () => {
  test('enforces floating 64x44dp card + 46dp recessed band invariants with zero negative margins at 380dp', () => {
    const g = computeComputerDockGeometry(DOCK_REFERENCE_TRAY_WIDTH);

    expect(g.trayWidth).toBe(380);
    expect(g.trayHorizontalInset).toBe(16);
    expect(g.trayBottomInset).toBe(12);
    expect(g.trayRadius).toBe(24);
    expect(g.windowWidth).toBe(64);
    expect(g.windowHeight).toBe(44);
    expect(g.windowRadius).toBe(12);
    expect(g.protrusion).toBe(8);
    expect(g.shadowBleedTop).toBe(4);
    expect(g.windowTop).toBe(4);
    expect(g.windowBottom).toBe(48);
    expect(g.trayTop).toBe(12);
    expect(g.bandHeight).toBe(46);
    expect(g.dockSlotHeight).toBe(54);
    expect(g.composerTop).toBe(58);
    expect(g.windowComposerGap).toBe(10);
    expect(g.bandCenterY).toBe(35);
    expect(g.orbStageSize).toBe(20);
    expect(g.tapTargetHeight).toBeGreaterThanOrEqual(44);
    expect(g.textMaxWidth).toBeGreaterThanOrEqual(200);
  });

  test('stays comfortable on 360dp narrow Android screens (328dp tray) and mirrors cleanly in RTL', () => {
    const narrow = computeComputerDockGeometry(328);
    expect(narrow.windowWidth).toBe(64);
    expect(narrow.windowHeight).toBe(44);
    expect(narrow.bandHeight).toBe(46);
    expect(narrow.dockSlotHeight).toBe(54);
    expect(narrow.textMaxWidth).toBeGreaterThanOrEqual(190);

    const ltr = resolveDockDirectionalLayout(narrow, false);
    const rtl = resolveDockDirectionalLayout(narrow, true);

    expect(ltr.flexDirection).toBe('row');
    expect(ltr.textAlign).toBe('left');
    expect(ltr.windowLeft).toBe(28);
    expect(ltr.windowRight).toBeUndefined();
    expect(ltr.statusRowStart).toBe(102);

    expect(rtl.flexDirection).toBe('row-reverse');
    expect(rtl.textAlign).toBe('right');
    expect(rtl.windowRight).toBe(28);
    expect(rtl.windowLeft).toBeUndefined();
    expect(rtl.statusRowStart).toBe(102);
  });
});
