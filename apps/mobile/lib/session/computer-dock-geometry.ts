/**
 * Pure geometry contract for the flush architectural `ComputerDock`.
 *
 * Design philosophy ("unified flat instrument, zero protrusion, zero shadow"):
 * - The Computer Bar forms a sleek, constant `44dp` crown integrated flush into
 *   the top of the shared `rounded-3xl` (`24dp`) hairline shell above the
 *   Composer card — zero protruding floating box, zero drop-shadow bleed, and
 *   exact concentric alignment with `SessionChatInput` (`px-4`, `pb-3`, `pt-1`).
 * - Because `bandHeight = 44dp` meets the 44dp touch-target minimum directly,
 *   the entire bar is cleanly tappable without negative margins or Android
 *   overflow/clipping hacks.
 */

export const DOCK_REFERENCE_TRAY_WIDTH = 380;

export interface ComputerDockGeometry {
  trayWidth: number;
  trayHorizontalInset: number;
  trayBottomInset: number;
  trayRadius: number;
  composerTopPadding: number;
  bandHeight: number;
  /** Inline flush browser micro-thumbnail dimensions (zero protrusion). */
  previewWidth: number;
  previewHeight: number;
  previewRadius: number;
  /** VitalPulseOrb square stage size (dp). */
  orbStageSize: number;
  rowPaddingHorizontal: number;
  rowGap: number;
  labelFontSize: number;
  detailFontSize: number;
  // Exact Y coordinates measured from dock slot top (y = 0)
  trayTop: number;
  dockSlotHeight: number;
  composerTop: number;
  bandCenterY: number;
  tapTargetHeight: number;
  // Remaining horizontal budget for status label + optional detail
  textMaxWidth: number;
}

export interface ComputerDockDirectionalLayout {
  isRtl: boolean;
  flexDirection: 'row' | 'row-reverse';
  textAlign: 'left' | 'right';
}

const TRAY_HORIZONTAL_INSET = 16; // matches SessionChatInput `px-4`
const TRAY_BOTTOM_INSET = 12; // matches SessionChatInput `pb-3`
const TRAY_RADIUS = 24; // matches Composer CARD_RADIUS (24pt)
const COMPOSER_TOP_PADDING = 4; // matches SessionChatInput `pt-1`
const BAND_HEIGHT = 44; // constant 44dp flush band (>= 44dp touch target)
const PREVIEW_WIDTH = 28; // compact 14:9 flush inline thumbnail
const PREVIEW_HEIGHT = 18;
const PREVIEW_RADIUS = 5;
const ORB_STAGE_SIZE = 22;
const ROW_PADDING_HORIZONTAL = 14;
const ROW_GAP = 8;
const LABEL_FONT_SIZE = 14;
const DETAIL_FONT_SIZE = 12.5;
const TRAILING_RESERVE = 84; // reserves comfortable room for Live pill / count + caret

/**
 * Computes exact layout numbers for a given tray width (default 380dp).
 *
 * Vertical invariant check:
 * - `trayTop = 0` (flush top hairline, zero protrusion)
 * - `dockSlotHeight = 40` (`BAND_HEIGHT - COMPOSER_TOP_PADDING = 44 - 4`)
 * - `composerTop = 44` (`dockSlotHeight + COMPOSER_TOP_PADDING = 44`, so the
 *   visible tray band above the Composer card is `44dp` exact!)
 * - `tapTargetHeight = 44` (meets WCAG / Apple HIG / Android 44dp floor)
 */
export function computeComputerDockGeometry(
  trayWidth: number = DOCK_REFERENCE_TRAY_WIDTH,
): ComputerDockGeometry {
  const safeTrayWidth = Math.max(240, Math.round(trayWidth));
  const trayTop = 0;
  const dockSlotHeight = BAND_HEIGHT - COMPOSER_TOP_PADDING;
  const composerTop = dockSlotHeight + COMPOSER_TOP_PADDING;
  const bandCenterY = trayTop + BAND_HEIGHT / 2;
  const tapTargetHeight = BAND_HEIGHT;

  const occupied = ROW_PADDING_HORIZONTAL * 2 + ORB_STAGE_SIZE + ROW_GAP * 2 + TRAILING_RESERVE;
  const textMaxWidth = Math.max(96, safeTrayWidth - occupied);

  return {
    trayWidth: safeTrayWidth,
    trayHorizontalInset: TRAY_HORIZONTAL_INSET,
    trayBottomInset: TRAY_BOTTOM_INSET,
    trayRadius: TRAY_RADIUS,
    composerTopPadding: COMPOSER_TOP_PADDING,
    bandHeight: BAND_HEIGHT,
    previewWidth: PREVIEW_WIDTH,
    previewHeight: PREVIEW_HEIGHT,
    previewRadius: PREVIEW_RADIUS,
    orbStageSize: ORB_STAGE_SIZE,
    rowPaddingHorizontal: ROW_PADDING_HORIZONTAL,
    rowGap: ROW_GAP,
    labelFontSize: LABEL_FONT_SIZE,
    detailFontSize: DETAIL_FONT_SIZE,
    trayTop,
    dockSlotHeight,
    composerTop,
    bandCenterY,
    tapTargetHeight,
    textMaxWidth,
  };
}

/**
 * Resolves LTR vs RTL flex direction and alignment inside the flush dock band.
 */
export function resolveDockDirectionalLayout(
  _geometry: ComputerDockGeometry,
  isRtl: boolean,
): ComputerDockDirectionalLayout {
  return {
    isRtl,
    flexDirection: isRtl ? 'row-reverse' : 'row',
    textAlign: isRtl ? 'right' : 'left',
  };
}
