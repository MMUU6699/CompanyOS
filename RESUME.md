# CompanyOS Mobile — Session Computer Dock & Sheet Resume

## Current State

- **Branch**: `dev` (`MMUU6699/CompanyOS`)
- **Mobile Version**: `1.6.52` (`versionCode 9`, synchronized across all 6 native version sites via `apps/mobile/scripts/set-version.mjs`)
- **Scope Completed** (without touching `ChatBox`, `SessionChatInput`, `Composer`, chat transcript layout, or backend):
  1. **Active-Only ComputerDock Lifecycle (`ComputerDock`, `SessionComputerComposerShell`, `computer-steps.ts`, `useDesktopThumbnail.ts`)**:
     - `shouldShowComputerDock` returns `true` **only** while the agent is actively executing (`isBusy && !isWaitingForUser && !isOffline && sandboxStatus !== 'stopped'/'archived' && !connectError && !unreachable`).
     - When a task completes, stops, cancels, fails, goes offline, or pauses awaiting user input/permission (`pendingQuestions` / `pendingPermissions`), `SessionComputerComposerShell` unmounts BOTH `ComputerDockShell`'s tray/border/shadow and `ComputerDock`'s `54dp` slot/floating card together in the same frame so `SessionChatInput` returns flush with zero gap or flash.
     - `deriveComputerState` separates `activeStep` (full session history for `ComputerSheet`) from `currentRunStep` (strictly scoped to the current live turn) and `isSessionLive` (`status === 'working'`), eliminating stale `"Ready · Reading page"` copy and cross-turn step bleed.
     - `useDesktopThumbnail` accepts `resetKey={state.currentTurnId}`, clears `uri` immediately when polling disables or the turn/sandbox changes, enforces a `3.5s` timeout, and validates PNG/JPEG/WEBP magic bytes before rendering.
     - Retains the verbatim MIT-licensed `Simpleyyt/ai-manus` Lottie indicator (`apps/mobile/components/animations/manus-live-status.json`, SHA-256 `a4a1ddc4540dffcdc66b54dab665d66bbbf06b1f12bca28e77cee28c9924da3b`, `speed={2}`) during active `Working`.
  2. **Redesigned Adaptive `ComputerSheet` (`apps/mobile/components/session/computer/ComputerSheet.tsx`)**:
     - **Minimal header**: `SheetTitleRow` (`X`, normalized `My Kortix's computer` / `حاسوب My Kortix`) + ONE compact `[🖥️ ▾]` dropdown pill (`Activity view`, `Live desktop`, `All steps`, `Full screen` when live) — removes the bulky top `Live view | Steps (N)` segmented bar.
     - **ONE adaptive central activity card**:
       - *Live Browser / Desktop*: centered trusted host bar (`github.com`), WebView with `4s` `AbortController` preflight probe timeout + `4.5s` paint watchdog + `detectValidImageMime` snapshot fallback labeled honestly **`Last snapshot · View only`** (never `Live`), floating bottom-center **`Take control`** pill only when `stream_live` and controllable (switching to `You are controlling · Return control`), and automatic fallback to clean Browser Summary Card + `Retry` on timeout/error.
       - *Non-visual MCP / Connector / Search*: structured header (server/tool name + monospace `methodName` + `Copy`) + **`Arguments`** and **`Result`** sections — never a desktop/connecting box.
       - *Terminal / Files*: focused command/output or diff card + `Open` / `Copy`.
       - *Historical Browser*: instant centered host bar + screenshot (`Preview`) or Browser Summary Card + collapsible `Details` + optional `Live desktop` CTA.
     - **Calm 2-line activity description below card** (`formatComputerSheetActivity`): present tense (`My Kortix is using Browser`) only while live, past tense (`My Kortix used Browser`) when completed or reviewing history.
     - **Interactive timeline scrubber + 3-column bottom bar**: tap-to-seek track + `<` / center status / `>`. Center shows `• Live` strictly while `state.isSessionLive && resolved.isAtLatest`, clickable `Jump to live` when scrubbed back during a live run, and honest non-live status (`Finished · X / Y` / `انتهى العمل · X / Y`, `Waiting`, `Stopped`, `Error`, `Offline`) after completion.
     - **Open-sheet completion safety**: stopping or completing a session while `ComputerSheet` is open keeps the sheet open and all steps scrubbable while immediately turning `Live` off and switching tense to past.

## State Sources & Stale-Leak Audit (FACT vs INFERENCE)

