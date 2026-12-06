# CompanyOS — Composer Fix, Server-Backed HUMAIN Live Voice & Mobile Resume

## Current State

- **Branch**: `dev` (`MMUU6699/CompanyOS`)
- **Mobile Version**: `1.6.53` (`versionCode 10`, synchronized across `app.json`, `Info.plist`, `Expo.plist`, `build.gradle`, `strings.xml`)
- **Prior Baseline Retained**: Active-only `ComputerDock` lifecycle (`4227d234`) + redesigned adaptive `ComputerSheet` + verbatim MIT `Simpleyyt/ai-manus` Lottie indicator (`speed={2}`).

## Completed Scope (`v1.6.53`)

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
  - HUMAIN Hosted Voice Agent (`POST /agent/sessions`) executes HUMAIN's own hosted LLM configured only with a static prompt and browser client tools — it does not run Kortix's sandbox harness, workspace history, tools, MCP connectors, or IAM approvals.
  - Instead, `apps/api` bridges HUMAIN Realtime ASR (`audio_stream`, PCM16 LE 16 kHz mono, `codeswitch` byte `2` for Arabic/English code-switching) + HUMAIN Fast HTTP STT (`/v1/transcribe/codeswitch?asr=bayan_cs_ar_en`) + HUMAIN Nebula TTS (`model: "nebula"`, PCM16 LE 24 kHz mono) directly into the user's real Kortix session (`enqueueReleasingHold` + `enqueueContinueSessionCommand` with idempotency key `voice:${callId}:${turnId}` + `openSessionEventStream({ sessionLog: true })`), speaking only assistant `text` blocks (never `reasoning` or raw `tool_call` JSON).
- **Server Endpoints & Guards**:
  - `GET /v1/workspaces/:workspaceId/sessions/:sessionId/voice/config`
  - `POST /v1/workspaces/:workspaceId/sessions/:sessionId/voice/start` (JWT + `PROJECT_SESSION_START` + session visibility + agent authorization + `checkBillingAdmission` `402` + rate limit `429` + 1-call concurrency lock `409` + unconfigured key `503 HUMAIN_VOICE_UNCONFIGURED`, returning single-use opaque WS ticket — zero secrets ever exposed).
  - `POST /v1/workspaces/:workspaceId/sessions/:sessionId/voice/:callId/turn` (self-bounded HTTP fallback, exempted from 25 s deadline middleware).
  - `POST /v1/workspaces/:workspaceId/sessions/:sessionId/voice/:callId/end` (releases upstream sockets and concurrency lock).
  - `WS /v1/voice/ws` (no token in URL; first-frame constant-time single-use ticket auth within 10 s; audited in `inbound-dispatch.ts`).
- **Secrets & DPA Compliance**:
  - `HUMAIN_VOICE_API_KEY` (server-only in `apps/api/src/config.ts`) is NOT committed or bundled anywhere. The API key pasted in chat must be revoked and replaced with a new key configured solely via `dotenvx` / AWS Secrets Manager (`HUMAIN_VOICE_API_KEY`).
  - **DPA notice**: HUMAIN Voice is not currently listed in `packages/shared/src/subprocessors.ts`. Before routing production customer audio to HUMAIN, add HUMAIN to the subprocessor registry and observe the 30-day customer notice period (per `compliance` skill).

