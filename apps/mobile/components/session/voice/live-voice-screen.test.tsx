import { afterEach, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { MobileVoiceProfile } from './voice-options';

(globalThis as any).__DEV__ = true;

const HUMAIN_VOICES: MobileVoiceProfile[] = [
  {
    id: '42e38a63-849a-481a-b5bf-3c1b7a985de3',
    label: 'mul_nourah',
    gender: 'female',
    dialect: 'ars',
    languages: ['ar', 'en'],
    emotions: ['neutral', 'happy', 'sad', 'angry', 'fearful', 'surprised', 'whisper'],
  },
  {
    id: '2f66da2d-eb4d-4376-b2fe-5631cebe1db7',
    label: 'mul_fadi',
    gender: 'male',
    dialect: 'apc',
    languages: ['ar', 'en'],
    emotions: ['neutral', 'happy', 'sad', 'angry', 'fearful', 'surprised', 'whisper'],
  },
  {
    id: 'af52a907-1086-46f7-8f5d-72317875d7bd',
    label: 'mul_youssef',
    gender: 'male',
    dialect: 'arz',
    languages: ['ar', 'en'],
    emotions: ['neutral', 'happy', 'sad', 'angry', 'fearful', 'surprised', 'whisper'],
  },
  {
    id: 'd98f38a9-9a67-40fe-8811-29b030cbb762',
    label: 'mul_yassin',
    gender: 'male',
    dialect: 'ary',
    languages: ['ar', 'en'],
    emotions: ['neutral', 'happy', 'sad', 'angry', 'fearful', 'surprised', 'whisper'],
  },
];

let currentLang = 'en';
let voiceState: any;
const setLanguageCalls: string[] = [];
const setVoiceIdCalls: string[] = [];
const setEmotionCalls: string[] = [];

const Host = (tag: string) => tag as any;

mock.module('react-native', () => ({
  Modal: Host('Modal'),
  View: Host('View'),
  Pressable: Host('Pressable'),
  ScrollView: Host('ScrollView'),
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}));
mock.module('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 16, bottom: 16, left: 0, right: 0 }),
}));
mock.module('nativewind', () => ({
  useColorScheme: () => ({ colorScheme: 'dark' }),
}));
mock.module('@/components/ui/button', () => ({ Button: Host('Button') }));
mock.module('@/components/ui/icon', () => ({ Icon: Host('Icon') }));
mock.module('@/components/ui/text', () => ({ Text: Host('Text') }));
mock.module('@/contexts', () => ({ useLanguage: () => ({ currentLanguage: currentLang }) }));
mock.module('@/lib/haptics', () => ({ haptics: { tap() {} } }));
mock.module('@/lib/icons', () => ({
  ArrowClockwiseIcon: () => null,
  MicrophoneIcon: () => null,
  MicrophoneSlashIcon: () => null,
  SlidersHorizontalIcon: () => null,
  SpeakerHighIcon: () => null,
  SpeakerSlashIcon: () => null,
  XIcon: () => null,
}));
mock.module('@/lib/utils/theme', () => ({
  THEME: {
    accent: { red: 'hsl(0 72% 51%)' },
    dark: { destructiveForeground: 'hsl(0 0% 98%)' },
    light: { destructiveForeground: 'hsl(0 0% 98%)' },
  },
}));
mock.module('./ParticlesOrb', () => ({ ParticlesOrb: Host('ParticlesOrb') }));
mock.module('./useLiveVoiceCall', () => ({
  useLiveVoiceCall: () => voiceState,
}));

let LiveVoiceScreen: typeof import('./LiveVoiceScreen').LiveVoiceScreen;
let tree: ReactTestRenderer | undefined;

beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  ({ LiveVoiceScreen } = await import('./LiveVoiceScreen'));
});

