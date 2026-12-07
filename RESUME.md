# CompanyOS — Composer Fix, Server-Backed HUMAIN Live Voice & Mobile Resume

## Current State

- **Branch**: `dev` (`MMUU6699/CompanyOS`)
- **Mobile Version**: `1.6.57` (`versionCode 14`, synchronized across `app.json`, `Info.plist`, `Expo.plist`, `build.gradle`, `strings.xml`)
- **Prior Baseline Retained**: End-to-end HUMAIN Live Voice (`v1.6.56`) + active-only `ComputerDock` lifecycle (`4227d234`) + redesigned adaptive `ComputerSheet` + verbatim MIT `Simpleyyt/ai-manus` Lottie indicator (`speed={2}`).

## Completed Scope (`v1.6.57` — includes all `v1.6.56`..`v1.6.53` foundation)

### 0c. `v1.6.57` App Deployment HTTPS/Non-Git Fixes, Live Voice Latency Reduction & Persistent `ParticlesOrb` During Tools (`4f505237`, `0860d4f7`, `2576d78f`)
- **1. App Deployment TLS, Non-Git Persistence & Static Auto-Listing (`4f505237`)**:
  - **Root causes**: On single-host shared PaaS (`*.up.railway.app`), `appPublicUrl()` emitted wildcard subdomains (`https://<routeKey>.apps.up.railway.app`) whose TLS certificate only covers `*.up.railway.app` (`ERR_CERT_COMMON_NAME_INVALID`). Deployed static sites without `display.listed` defaulted to hidden Background Apps ("no page to show"). Toggling `Show on Apps page` failed (`502/503`) because `commitAppFields()` unconditionally required a Git connection to commit `kortix.yaml`.
  - **Fix**: Added single-host shared PaaS path routing (`https://<api-host>/apps/<routeKey>/`) across `hostnames.ts`, `access.ts`, `public-proxy-{edge,headers,access,handler,status}.ts`, `ws-proxy.ts`, `static-site.ts` (`<base href="/apps/<routeKey>/">` rewriting), and `kortix-app-url.ts`, with per-App scoped cookies (`kortix_app_access_<routeKey>`, `Path=/apps/<routeKey>; HttpOnly; Secure; SameSite=None; Partitioned`). Updated `app-manifest.ts` and `routes.ts` to persist App settings durably in Postgres when no Git connection exists while keeping `kortix.yaml` commit sync intact for Git-connected workspaces. Updated `isAppListed()` (`packages/shared/src/app-config.ts`) and `deployment-worker.ts` so deployed static sites with `index.html` appear on the Apps page unless explicitly `display.listed: false`. Clarified non-Git guidance in `git-view-helpers.ts` / `git-view.tsx`.
- **2. Live Voice Audio Latency Behind Text (`0860d4f7`, `2576d78f`)**:
  - **Root causes**: `session-voice-bridge.ts` buffered whole sentences (`>= 24 chars` until terminal punctuation) before enqueueing the first TTS segment (`~1,053 ms` wait on medium Arabic replies); `voice-ws.ts` sent `state: 'speaking'` before the first PCM byte arrived (creating `~1.88 s` of silent false `Speaking`); Android `useLiveVoiceCall.ts` waited for complete `audio_sentence_end` before writing WAV files and starting playback (`~2.93 s` audio behind text).
  - **Fix**: Added aggressive early first-chunk flush (`FIRST_CHUNK_MIN_WORDS = 3`, `FIRST_CHUNK_MIN_CHARS = 10` on clause/word boundaries) + `audio_segment_start` frames (`session-voice-bridge.ts`, `voice-ws.ts`); moved `state: 'speaking'` emission strictly to first audible PCM byte; replaced Android sentence-buffered playback with progressive double-buffered WAV clips (4 ms linear fade-in/out + generation-guarded barge-in cancellation) in `useLiveVoiceCall.ts`; added sample-accurate segment markers in `call-audio.ts` + `use-live-voice-session.ts`; highlighted spoken vs queued text (`live-voice-spoken` / `live-voice-queued`) without delaying text rendering.
  - **Measured BEFORE vs AFTER (`scratch/bench-voice-latency.ts`)**: Arabic medium: `firstChunkChars` `136 → 18`, `firstDeltaToTtsEnqueueMs` `1,053 ms → 1 ms`, `firstAudioByteBehindTextMs` `1,313 ms → 261 ms`, Mobile playback behind text `2,929 ms → 509 ms` (-82.6%), false `Speaking` silence `1,876 ms → 0 ms`. English conversational: Mobile playback `2,530 ms → 399 ms` (-84.2%), false `Speaking` silence `1,657 ms → 0 ms`.