### 3. Full-Screen Live Voice UI + MIT `ParticlesOrb` (Web & Mobile) (`866f2654`)
- Faithful MIT-licensed 720-particle 3D Fibonacci sphere (`amunozdev/voiceorbs`, `Copyright (c) 2026 Alexis Munoz`, `PARTICLES_ORB.LICENSE.txt` included in both packages) across all 7 states (`idle`, `connecting` ring scatter, `listening` ripple, `thinking` pulse, `speaking` swirl+flow+jitter, `error` shake, `disabled`), driven by real audio levels (`levelRef`), halting on background/hidden/unmount and honoring reduced motion.
- **Web (`packages/ui/src/session/voice/`)**: Canvas 2D `ParticlesOrb`, `CallAudio` with `micLevel()` + `voiceLevel()` + `setSpeakerMuted()`, `useLiveVoiceSession`, and calm full-screen `LiveVoiceScreen` wired into `VoiceCallCard`.
- **Mobile (`apps/mobile/components/session/voice/`)**: Native `@shopify/react-native-skia` single-batch `Picture` `ParticlesOrb`, `expo-audio` `useAudioStream` (16 kHz PCM16 capture + resampler) & `createAudioPlayer` (24 kHz WAV playback + RMS envelope), real Android/iOS speaker/earpiece routing (`MODIFY_AUDIO_SETTINGS` enabled in `app.json` and `AndroidManifest.xml`), mic permission gate before recording, AppState background pause, RTL Arabic & English support, and immediate cleanup on close.

## Push-to-`dev` Impact

- Pushing to `dev` on `MMUU6699/CompanyOS` triggers lightweight `secret-scan.yml` and `secrets-guard.yml`. `mobile-testflight.yml` is gated to `kortix-ai/CompanyOS`; `deploy-dev.yml` is manual dispatch only.

## Verification & Honest Limits

- **Targeted Automated Tests**:
  - `apps/api`: `humain-voice-client.test.ts` (`8/8` incl. real local Socket.IO v4 binary WS server), `session-voice.test.ts` (`4/4`), `unit-workspace-binding-coverage.test.ts` (`85/85`), `unit-audit-boundary-wiring.test.ts` (`5/5`), `request-deadline.test.ts` (`25/25`) — **all green**.
  - `packages/ui`: `send-stop-control.test.tsx` (`23/23`), `live-voice-session.test.ts` (`3/3`), `voice-call-store.test.ts` (`2/2`) — **all green**.
  - `apps/mobile`: `composer-control-row.test.tsx` (`5/5`), `computer-dock-remount.test.tsx` (`2/2`), `session-chat-input-renders.test.tsx` (`10/10`), `orb-math.test.ts` (`4/4`), `computer-steps.test.ts` (`7/7`), `icon-imports.test.ts` (`4/4`), `sheet-imports.test.ts` (`4/4`), `set-version.test.ts` (`11/11`) — **all green**.
- **Static Checks**:
  - `kortix-api`, `@kortix/ui`, `apps/web`, `apps/mobile` (`kortix`) `typecheck`: **0 errors**.
  - `kortix-brand/scripts/audit.sh`: **`✓ clean`**.
  - `scripts/check-env-encrypted.sh`: **`8 profile(s) fully encrypted`**, diff secret scan clean.
- **Release APK (`v1.6.53`, `versionCode 10`, `arm64-v8a`)**:
  - Size: `89,823,286` bytes (`85.66 MiB`), `APK Signature Scheme v2: true`, `RECORD_AUDIO` + `MODIFY_AUDIO_SETTINGS` verified, `0` secret leaks in Hermes bundle.
  - SHA-256: `7cc672b366520cf94453a76b4eac8f4453e18f88d10b550cef60a5660256ea22`
  - Public Direct Download: `https://raw.githubusercontent.com/MMUU6699/kortix-android-releases/main/kortix-v1.6.53.apk`
- **Unverified / Blocked Items (Honest Report)**:
  - **Live end-to-end HUMAIN Voice call**: Not executed against live `api.voice.humain.com` because no uncompromised `HUMAIN_VOICE_API_KEY` is configured on the server yet (the key pasted in chat was deliberately never used or stored). Wire protocol was verified against a real local Bun Socket.IO v4 WebSocket mock server.
  - **Physical Android device microphone/speaker test**: This cloud VM has no `/dev/kvm`, emulator, or attached `adb` device; live mic/earpiece/speaker testing on a physical Android phone requires installing `kortix-v1.6.53.apk` after setting the fresh `HUMAIN_VOICE_API_KEY` on the API server.