beforeEach(() => {
  currentLang = 'en';
  setLanguageCalls.length = 0;
  setVoiceIdCalls.length = 0;
  setEmotionCalls.length = 0;
  voiceState = {
    phase: 'listening',
    orbState: 'listening',
    audioLevelRef: { current: 0 },
    muted: false,
    toggleMute() {},
    speakerOn: true,
    toggleSpeaker() {},
    language: 'codeswitch',
    setLanguage(next: string) {
      setLanguageCalls.push(next);
    },
    voiceId: HUMAIN_VOICES[0]!.id,
    setVoiceId(next: string) {
      setVoiceIdCalls.push(next);
    },
    emotion: 'neutral',
    setEmotion(next: string) {
      setEmotionCalls.push(next);
    },
    voices: HUMAIN_VOICES,
    transcript: [],
    permissionNotice: null,
    error: null,
    connectedAt: Date.now(),
    interrupt() {},
    commitTurn() {},
    openSystemSettings() {},
    retry() {},
    endCall() {},
  };
});

afterEach(async () => {
  if (tree) await act(async () => tree?.unmount());
  tree = undefined;
});

function allTexts(root: ReactTestRenderer['root']): string[] {
  return root.findAllByType('Text' as any).map((n) => {
    const ch = n.props.children;
    return Array.isArray(ch) ? ch.join('') : String(ch ?? '');
  });
}

test('renders agent name once (no duplicate bottom-left mykortix or duplicate Auto pill)', async () => {
  await act(async () => {
    tree = create(
      <LiveVoiceScreen visible projectId="p1" sessionId="s1" agentName="mykortix" onClose={() => {}} />,
    );
  });

  const texts = allTexts(tree!.root);
  expect(texts.filter((t) => t === 'mykortix')).toHaveLength(1);
  expect(texts.filter((t) => t === 'Auto')).toHaveLength(0);

  // Only one settings toggle button exists on the screen
  expect(tree!.root.findAllByProps({ testID: 'live-voice-settings-toggle' })).toHaveLength(1);
  // Bottom controls contain Speaker, Mic, and End Call
  expect(tree!.root.findAllByProps({ testID: 'live-voice-speaker-toggle' })).toHaveLength(1);
  expect(tree!.root.findAllByProps({ testID: 'live-voice-mic-toggle' })).toHaveLength(1);
  expect(tree!.root.findAllByProps({ testID: 'live-voice-end' })).toHaveLength(1);
});

test('opens dismissible overlay settings with non-clipping English text, all 4 Arabic dialects, voices, and emotions', async () => {
  await act(async () => {
    tree = create(
      <LiveVoiceScreen visible projectId="p1" sessionId="s1" agentName="mykortix" onClose={() => {}} />,
    );
  });

  const toggle = tree!.root.findByProps({ testID: 'live-voice-settings-toggle' });
  await act(async () => toggle.props.onPress());

  expect(tree!.root.findAllByProps({ testID: 'live-voice-settings-overlay' })).toHaveLength(1);

  // Verify English chip uses leading-5 so the descender of 'g' is never clipped on Android
  const englishBtn = tree!.root.findByProps({ testID: 'live-voice-lang-en' });
  const englishText = englishBtn.findByType('Text' as any);
  expect(englishText.props.children).toBe('English');
  expect(String(englishText.props.className)).toContain('leading-5');

  // Verify all 4 HUMAIN Arabic dialects appear and tapping Egyptian (`arz`) selects `mul_youssef`
  for (const dialect of ['ars', 'apc', 'arz', 'ary']) {
    expect(tree!.root.findAllByProps({ testID: `live-voice-dialect-${dialect}` })).toHaveLength(1);
  }
  const egyptBtn = tree!.root.findByProps({ testID: 'live-voice-dialect-arz' });
  await act(async () => egyptBtn.props.onPress());
  expect(setVoiceIdCalls).toEqual(['af52a907-1086-46f7-8f5d-72317875d7bd']);

  // Verify delivery emotions appear and tapping `whisper` triggers `setEmotion('whisper')`
  const whisperBtn = tree!.root.findByProps({ testID: 'live-voice-emotion-whisper' });
  await act(async () => whisperBtn.props.onPress());
  expect(setEmotionCalls).toEqual(['whisper']);

  // Tapping outside backdrop dismisses the settings overlay cleanly
  const backdrop = tree!.root.findByProps({ testID: 'live-voice-settings-backdrop' });
  await act(async () => backdrop.props.onPress());
  expect(tree!.root.findAllByProps({ testID: 'live-voice-settings-overlay' })).toHaveLength(0);
});

