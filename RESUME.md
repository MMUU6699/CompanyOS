# CompanyOS — Composer Fix, Server-Backed HUMAIN Live Voice & Mobile Resume

## Current State

- **Branch**: `dev` (`MMUU6699/CompanyOS`)
- **Mobile Version**: `1.6.55` (`versionCode 12`, synchronized across `app.json`, `Info.plist`, `Expo.plist`, `build.gradle`, `strings.xml`)
- **Prior Baseline Retained**: Active-only `ComputerDock` lifecycle (`4227d234`) + redesigned adaptive `ComputerSheet` + verbatim MIT `Simpleyyt/ai-manus` Lottie indicator (`speed={2}`).

## Completed Scope (`v1.6.55` — includes all `v1.6.54` and `v1.6.53` backend/web/mobile foundation)

### 0a. `v1.6.55` Live Voice HUMAIN Dialect/Voice/Emotion Controls, UI Cleanup & Railway Readiness
- **Backend (`apps/api`)**:
  - Wired HUMAIN Nebula TTS delivery emotion (`generation_config.emotion`: `neutral`, `happy`, `sad`, `angry`, `fearful`, `surprised`, `whisper`) across `humain-voice-client.ts`, `session-voice-bridge.ts`, `voice-ws.ts` (`ready`, live `config` frame -> `config_updated`, and `pumpTtsQueue`), and `session-voice.ts` (`/voice/config`, `/voice/start`, `/voice/:callId/turn`).
  - Added `voice_id` resolution by UUID or profile label in `voice-ws.ts` `config` frames.
  - Added `RAILWAY_GIT_COMMIT_SHA` fallback for `/v1/health` `commit` and `RELEASE_COMMIT` when `KORTIX_COMMIT` is unset.
  - Configured server-side `HUMAIN_VOICE_API_KEY` on Railway `kortix-api` (`production`) via Railway MCP (zero secrets committed).
- **Mobile (`apps/mobile/components/session/voice/`) & Web Parity (`packages/ui/src/session/voice/`)**:
  - Added HUMAIN Arabic dialect picker (`ars` Saudi, `apc` Levantine, `arz` Egyptian, `ary` Moroccan), speaker voice selector per dialect (`mul_nourah`, `mul_abdullah`, `mul_sara`, `mul_abdulaziz`, `mul_fadi`, `mul_youssef`, `mul_yassin`), and delivery tone (`generation_config.emotion`) picker inside a calm scrollable settings panel (`voice-options.ts`, `useLiveVoiceCall.ts`, `LiveVoiceScreen.tsx`).
  - Removed the duplicate top `Auto` pill and duplicate bottom-left agent settings pill (`mykortix`); bottom controls now use a clean centered 3-button row (`Speaker` · `Mic 64pt` · `End Call X`).
  - Fixed Android `g` descender clipping on `English` (and all `variant="small"` labels in `LiveVoiceScreen.tsx`) by setting `leading-5` per `apps/mobile/AGENTS.md`.