| State / Concept | Verified Source in Code (`FACT`) | Prior Bug / Stale Leak Fixed |
|---|---|---|
| Active execution (`working`) | `SessionPage.tsx:553` `isBusy` (`runtime.isBusy` on root thread, `sessionStatus` on sub-thread) + `packages/sdk/.../turn.ts:482` `turn.live` | `shouldShowComputerDock` returned `true` whenever `sandboxUrl` or historical steps existed, keeping the dock permanently mounted after completion. |
| Waiting for user input | `SessionPage.tsx:544-545,716` `hasQuestion \|\| pendingPermissions.length > 0` -> `isWaitingForUser` | Dock remained mounted during permission/question waits; now hides completely while `ComputerSheet` reports `Waiting`. |
| Finished / idle / stopped / error | `isBusy === false`, `lastTurn?.error`, `sandboxStatus`, `useOnlineStatus()`, `useSandboxReachability(sandboxUrl)` | `deriveComputerDockView` paired `label: 'Ready'` with stale `activeStep.humanDetail` (`Reading page`), and `useDesktopThumbnail` retained the previous frame across `working -> idle`. |
| Cross-turn isolation | `deriveComputerState` now tracks `currentTurnId` & `currentRunStep` (strictly `step.turnId === liveTurn.id`) | Starting Turn 2 could briefly display Turn 1's browser tool/thumbnail before Turn 2 invoked a tool. |
| Desktop stream liveness | `ComputerSheet.tsx` `LiveDesktopCard`: `GET /v1/p/:externalId/6901/` probe (`4s` timeout) + `4.5s` paint watchdog + `voxl_live` / `voxl_fallback` | Initial `fetch` probe had no timeout and paint watchdog only ran in `stream_connecting`, causing infinite `"Connecting to live desktop..."`. |
| Timeline `Live` status | `resolveComputerStepIndex(filteredSteps, selectedStepId, state.isSessionLive)` + `showLiveBadge = state.isSessionLive && resolved.isAtLatest` | Prior `resolved.isLive` checked only `selectedStepId === null`, displaying a green `• Live` dot and `"is using Browser"` after completion; fallback snapshots falsely said `"Live snapshot · View only"`. |

## Reference Diff vs `Simpleyyt/ai-manus`

- `Simpleyyt/ai-manus` (`ComputerPanel.vue`, `ComputerPanelContent.vue`, `LiveStatusCanvas.vue`, `LoadingIndicator.vue`) has a sidebar/modal computer panel with header controls, step-type adaptive content views (Browser / Terminal / File / Tool), timeline scrubber, and `Jump to live` when scrubbing back.
- Kortix Mobile uses `ai-manus`'s verbatim MIT `live-status-loading.json` (`speed=2`) and adapts its calm single-card + scrubber + `Take control` layout to Kortix's `KortixBottomSheetModal`, `THEME` tokens, narrow `360dp` Android viewports, and Arabic RTL.

## Push-to-`dev` Impact

- On `MMUU6699/CompanyOS`, pushing to `dev` runs `secret-scan.yml` and `secrets-guard.yml`. `mobile-testflight.yml` is gated to `github.repository == 'kortix-ai/CompanyOS'`, and `deploy-dev.yml` is manual dispatch only.

## Verification & Physical-Device Caveat

- Targeted unit/component tests (`bun test` per file across `computer-steps.test.ts`, `computer-dock-geometry.test.ts`, `useDesktopThumbnail.test.ts`, `ComputerDockAndSheet.test.tsx`, `icon-imports.test.ts`, `sheet-imports.test.ts`, `set-version.test.ts`): **36 pass, 0 fail** (`320` assertions).
- TypeScript (`pnpm --filter ./apps/mobile typecheck`): **exit 0**.
- Brand allowlist (`bash .agents/skills/kortix-brand/scripts/audit.sh`): **`✓ clean`**.
- Headless Chrome visual verification at `360dp` (LTR + Arabic RTL): verified active dock, full dock disappearance on completion (0dp gap), redesigned live Browser sheet with floating `Take control`, structured MCP `Arguments`/`Result` card, and finished RTL sheet (`انتهى العمل · 3 / 3`, no `Live`).
- **Release APK (`v1.6.52`, `versionCode 9`, `arm64-v8a`)**:
  - Size: `89,775,098` bytes (`85.62 MiB`), `APK Signature Scheme v2: true`, `0` secret leaks, Hermes bundle symbols verified.
  - SHA-256: `60bcedc129b43771a07286b221ea12dc58cf4f7192ebffed98bbea112fbc82ae`
  - Public Direct Download: `https://raw.githubusercontent.com/MMUU6699/kortix-android-releases/main/kortix-v1.6.52.apk`
- **Physical Android device caveat**: This cloud VM has no `/dev/kvm`, Android emulator, or attached `adb` device. Live on-device testing of `v1.6.52` (`versionCode 9`) on a physical Android phone remains the final user-side confirmation step.
