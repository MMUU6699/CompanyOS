# CompanyOS Mobile — Session Computer & Live Status Resume

## Current State

- **Branch**: `dev` (`MMUU6699/CompanyOS`)
- **Mobile Version**: `1.6.51` (`versionCode 8`, synchronized across all 6 native version sites via `apps/mobile/scripts/set-version.mjs`)
- **Scope Completed**: Redesigned ONLY the two Session Computer dock elements above `SessionChatInput` without modifying `ChatBox` / `SessionChatInput` / `Composer` or chat transcript layout:
  1. **Live Status Indicator (`ManusLiveStatusOrb`)**: Uses the verbatim MIT-licensed Lottie asset `frontend/src/assets/live-status-loading.json` from `Simpleyyt/ai-manus` (`apps/mobile/components/animations/manus-live-status.json`, SHA-256 `a4a1ddc4540dffcdc66b54dab665d66bbbf06b1f12bca28e77cee28c9924da3b`) at `speed={2}` via `lottie-react-native` (`com.airbnb.android:lottie:6.7.1`).
  2. **Floating Miniature Computer Card (`ComputerDock`)**: 3-plane floating `64×44dp` card (`radius 12dp`, `+8dp` protrusion above a `46dp` recessed status tray, zero negative margins, `10dp` gap above Composer card, clean LTR/RTL mirroring and narrow `360dp` Android support).

## Files Modified / Added

| File | Role |
|---|---|
| `apps/mobile/components/animations/manus-live-status.json` | Verbatim MIT-licensed `live-status-loading.json` from `Simpleyyt/ai-manus` (3 vector shape layers, animated radial gradient `t: 2`, morphing corner radius `16 -> 50 -> 16`, `0 -> 360` rotation, Gaussian blur `ty: 29`). |
| `apps/mobile/components/animations/MANUS_LIVE_STATUS.LICENSE.txt` | MIT copyright and license attribution for `Simpleyyt/ai-manus`. |
| `apps/mobile/components/session/computer/ManusLiveStatusOrb.tsx` | Plays `manus-live-status.json` at `speed={2}` (`renderMode="SOFTWARE"` on Android for uniform `BlurMaskFilter` rendering) ONLY during real `Working`; freezes at `progress={0.22}` under `reducedMotion`; unmounts Lottie and renders calm static indicators for `Ready`, `Waiting`, `Waking`, `Stopped`/`Offline`, and `Error`. |
| `apps/mobile/lib/session/computer-dock-geometry.ts` | Pure geometry contract for the 3-plane floating card (`64×44dp`, `+8dp` protrusion, `4dp` shadow bleed, `46dp` status band, `54dp` slot, `20dp` orb stage) with LTR/RTL directional mirroring and `360dp` narrow-phone validation. |
| `apps/mobile/components/session/computer/ComputerDock.tsx` | Renders recessed soft-edged tray (`ComputerDockShell`), floating `64×44dp` card (`MiniCardContent`: validated live screenshot, miniature terminal/file/browser/MCP text snippet, or honest monitor + caption), and `ManusLiveStatusOrb` + status label; pressing card or bar opens existing `ComputerSheet` (`openComputer` + `measureInWindow`) preserving `Live view` and `Take control`. |
| `apps/mobile/lib/session/computer-steps.ts` | Pure state machine covering `Ready -> Working -> Waiting -> Completed -> Error`; binds `isWaitingForUser` (`pendingQuestions` / `pendingPermissions`) and latest turn `error` so animation stops immediately; classifies tools by actual runtime behavior (excludes delegation/bookkeeping such as `agent`, `agent_spawn`, `task`, `workflow`, `session_spawn`, `session_read`, `todowrite`, `question`, `memory`; preserves real computer/deliverable tools such as `agent-browser`, `bash`, `codemode`, `read`/`write`/`edit`, `kortix_connectors`, `kortix_apps`, `kortix_artifacts`, `kortix_drives`, `mcp__*`). |
| `apps/mobile/components/session/computer/base64.ts` & `useDesktopThumbnail.ts` | Validates thumbnail `content-type` and PNG/JPEG/WEBP magic bytes (`>= 256` bytes) before rendering so HTML error pages or empty buffers never appear as a live frame; polls only during active `Working` browser/desktop steps while foregrounded and sheet closed. |
| `apps/mobile/components/session/SessionPage.tsx` | Passes `isWaitingForUser` (`hasQuestion || pendingPermissions.length > 0`) and `turnError` (latest turn `error`) to `<ComputerDock />` without modifying `SessionChatInput`. |
| `apps/mobile/components/session/SessionConnecting.tsx` | Aligns `WakingDockComposer` (`dotAnimated: false`) with non-working static indicator behavior. |
| `apps/mobile/locales/en.json` | Adds `computer.waiting` (`"Waiting for you"`). |

## Reference Diff vs `Simpleyyt/ai-manus`

- `Simpleyyt/ai-manus` does **not** implement a floating miniature computer card above `ChatBox`; it has `ComputerPanel.vue` (sidebar/dialog), `TakeControlBanner.vue`, `LoadingIndicator.vue`, and `LiveStatusCanvas.vue`.
- In Kortix Mobile, the live status indicator uses `ai-manus`'s exact `live-status-loading.json` + `speed=2` behavior, while the floating `64×44dp` miniature card follows the attached Manus mobile visual reference (`Screenshot_20261206_143716_Manus.jpg` and `Screenshot_20261206_143731_Manus.jpg`).

## Push-to-`dev` Impact

- Pushing to `dev` runs `secret-scan.yml`, `secrets-guard.yml`, and (for `apps/mobile/**` source edits) `mobile-testflight.yml` (iOS-only TestFlight build). `deploy-dev.yml` is manual dispatch only.

## Verification & Open Physical-Device Check

- Unit/component tests (`bun test --isolate` across 7 files including `set-version.test.ts`, `icon-imports.test.ts`, `sheet-imports.test.ts`, `computer-dock-geometry.test.ts`, `computer-steps.test.ts`, `useDesktopThumbnail.test.ts`, `ComputerDockAndSheet.test.tsx`): **33 pass, 0 fail**.
- TypeScript (`pnpm --filter ./apps/mobile typecheck`): **exit 0**.
- Brand allowlist (`bash .agents/skills/kortix-brand/scripts/audit.sh`): **`✓ clean`**.
- `lottie-android:6.7.1` bytecode audit (`classes.jar`): confirmed native parsing & rendering for `ty: 29` (`BlurEffectParser` -> `BlurMaskFilter`), animated `GradientFill`, `RectangleShape`, and `ShapeStroke`; Android `<LottieView>` uses `renderMode="SOFTWARE"` for consistent GPU blur output.
- **Release APK (`v1.6.51`, `versionCode 8`, `arm64-v8a`)**:
  - Size: `89,765,018` bytes (`85.6 MiB`), `APK Signature Scheme v2: true`, `0` secret leaks.
  - SHA-256: `47546eb6b38465ec60cd69b06c2aa1d55fd837a1dc187e43c08dde08073d1004`
  - Public Direct Download: `https://raw.githubusercontent.com/MMUU6699/kortix-android-releases/main/kortix-v1.6.51.apk`
- **Physical Android device caveat**: This cloud VM has no `/dev/kvm`, Android emulator, or attached `adb` device. Live animation motion was visually verified via headless Chrome rendering of the exact `manus-live-status.json` keyframes at `speed=2`, and the signed `arm64-v8a` APK (`v1.6.51`, `versionCode 8`) must be visually confirmed on a real Android phone for final on-device sign-off.