### 0. `v1.6.54` Critical Mobile Coverage & Reliability Fixes (Post-`v1.6.53` Forensic Audit)
- **Root Cause Caught on `ProjectHome` (`FACT`)**:
  - In `v1.6.53`, `onVoiceCall` and `<LiveVoiceScreen>` were only wired inside `SessionPage.tsx` (after manually creating a text thread). On `ProjectHome.tsx` (the app launch / New Session home screen) and `SessionConnecting.tsx` (`WakingDockComposer`), `<Composer>` received no `onVoiceCall`, so `resolveComposerPrimaryAction()` fell back to the old grey disabled `↑` Send arrow instead of the Live Voice Waveform button.
  - Furthermore, `HomeComposer` in `ProjectHome.tsx` discarded `useComposerDraft(...).clearNow` and never cleared `draft`, `pastes`, or Android IME (`inputRef.current?.clear()`) when `onSubmitNewSession` returned `true`.
  - **Fix**:
    - Lifted `<LiveVoiceScreen>` to `ProjectScreen.tsx` (project-level parity with Web's `<VoiceCallCard />` in `ProjectShell`) and added `handleDashboardVoiceCall` in `use-project-home-send.ts` so tapping the primary **Live Voice Waveform button** directly from `ProjectHome` opens the full-screen calm Live Voice screen immediately (`connecting` state + `ParticlesOrb`), creates a real promptless Kortix session bound to the selected agent/model, and starts the live voice call on that session.
    - Wired `onVoiceCall` and `voiceCallActive` across **all three mobile composer surfaces**: `ProjectHome.tsx`, `SessionConnecting.tsx`, and `SessionPage.tsx` (plus `activeProjectSessionId` fallback from `useProjectSessionConnect`).
    - Fixed `HomeComposer` (accepted send clears `draft`, `pastes`, persisted store via `clearNow()`, and native Android IME via `inputRef.current?.clear()`; pre-acceptance failure retains draft) and `WakingDockComposer` (IME flush on queued send).
    - Fixed `ParticlesOrb.tsx` to use unambiguous 6-digit `#rrggbb` + `paint.setAlphaf(alpha)` (immune to `#RRGGBBAA` vs `#AARRGGBB` Skia byte-order differences on Android C++) and luminous Kortix purple/blue/white `THEME` tones matching the `voiceorbs` reference.
    - Refined `LiveVoiceScreen.tsx` bottom control hierarchy to match the calm spacious reference layout (centered 64pt Mic Mute/Interrupt button above the Agent pill · Speaker toggle · End Call X bar) with clear localized Arabic/English error messages (`404`, `503`, `402`, `429`, `MIC_PERMISSION_DENIED`).
    - Replaced raw `Authorization: Bearer` headers in `useLiveVoiceCall.ts` with `@kortix/sdk`'s `authenticatedRequest`, eliminating all `sdk-boundary.test.ts` violations in our files.

### 1. Composer Draft Clearing, Single Primary Action Button (Mobile + Web) & `ComputerSheet` Stability (`ab4f2cf8`)
- **Smoking-Gun Root Cause of Stuck Sent Text (`FACT`)**:
  - `ComputerDockShell` (`apps/mobile/components/session/computer/ComputerDock.tsx`) returned `<View>{children}</View>` when `active === false` vs `<View><View testID="session-computer-tray" />{children}</View>` when `active === true`, changing React child slot 1 between `<View>` and a nested Array.
  - Submitting a message flipped `isBusy` `false -> true` synchronously before `useComposerDraft`'s passive `useEffect` cleared `useComposerDraftStore`. React unmounted and remounted `<SessionChatInput>`, which immediately restored the just-sent message back into the text box.
  - **Fix**: `ComputerDockShell` now keeps an identical two-slot tree (`{active ? <View tray /> : null}` + `{children}`), eliminating remounts. `useComposerDraft` exposes synchronous `clearNow()` and fixes the `pendingRestore` latch bug. `SessionChatInput` clears persisted draft + `textRef` + parent `onTextChange('')` + native `inputRef.current?.clear()` (Android Fabric IME flush) synchronously before `onSend`, keys by `sessionId`, and restores unsent text cleanly on pre-acceptance failure.
- **Single Primary Action Button (Mobile `composer.tsx` + Web `send-stop-control.tsx`)**:
  - One primary circular button in the trailing slot (`resolveComposerPrimaryAction`):
    - Idle + empty → **Start Live Voice Call** (`WaveformIcon`), clearly distinct from the separate **Dictation** mic (`useDictation`).
    - Idle + valid text/attachments/pastes → **Send (`↑`)**.
    - Busy (`isBusy` + `canStop`) → **Stop (`■`)** only (never dual Stop + Send side by side), even if the user starts typing a new draft — Stop cancels the turn and preserves the new draft unsent.
- **`ComputerSheet` Stability (`ComputerSheet.tsx` + `SessionPage.tsx`)**:
  - Added 300 ms trailing busy debounce on mobile (matching web `session-chat.tsx`) plus running-step coherence to stop bottom status flickering between `Finished` and `Live` during terminal tool steps.
  - `BrowserSummaryBody` now expands extracted command/page details by default when a completed browser step has no screenshot (and centers cleanly if no details exist), removing the empty grey void above `Live desktop`.

### 2. Real Server-Backed HUMAIN Voice + Kortix Session Bridge (`de0a5cfa`, `c8104ef5`)
- **Architecture Decision — Option B (HUMAIN Realtime/Fast STT + Real Kortix Session Agent + HUMAIN Nebula TTS)**:
  - `apps/api` bridges HUMAIN Realtime ASR (`audio_stream`, PCM16 LE 16 kHz mono, `codeswitch` byte `2` for Arabic/English code-switching) + HUMAIN Fast HTTP STT (`/v1/transcribe/codeswitch?asr=bayan_cs_ar_en`) + HUMAIN Nebula TTS (`model: "nebula"`, PCM16 LE 24 kHz mono) directly into the user's real Kortix session (`enqueueReleasingHold` + `enqueueContinueSessionCommand` with idempotency key `voice:${callId}:${turnId}` + `openSessionEventStream({ sessionLog: true })`), speaking only assistant `text` blocks (never `reasoning` or raw `tool_call` JSON).
- **Server Endpoints & Guards**:
  - `GET /v1/workspaces/:workspaceId/sessions/:sessionId/voice/config`
  - `POST /v1/workspaces/:workspaceId/sessions/:sessionId/voice/start` (JWT + `PROJECT_SESSION_START` + session visibility + agent authorization + `checkBillingAdmission` `402` + rate limit `429` + 1-call concurrency lock `409` + unconfigured key `503 HUMAIN_VOICE_UNCONFIGURED`, returning single-use opaque WS ticket — zero secrets ever exposed).
  - `POST /v1/workspaces/:workspaceId/sessions/:sessionId/voice/:callId/turn` (self-bounded HTTP fallback, exempted from 25 s deadline middleware).
  - `POST /v1/workspaces/:workspaceId/sessions/:sessionId/voice/:callId/end` (releases upstream sockets and concurrency lock).
  - `WS /v1/voice/ws` (no token in URL; first-frame constant-time single-use ticket auth within 10 s; audited in `inbound-dispatch.ts`).
- **Secrets & DPA Compliance**:
  - `HUMAIN_VOICE_API_KEY` (server-only in `apps/api/src/config.ts`) is NOT committed or bundled anywhere. The API key pasted in chat must be revoked and replaced with a new key configured solely via `dotenvx` / AWS Secrets Manager / Railway server env (`HUMAIN_VOICE_API_KEY`).
  - **DPA notice**: HUMAIN Voice is not currently listed in `packages/shared/src/subprocessors.ts`. Before routing production customer audio to HUMAIN, add HUMAIN to the subprocessor registry and observe the 30-day customer notice period (per `compliance` skill).

### 3. Full-Screen Live Voice UI + MIT `ParticlesOrb` (Web & Mobile) (`866f2654`, updated in `v1.6.54`)
- Faithful MIT-licensed 720-particle 3D Fibonacci sphere (`amunozdev/voiceorbs`, `Copyright (c) 2026 Alexis Munoz`, `PARTICLES_ORB.LICENSE.txt` included in both packages) across all 7 states (`idle`, `connecting` ring scatter, `listening` ripple, `thinking` pulse, `speaking` swirl+flow+jitter, `error` shake, `disabled`), driven by real audio levels (`levelRef`), halting on background/hidden/unmount and honoring reduced motion.

## Push-to-`dev` Impact

- Pushing to `dev` on `MMUU6699/CompanyOS` triggers lightweight `secret-scan.yml` and `secrets-guard.yml`. `mobile-testflight.yml` is gated to `kortix-ai/CompanyOS`; `deploy-dev.yml` is manual dispatch only. Note: the mobile release APK defaults to `https://kortix-api-production-20b48504.up.railway.app/v1`; the backend API must deploy this `dev` revision AND set `HUMAIN_VOICE_API_KEY` server-side for live voice calls to connect end-to-end.

## Verification & Honest Limits

- **Targeted Automated Tests (`v1.6.55`)**:
  - `apps/mobile`: `voice-options.test.ts` (`3/3`), `live-voice-screen.test.tsx` (`2/2`), `orb-math.test.ts` (`4/4`), `project-home-renders.test.tsx` (`13/13`), `icon-imports.test.ts` (`4/4`), `sheet-imports.test.ts` (`4/4`), `set-version.test.ts` (`11/11`) — **all green**; `sdk-boundary.test.ts` confirmed `0` violations in touched files.
  - `packages/ui`: `live-voice-session.test.ts` (`3/3`) — **all green**.
  - `apps/api`: `humain-voice-client.test.ts` (`8/8`), `voice-ws.test.ts` (`1/1`), `session-voice.test.ts` (`4/4`), `unit-workspace-binding-coverage.test.ts` (`85/85`), `unit-audit-boundary-wiring.test.ts` (`5/5`), `request-deadline.test.ts` (`25/25`) — **all green**.
- **Static Checks**:
  - `kortix-api`, `@kortix/ui`, `kortix` `typecheck`: **0 errors**.
  - `kortix-brand/scripts/audit.sh` on all edited mobile & web voice files: **0 violations**.
  - `scripts/check-env-encrypted.sh`: **`8 profile(s) fully encrypted`**.
- **Live Production Verification (`kortix-api-production-20b48504.up.railway.app`)**:
  - Railway deployment `c9ced7f3-10ee-49f8-8acc-aa372effd341` (`SUCCESS`, `2026-12-06T18:54:24Z`), `HUMAIN_VOICE_API_KEY` configured in `production`.
  - `GET /v1/health`: `HTTP 200`, `commit: "7bf86149428367a274341fc04292ed5ce141d351"`, `started_at: "2026-12-06T18:54:23.402Z"`.
  - `GET /v1/openapi.json`: exposes `/v1/workspaces/{workspaceId}/sessions/{sessionId}/voice/{config,start,{callId}/turn,{callId}/end}` (plus `/v1/projects/...` aliases).
  - `POST /v1/workspaces/.../voice/start` (unauthenticated): `HTTP 401` (`Missing Authorization header`).
  - `WSS /v1/voice/ws` handshake probe: opened and closed cleanly with `4001` (`invalid voice ticket`).
- **Live HUMAIN Provider Check**:
  - Verified live `tts_voice_list` (7 Nebula voices across `ars`, `apc`, `arz`, `ary` with 7 emotions) and live Nebula `tts` synthesis with `generation_config.emotion` (`happy`, `whisper`).
- **Android Release Artifact (`v1.6.55`, `versionCode 12`, `arm64-v8a`)**:
  - `kortix-v1.6.55.apk`: `89,842,186` bytes (`85.68 MiB`), SHA-256 `7e1fed7ca8dd7efb9cfce023b1c807a4fb7dcf7ea926c6d7008363ce28acce79`, APK v2 signature verified.
- **Unverified / Blocked Items (Honest Report)**:
  - **Physical Android device microphone/speaker test**: This cloud VM has no `/dev/kvm`, emulator, or attached `adb` device; audio hardware routing requires installing `kortix-v1.6.55.apk` on the Android device.