- **3. `ParticlesOrb` Disappearing During Web Search & Web Tools (`0860d4f7`, `2576d78f`)**:
  - **Root causes**: Tool calls (`web_search`, `web_fetch`, etc.) had no explicit live voice tool lifecycle event, and state/layout updates could tear down or leave `ParticlesOrb` stuck in `Thinking` on tool error or `permission_required`.
  - **Fix**: Added `tool_state` and `permission_required` voice bridge/WS events (`session-voice-bridge.ts`, `voice-ws.ts`), kept the Skia `<Canvas>` (`apps/mobile/components/session/voice/ParticlesOrb.tsx`) and Web `<canvas>` (`packages/ui/src/session/voice/particles-orb.tsx`) inside a permanent non-unmounting shell (`live-voice-orb-shell`) with localized tool status labels (`يبحث على الويب…`, `يتصفح الويب…`), truthful `Speaking` sync, and clean recovery from tool errors and permission prompts.

### 0b. `v1.6.56` End-to-End Live Voice Repair (API + Web + Android) (`7f79c28c`, `35a1c00a`, `f9f052c2`)
- **Backend Root Causes Fixed (`7f79c28c`)**:
  - **HUMAIN Realtime ASR `missing is_start flag` (`humain-voice-client.ts`)**: `setLanguage()` previously mutated the `language` byte on an active UUID without closing it (`is_final=1`) or rotating the UUID, and failed UUIDs were not retired. Fixed with strict per-UUID lifecycle (`activeLanguage` vs `targetLanguage`, `closingStreamIds`, `retiredStreamIds`, `resetStream()`): language switching closes the old UUID with `is_final=1` + old language byte and rotates to a fresh UUID whose first packet always sets `is_start=1`; failed UUIDs are permanently retired.
  - **Stuck `Thinking...` with no audio (`session-voice-bridge.ts`, `voice-ws.ts`)**: `openSessionEventStream` wraps SSE frames inside `{ channel, type, seq, epoch, payload }`, and v2 `SessionLogMessage` uses `message_id`, `status: 'complete'`, and ISO 8601 `created_at`. `session-voice-bridge.ts` previously read top-level fields and checked `id` / `status === 'completed'` / numeric `created_at`, dropping 100% of live assistant turns even while the Kortix agent completed and journaled the Arabic reply in ~3.9 s. Added `unwrapSessionStreamEnvelope`, v2 `SessionLogMessage` parsing, `kortix.hello` (`head_seq` replay filter), multi-step `finish: 'tool_calls'` continuation, Postgres `kortix.session_log_messages` journal fallback (`preTurnMaxSeq`), explicit 45 s `VoiceTurnError('AGENT_TURN_TIMEOUT', 504)` & `EMPTY_AGENT_REPLY`, per-sentence `audio_sentence_end`, terminal `audio_end` after `ttsPromise` drain, `TTS_EMPTY_AUDIO` guard, and `playback_done` sync.
  - **Kortix Assistant Identity & Permissions (`session-voice.ts`)**: Preserved the full Kortix IAM/billing chain and bound `authorizedAgent.agentName` in `POST .../voice/start`.
