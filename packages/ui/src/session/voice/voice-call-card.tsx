'use client';

import { useEffect } from 'react';
import { isDesktop } from '../../internal/lib/desktop-detect';
import { LiveVoiceScreen } from './live-voice-screen';
import { useVoiceCallStore } from './voice-call-store';

/**
 * Full-screen calm Live Voice surface mounted in the project shell.
 * When a user taps the Live Voice button in an empty composer, this renders
 * `LiveVoiceScreen` with the MIT `ParticlesOrb`, real mic/TTS audio, and
 * full connection to the user's Kortix session via `/v1/voice/ws`.
 */
export function VoiceCallCard() {
  const call = useVoiceCallStore((s) => s.call);
  // Mounted, this host can run a call: the call controls show (`useVoiceCallsEnabled`).
  useEffect(() => useVoiceCallStore.getState().mountCard(), []);
  if (!call || isDesktop()) return null;
  return (
    <LiveVoiceScreen
      key={call.sessionId}
      projectId={call.projectId}
      sessionId={call.sessionId}
      agent={call.agent}
      onClose={() => useVoiceCallStore.getState().end(call.sessionId)}
    />
  );
}
