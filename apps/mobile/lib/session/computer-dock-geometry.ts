/**
 * Pure geometry contract for the Manus-inspired 3-plane `ComputerDock`.
 *
 * Architecture:
 * - Plane 1 (Recessed Status Tray): Soft tinted rounded tray (`trayRadius = 24`)
 *   wrapping behind `SessionChatInput` (`px-4`, `pb-3`, `pt-1`), creating a
 *   constant `46dp` status band above the Composer card with zero vertical jumps
 *   across states and zero double-bordered heaviness.
 * - Plane 2 (Floating Miniature Computer Card): `64x44dp` (`~3:2`, `radius = 12`)
 *   floating above the start edge of the tray (`protrusion = 8dp`), with `4dp`
 *   reserved shadow bleed above `y = 0` (zero negative margins) so Android never
 *   clips the card or its soft elevation and delivers touches across the full card.
 * - Plane 3 (Live Status Row): `20dp` `ManusLiveStatusOrb` stage + `15sp` status
 *   word vertically centered inside the `46dp` status band beside the card, with
 *   clean LTR/RTL mirroring and generous text budget even on `360dp` narrow phones.
 */

export const DOCK_REFERENCE_TRAY_WIDTH = 380;

export interface ComputerDockGeometry {
  trayWidth: number;
  trayHorizontalInset: number;
  trayBottomInset: number;
  trayRadius: number;
  composerTopPadding: number;
  bandHeight: number;
  /** Floating miniature computer card dimensions (dp). */
  windowWidth: number;
  windowHeight: number;
  windowRadius: number;
  windowInsetStart: number;
  protrusion: number;
  shadowBleedTop: number;
  windowComposerGap: number;
  /** ManusLiveStatusOrb square stage size (dp). */
  orbStageSize: number;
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
  windowAspectRatio: number;
}

export interface ComputerDockDirectionalLayout {
  isRtl: boolean;
  flexDirection: 'row' | 'row-reverse';
  textAlign: 'left' | 'right';
  windowLeft: number | undefined;
  windowRight: number | undefined;
  /** Horizontal offset from the start edge of the dock slot where orb + text begins. */
  statusRowStart: number;
  /** Horizontal offset from the end edge of the dock slot where the status row ends. */
  statusRowEnd: number;
}

const TRAY_HORIZONTAL_INSET = 16; // matches SessionChatInput `px-4`
const TRAY_BOTTOM_INSET = 12; // matches SessionChatInput `pb-3`
const TRAY_RADIUS = 24; // matches Composer CARD_RADIUS (24pt)
const COMPOSER_TOP_PADDING = 4; // matches SessionChatInput `pt-1`
const BAND_HEIGHT = 46; // constant 46dp status band above Composer card
const WINDOW_WIDTH = 64; // crisp ~3:2 miniature screen card
const WINDOW_HEIGHT = 44;
const WINDOW_RADIUS = 12; // matches rounded-xl app chrome radius
const WINDOW_INSET_START = 12; // inset from tray inner edge
const PROTRUSION = 8; // card rises 8dp above recessed tray top
const SHADOW_BLEED_TOP = 4; // reserved space so Android never clips shadow
const ORB_STAGE_SIZE = 20; // 72.6% Lottie core = ~14.5dp + blue glow halo
const ORB_GAP_FROM_WINDOW = 10;
const LABEL_GAP_FROM_ORB = 8;
const BAND_END_INSET = 14;
const LABEL_FONT_SIZE = 15;
const DETAIL_FONT_SIZE = 12.5;

/**
 * Computes exact layout numbers for a given tray width (default 380dp).
 *
 * Vertical invariant check:
 * - `windowTop = 4`, `windowBottom = 48` (`4 + 44`)
 * - `trayTop = 12` (`4 + 8`, so card protrudes `8dp` above tray)
 * - `dockSlotHeight = 54` (`12 + 46 - 4`)
 * - `composerTop = 58` (`54 + 4`, leaving a crisp `10dp` tray margin under the card)
 * - `bandCenterY = 35` (`12 + 46 / 2`)
 * - `tapTargetHeight = 54 >= 44`
 */
export function computeComputerDockGeometry(
  trayWidth: number = DOCK_REFERENCE_TRAY_WIDTH,
): ComputerDockGeometry {
  const safeTrayWidth = Math.max(240, Math.round(trayWidth));
  const windowTop = SHADOW_BLEED_TOP;
  const windowBottom = windowTop + WINDOW_HEIGHT;
  const trayTop = SHADOW_BLEED_TOP + PROTRUSION;
  const dockSlotHeight = trayTop + BAND_HEIGHT - COMPOSER_TOP_PADDING;
  const composerTop = dockSlotHeight + COMPOSER_TOP_PADDING;
  const windowComposerGap = composerTop - windowBottom;
  const bandCenterY = trayTop + BAND_HEIGHT / 2;
  const windowCenterY = windowTop + WINDOW_HEIGHT / 2;
  const tapTargetHeight = dockSlotHeight;

  const occupied =
    WINDOW_INSET_START +
    WINDOW_WIDTH +
    ORB_GAP_FROM_WINDOW +
    ORB_STAGE_SIZE +
    LABEL_GAP_FROM_ORB +
    BAND_END_INSET;
  const textMaxWidth = Math.max(100, safeTrayWidth - occupied);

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
    orbStageSize: ORB_STAGE_SIZE,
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
    windowAspectRatio: Number((WINDOW_WIDTH / WINDOW_HEIGHT).toFixed(2)),
  };
}

/**
 * Resolves LTR vs RTL coordinates for the floating card and status row inside
 * the dock slot (coordinates are relative to the full-width dock container).
 */
export function resolveDockDirectionalLayout(
  g: ComputerDockGeometry,
  isRtl: boolean,
): ComputerDockDirectionalLayout {
  const cardEdgeOffset = g.trayHorizontalInset + g.windowInsetStart;
  const statusStart = cardEdgeOffset + g.windowWidth + g.orbGapFromWindow;
  const statusEnd = g.trayHorizontalInset + g.bandEndInset;

  return {
    isRtl,
    flexDirection: isRtl ? 'row-reverse' : 'row',
    textAlign: isRtl ? 'right' : 'left',
    windowLeft: isRtl ? undefined : cardEdgeOffset,
    windowRight: isRtl ? cardEdgeOffset : undefined,
    statusRowStart: statusStart,
    statusRowEnd: statusEnd,
  };
}