- **Web Live Voice & ParticlesOrb (`35a1c00a`)**:
  - Wired Web Live Voice entry consistently across `SpaceComposer` (`/workspaces/[id]/chat`), `ThreadBootRows`, `ProjectHome`, `ComposerChatInput`, and `composer-call.ts` while preserving `SendStopControl` single-button invariants.
  - Upgraded `packages/ui/src/session/voice/particles-orb.tsx` to upstream `amunozdev/voiceorbs` 6-tone × 10-alpha luminous particles with `'lighter'` blend on dark and **zero** flat/radial background disc.
  - Added `Spk` AudioWorklet `'playing'` / `'drained'` sync in `call-audio.ts`, mic gating during `thinking`, 15 s connect + 55 s thinking watchdogs, `offline` listener, compact dismissible settings overlay (backdrop / `X` / `Escape`), automatic Arabic/RTL switching (`uiAr = docIsAr || voice.language === 'ar'`), Bidi-safe `<bdi>` transcript rows, and non-overlapping banner slot above footer controls.
- **Android Live Voice & ParticlesOrb (`f9f052c2`)**:
  - Added Android echo gating in `useLiveVoiceCall.ts` (suppresses mic PCM forwarding during `thinking` / `speaking` + 350 ms cooldown), FIFO sentence WAV playback queue (`audio_sentence_end` + `audio_end`) with duration & error watchdogs, and 15 s connect + 55 s thinking watchdogs.
  - Upgraded `apps/mobile/components/session/voice/ParticlesOrb.tsx` & `orb-math.ts` to 60 pre-allocated Skia paints (`6 tones × 10 alpha`, `BlendMode.Plus`) and removed the flat `paints.halo` background disc.
  - Rebuilt `LiveVoiceScreen.tsx` with a compact dismissible overlay drawer (tap backdrop or `X`), automatic Arabic/RTL switching, FSI/PDI Bidi-safe transcripts, responsive `orbSize`, and a dedicated `live-voice-banner-slot` above bottom controls.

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

- **Targeted Automated Tests (`v1.6.57`)**:
  - `apps/api`: Apps suite (`hostnames.test.ts`, `app-manifest.test.ts`, `app-manifest-commits.test.ts`, `public-proxy.test.ts`, `static-site.test.ts`) **81/81 pass (377 expects)**; Voice suite (`humain-voice-client.test.ts`, `voice-ws.test.ts`) **18/18 pass (113 expects)**.
  - `packages/ui`: Apps & Git (`app-shared.test.ts`, `git-view.test.ts`) **36/36 pass (119 expects)**; Voice (`live-voice-session.test.ts`) **6/6 pass (32 expects)**.
  - `apps/mobile`: Voice & versioning (`orb-math.test.ts`, `live-voice-screen.test.tsx`, `voice-options.test.ts`, `set-version.test.ts`) **24/24 pass (2,293 expects)**; `sheet-imports.test.ts`, `icon-imports.test.ts` **8/8 pass (13 expects)**.
- **Static Checks & Audits**:
  - `@kortix/shared`, `kortix-api`, `@kortix/ui`, `./apps/web`, and `kortix` (`apps/mobile`) `typecheck`: **0 errors**.
  - `kortix-brand/scripts/audit.sh` on `apps/mobile/components/session/voice` and `packages/ui/src/session/voice`: **`✓ clean` (0 violations)**.
  - `scripts/check-env-encrypted.sh`: **`8 profile(s) fully encrypted`**.
  - GitHub Actions on `2576d78f`: `secrets-guard` (`47895404166`) and `secret-scan` (`47895404574`) both **success**.
