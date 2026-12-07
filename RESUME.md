# CompanyOS — Composer Fix, Server-Backed HUMAIN Live Voice & Mobile Resume

## Current State

- **Branch**: `dev` (`MMUU6699/CompanyOS`)
- **Mobile Version**: `1.6.56` (`versionCode 13`, synchronized across `app.json`, `Info.plist`, `Expo.plist`, `build.gradle`, `strings.xml`)
- **Prior Baseline Retained**: Active-only `ComputerDock` lifecycle (`4227d234`) + redesigned adaptive `ComputerSheet` + verbatim MIT `Simpleyyt/ai-manus` Lottie indicator (`speed={2}`).

## Completed Scope (`v1.6.56` — includes all `v1.6.55`, `v1.6.54`, and `v1.6.53` backend/web/mobile foundation)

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

- **Targeted Automated Tests (`v1.6.56`)**:
  - `apps/api`: `humain-voice-client.test.ts`, `voice-ws.test.ts`, `session-voice.test.ts` (**20/20 pass, 124 expects**); `unit-workspace-binding-coverage.test.ts`, `unit-audit-boundary-wiring.test.ts` (**90/90 pass, 168 expects**).
  - `packages/ui`: `live-voice-session.test.ts`, `voice-call-store.test.ts`, `send-stop-control.test.tsx` (**29/29 pass, 70 expects**).
  - `apps/mobile`: `voice-options.test.ts`, `live-voice-screen.test.tsx`, `orb-math.test.ts` (**10/10 pass, 2230 expects**); `set-version.test.ts` (**11/11 pass, 39 expects**); `sheet-imports.test.ts`, `project-home-renders.test.tsx`, `icon-imports.test.ts` (**all pass**).
- **Static Checks & Audits**:
  - `kortix-api`, `@kortix/ui`, `./apps/web` (`Kortix-Computer-Frontend`), and `kortix` (`apps/mobile`) `typecheck`: **0 errors**.
  - `kortix-brand/scripts/audit.sh` on all 14 touched UI files: **`✓ clean` (0 violations)**.
  - `scripts/check-env-encrypted.sh`: **`8 profile(s) fully encrypted`**.
  - GitHub Actions on `f9f052c2`: `secrets-guard` (`47836606440`) and `secret-scan` (`47836606327`) both **success**.
- **Web End-to-End Verification in Real Google Chrome (Playwright)**:
  - Bundled real `LiveVoiceScreen`, `ParticlesOrb`, `CallAudio`, and `useLiveVoiceSession` against real `createHumainRealtimeAsrStream` strict `is_start` validation and audible 24 kHz PCM16 replies.
  - Confirmed zero solid halo disc (`cornerAlpha: 0`, `litPixels: 3621`, `litRatio: 0.0623`), `isStartViolations: 0` across 352 live PCM frames during English→Arabic switch, two full Arabic turns (`أستمع إليك` → `يفكر…` → `يتحدث` with real AudioWorklet playback + `client:playback_done` → `أستمع إليك`), RTL settings drawer + Bidi-correct transcripts, non-overlapping error banner (`20 px` clearance above bottom controls), and `consoleErrors: []`.
- **Live Production Verification (`kortix-api-production-20b48504.up.railway.app`)**:
  - Railway deployment `cde2a6e1-e180-40bb-a8bc-06795f053f85` (`SUCCESS`, `2026-12-07T14:05:12Z`), clean startup logs (`[TUNNEL] Tunnel service started`, zero crashes), `HUMAIN_VOICE_API_KEY` configured server-side in `production`.
  - `GET /v1/health`: `HTTP 200`, `commit: "f9f052c2dda7bb81c501f7ff88d7d66310264fbb"`, `started_at: "2026-12-07T14:05:10.773Z"`.
  - `POST /v1/workspaces/.../voice/start` (unauthenticated): `HTTP/2 401` (`Missing Authorization header`).
  - `WSS /v1/voice/ws` handshake probe: opened and closed cleanly with `4001` (`invalid voice ticket`).
- **Android Release Artifact (`v1.6.56`, `versionCode 13`, `arm64-v8a`)**:
  - `kortix-v1.6.56.apk`: `89,848,722` bytes (`85.69 MiB`), SHA-256 `678b4e61747e26b95990fe6fabfe34fbcda38da643c40734dbddd0332824fd92`, APK Signature Scheme v2 verified (`apksigner verify`), `versionName='1.6.56'`, `versionCode='13'`, `RECORD_AUDIO` present, zero leaked secrets in bundle.
  - Published at `https://raw.githubusercontent.com/MMUU6699/kortix-android-releases/main/kortix-v1.6.56.apk` (`android-v1.6.56`).
- **Unverified / Blocked Items (Honest Report)**:
  - **Physical Android device microphone/speaker test**: This cloud VM has no `/dev/kvm`, Android emulator, or attached `adb` device; live hardware audio routing requires installing `kortix-v1.6.56.apk` on a physical Android device.
  - **Netlify production web deployment (`https://kortix-computer-app.netlify.app`)**: No Netlify plugin or CLI token is connected to this VM and no Netlify GitHub commit status appeared on `f9f052c2`; `apps/web` + `packages/ui` fixes (`35a1c00a`) are pushed to `origin/dev`, typechecked, and verified in local Google Chrome, and require Netlify auto-deploy or manual Netlify deploy from `dev` to go live on `kortix-computer-app.netlify.app`.
  - **Key rotation reminder**: Any `HUMAIN_VOICE_API_KEY` previously pasted in chat must be rotated in the HUMAIN dashboard and updated solely inside Railway `production` variables.

