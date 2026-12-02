/**
 * Pure geometry contract for the 3-plane `ComputerDock` ("the computer is a
 * window, not a badge").
 *
 * Baseline reference: ~380dp-wide tray (412dp phone with 16dp horizontal
 * insets). Every vertical coordinate is expressed from the top of the dock
 * slot (`y = 0`) using reserved top space (zero negative margins) so Android
 * never clips the protruding window or its soft shadow and delivers touches
 * across the entire protruding region (`tapTargetHeight = 52dp >= 44dp`).
 */

export const DOCK_REFERENCE_TRAY_WIDTH = 380;

export interface ComputerDockGeometry {
  trayWidth: number;
  trayHorizontalInset: number;
  trayBottomInset: number;
  trayRadius: number;
  composerTopPadding: number;
  bandHeight: number;
  windowWidth: number;
  windowHeight: number;
  windowRadius: number;
  windowInsetStart: number;
  protrusion: number;
  shadowBleedTop: number;
  windowComposerGap: number;
  orbSize: number;
  orbHaloSize: number;
  orbGapFromWindow: number;
  labelGapFromOrb: number;
  bandEndInset: number;
  labelFontSize: number;
  detailFontSize: number;
  // Exact Y coordinates measured from dock slot top (y = 0)
  windowTop: number;
  windowBottom: number;
  trayTop: number;
  dockSlotHeight: number;
  composerTop: number;
  bandCenterY: number;
  windowCenterY: number;
  tapTargetHeight: number;
  // Remaining horizontal budget for status label + optional detail
  textMaxWidth: number;
  // Ratios relative to trayWidth
  bandHeightRatio: number;
  windowWidthRatio: number;
  windowHeightRatio: number;
  windowAspectRatio: number;
}

export interface ComputerDockDirectionalLayout {
  isRtl: boolean;
  windowLeft: number | undefined;
  windowRight: number | undefined;
  /** Offset from tray start edge where the orb + text row begins. */
  statusRowInsetStart: number;
  /** Offset from tray end edge where the status row ends. */
  statusRowInsetEnd: number;
}

const TRAY_HORIZONTAL_INSET = 16; // matches SessionChatInput `px-4`
const TRAY_BOTTOM_INSET = 12; // matches SessionChatInput `pb-3`
const TRAY_RADIUS = 24; // matches Composer `rounded-3xl`
const COMPOSER_TOP_PADDING = 4; // matches SessionChatInput `pt-1`
const BAND_HEIGHT = 44; // constant across all active states (11.58% of 380dp)
const WINDOW_WIDTH = 60; // 3:2 aspect (15.79% of 380dp)
const WINDOW_HEIGHT = 40; // (10.53% of 380dp)
const WINDOW_RADIUS = 10;
const WINDOW_INSET_START = 16;
const PROTRUSION = 8; // window top rises 8dp above tray top
const SHADOW_BLEED_TOP = 4; // prevents Android shadow clipping at y = 0
const ORB_SIZE = 10;
const ORB_HALO_SIZE = 20;
const ORB_GAP_FROM_WINDOW = 12;
const LABEL_GAP_FROM_ORB = 10;
const BAND_END_INSET = 16;
const LABEL_FONT_SIZE = 15;
const DETAIL_FONT_SIZE = 12.5;

/**
 * Computes exact layout numbers for a given tray width (default 380dp).
 *
 * Vertical invariant check:
 * - `windowTop = 4`, `windowBottom = 44`
 * - `trayTop = 12` (`8dp` below `windowTop` -> `protrusion = 8`)
 * - `dockSlotHeight = 52` (`4 + 8 + 44 - 4 = 52`)
 * - `composerTop = 52 + 4 = 56` (`44 + 12 = 56` -> `windowComposerGap = 12`;
 *   `12 + 44 = 56` -> visible tray band above composer = `44dp` exact!)
 * - `bandCenterY = 12 + 22 = 34` (centered in the band, NOT on the window `24`)
 */
export function computeComputerDockGeometry(
  trayWidth: number = DOCK_REFERENCE_TRAY_WIDTH,
): ComputerDockGeometry {
  const safeTrayWidth = Math.max(240, Math.round(trayWidth));
  const windowTop = SHADOW_BLEED_TOP;
  const windowBottom = windowTop + WINDOW_HEIGHT;
  const trayTop = SHADOW_BLEED_TOP + PROTRUSION;
  const dockSlotHeight = SHADOW_BLEED_TOP + PROTRUSION + BAND_HEIGHT - COMPOSER_TOP_PADDING;
  const composerTop = dockSlotHeight + COMPOSER_TOP_PADDING;
  const windowComposerGap = composerTop - windowBottom;
  const bandCenterY = trayTop + BAND_HEIGHT / 2;
  const windowCenterY = windowTop + WINDOW_HEIGHT / 2;
  const tapTargetHeight = dockSlotHeight;

  const statusStart =
    WINDOW_INSET_START + WINDOW_WIDTH + ORB_GAP_FROM_WINDOW + ORB_SIZE + LABEL_GAP_FROM_ORB;
  const textMaxWidth = Math.max(80, safeTrayWidth - statusStart - BAND_END_INSET);

  return {
    trayWidth: safeTrayWidth,
    trayHorizontalInset: TRAY_HORIZONTAL_INSET,
    trayBottomInset: TRAY_BOTTOM_INSET,
    trayRadius: TRAY_RADIUS,
    composerTopPadding: COMPOSER_TOP_PADDING,
    bandHeight: BAND_HEIGHT,
    windowWidth: WINDOW_WIDTH,
    windowHeight: WINDOW_HEIGHT,
    windowRadius: WINDOW_RADIUS,
    windowInsetStart: WINDOW_INSET_START,
    protrusion: PROTRUSION,
    shadowBleedTop: SHADOW_BLEED_TOP,
    windowComposerGap,
    orbSize: ORB_SIZE,
    orbHaloSize: ORB_HALO_SIZE,
    orbGapFromWindow: ORB_GAP_FROM_WINDOW,
    labelGapFromOrb: LABEL_GAP_FROM_ORB,
    bandEndInset: BAND_END_INSET,
    labelFontSize: LABEL_FONT_SIZE,
    detailFontSize: DETAIL_FONT_SIZE,
    windowTop,
    windowBottom,
    trayTop,
    dockSlotHeight,
    composerTop,
    bandCenterY,
    windowCenterY,
    tapTargetHeight,
    textMaxWidth,
    bandHeightRatio: BAND_HEIGHT / safeTrayWidth,
    windowWidthRatio: WINDOW_WIDTH / safeTrayWidth,
    windowHeightRatio: WINDOW_HEIGHT / safeTrayWidth,
    windowAspectRatio: WINDOW_WIDTH / WINDOW_HEIGHT,
  };
}

/**
 * Resolves LTR vs RTL horizontal placement inside the tray (which itself sits
 * at `trayHorizontalInset` from screen edges).
 */
export function resolveDockDirectionalLayout(
  geometry: ComputerDockGeometry,
  isRtl: boolean,
): ComputerDockDirectionalLayout {
  const windowAnchorFromScreen = geometry.trayHorizontalInset + geometry.windowInsetStart;
  const statusRowInsetStart =
    geometry.windowInsetStart + geometry.windowWidth + geometry.orbGapFromWindow;
  return {
    isRtl,
    windowLeft: isRtl ? undefined : windowAnchorFromScreen,
    windowRight: isRtl ? windowAnchorFromScreen : undefined,
    statusRowInsetStart,
    statusRowInsetEnd: geometry.bandEndInset,
  };
}