- **Web End-to-End Verification in Real Google Chrome (Playwright, 6 Scenarios)**:
  - Bundled real `LiveVoiceScreen`, `ParticlesOrb`, `CallAudio`, and `useLiveVoiceSession` against real `createHumainRealtimeAsrStream`.
  - Passed all 6 scenarios (`audioFramesReceived: 383`, `isStartViolations: 0`, `playbackDoneCount: 5`, `interruptsReceived: 1`, `consoleErrors: []`): Arabic short reply (stays `يفكر…` until first PCM byte, zero false `Speaking`), Arabic long multi-segment reply (`live-voice-spoken` vs `live-voice-queued` split), English reply, multi-step `web_search` (`يبحث على الويب…`) + `web_fetch` (`يتصفح الويب…`) with `ParticlesOrb` canvas identity unchanged (`sameNode: true`, `removals: 0`, `cornerAlpha: 0`, `litPixels >= 3353` throughout), mid-speech barge-in (`barge_in`), and `permission_required` + `TTS_EMPTY_AUDIO` recovery (`overlapsControls: false`).
- **Live Production Verification (`kortix-api-production-20b48504.up.railway.app`, Strict TLS, zero `-k`)**:
  - Railway deployment `01685394-f424-4009-b65e-c167960a43e9` (`SUCCESS`), clean startup logs, `GET /v1/health`: `HTTP 200`, `commit: "2576d78f0cf6dfb230ad0bb26a039cd243f21b9a"`, `started_at: "2026-12-07T18:56:18.254Z"`.
  - **Apps E2E on live deployed static App (non-Git workspace)**: `GET /v1/workspaces/<id>/apps` returns `https://kortix-api-production-20b48504.up.railway.app/apps/<routeKey>/`, `hosting_type: "static"`, `isAppListed: true`; anonymous `GET /apps/<routeKey>/` returns `401`; `POST .../access-session` (`200`) → `GET /apps/<routeKey>/?__kortix_access=...` returns `303` + `Set-Cookie: kortix_app_access_<routeKey>=...; Path=/apps/<routeKey>; HttpOnly; Secure; SameSite=None; Partitioned` → `GET /apps/<routeKey>/` returns `200 text/html` (`1,552` bytes, includes `<base href="/apps/<routeKey>/">`) → reload with cookie only returns `200 text/html` (`1,552` bytes); `PATCH /v1/workspaces/<id>/apps/<id>` (`display: { listed: true/false }`) returns `200` and persists across reload with zero Git credentials error.
  - **Voice endpoints**: `POST /v1/workspaces/.../voice/start` (unauthenticated) returns `HTTP/2 401`; `WSS /v1/voice/ws` handshake closes cleanly with `4001 invalid voice ticket`.
- **Android Release Artifact (`v1.6.57`, `versionCode 14`, `arm64-v8a`)**:
  - `kortix-v1.6.57.apk`: `89,856,062` bytes (`85.69 MiB`), SHA-256 `dd045b5bd8df6ca3383f16ec81d1cbe5b680b7699c4508a02f5f95619ca8131b`, APK Signature Scheme v2 verified (`apksigner verify`), `versionName='1.6.57'`, `versionCode='14'`, `RECORD_AUDIO` present, zero leaked secrets in bundle.
  - Published at `https://raw.githubusercontent.com/MMUU6699/kortix-android-releases/main/kortix-v1.6.57.apk` (`android-v1.6.57`).
- **Unverified / Blocked Items (Honest Report)**:
  - **Physical Android device microphone/speaker test**: This cloud VM has no `/dev/kvm`, Android emulator, or attached `adb` device; live hardware Skia frame pacing and acoustic playback require installing `kortix-v1.6.57.apk` on a physical Android device.
  - **Netlify production web deployment (`https://kortix-computer-app.netlify.app`)**: No Netlify plugin or CLI token is connected to this VM; `apps/web` + `packages/ui` fixes (`4f505237`, `0860d4f7`) are pushed to `origin/dev`, typechecked, and verified in local Google Chrome, and require Netlify auto-deploy or manual Netlify deploy from `dev` to go live on `kortix-computer-app.netlify.app`.
  - **Key rotation reminder**: Any `HUMAIN_VOICE_API_KEY` previously pasted in chat must remain rotated solely inside Railway `production` variables.