test('switches voice screen & settings to Arabic/RTL when Arabic speech mode is chosen even on an English app locale', async () => {
  currentLang = 'en';
  voiceState.language = 'ar';
  voiceState.error = { code: 'AGENT_TURN_TIMEOUT', message: 'استغرق المساعد وقتًا طويلًا للرد.', retryable: true };

  await act(async () => {
    tree = create(
      <LiveVoiceScreen visible projectId="p1" sessionId="s1" agentName="mykortix" onClose={() => {}} />,
    );
  });

  const statusText = tree!.root.findByProps({ testID: 'live-voice-status' });
  expect(statusText.props.children).toBe('أستمع إليك');
  expect(tree!.root.findAllByProps({ testID: 'live-voice-banner-slot' })).toHaveLength(1);
  expect(tree!.root.findAllByProps({ testID: 'live-voice-error-banner' })).toHaveLength(1);

  const controls = tree!.root.findByProps({ testID: 'live-voice-controls' });
  expect(String(controls.props.className)).toContain('flex-row-reverse');

  const toggle = tree!.root.findByProps({ testID: 'live-voice-settings-toggle' });
  await act(async () => toggle.props.onPress());
  const texts = allTexts(tree!.root);
  expect(texts).toContain('إعدادات الصوت');
  expect(texts).toContain('لغة التعرّف الصوتي');
  expect(texts).toContain('اللهجة العربية');
  expect(texts).toContain('أسلوب الإلقاء');
  expect(texts).toContain('السعودية');
});

test('keeps ParticlesOrb mounted across web_search tool call and speaking transitions while distinguishing spoken vs queued text', async () => {
  currentLang = 'en';
  voiceState.language = 'ar';
  voiceState.phase = 'thinking';
  voiceState.orbState = 'thinking';
  voiceState.activeTool = { active: true, toolName: 'web_search', status: 'running' };
  voiceState.transcript = [
    { id: 'user:t1', role: 'user', text: 'ما حالة الطقس؟', isFinal: true },
  ];

  await act(async () => {
    tree = create(
      <LiveVoiceScreen visible projectId="p1" sessionId="s1" agentName="mykortix" onClose={() => {}} />,
    );
  });

  const orbBefore = tree!.root.findByType('ParticlesOrb' as any);
  expect(tree!.root.findByProps({ testID: 'live-voice-status' }).props.children).toBe('يبحث على الويب…');
  expect(tree!.root.findAllByProps({ testID: 'live-voice-orb-shell' })).toHaveLength(1);

  // Transition to speaking with spoken segment 0 and queued segment 1 — orb stays mounted!
  voiceState.phase = 'speaking';
  voiceState.orbState = 'speaking';
  voiceState.activeTool = null;
  voiceState.transcript = [
    { id: 'user:t1', role: 'user', text: 'ما حالة الطقس؟', isFinal: true },
    { id: 'assistant:t1', role: 'assistant', text: 'الطقس مشمس، ودرجة الحرارة معتدلة.', isFinal: true },
  ];
  voiceState.spokenProgress = {
    turnId: 't1',
    activeSegmentIndex: 0,
    segments: [
      { index: 0, text: 'الطقس مشمس،' },
      { index: 1, text: 'ودرجة الحرارة معتدلة.' },
    ],
    audioDone: false,
  };

  await act(async () => {
    tree!.update(
      <LiveVoiceScreen visible projectId="p1" sessionId="s1" agentName="mykortix" onClose={() => {}} />,
    );
  });

  const orbAfter = tree!.root.findByType('ParticlesOrb' as any);
  expect(orbAfter).toBe(orbBefore);
  expect(tree!.root.findByProps({ testID: 'live-voice-status' }).props.children).toBe('يتحدث');
  expect(tree!.root.findByProps({ testID: 'live-voice-spoken' }).props.children).toContain('الطقس مشمس،');
  expect(tree!.root.findByProps({ testID: 'live-voice-queued' }).props.children).toContain('ودرجة الحرارة معتدلة.');
});
