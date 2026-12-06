import { describe, expect, test } from 'bun:test';
import {
  MOBILE_ARABIC_DIALECTS,
  MOBILE_VOICE_EMOTIONS,
  filterVoicesByDialect,
  formatVoiceDisplayName,
  formatVoiceGender,
  getAvailableDialects,
  getDialectLabel,
  getEmotionLabel,
  getEmotionsForVoice,
  normalizeMobileVoiceEmotion,
  pickVoiceForDialect,
  resolveActiveDialect,
  type MobileVoiceProfile,
} from './voice-options';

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
    id: 'cabd361b-cb91-4eb6-8d35-c8660bf82e7a',
    label: 'mul_abdullah',
    gender: 'male',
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
    id: 'd98f38a9-9a67-40fe-8811-29b030cbb762',
    label: 'mul_yassin',
    gender: 'male',
    dialect: 'ary',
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
];

describe('Mobile HUMAIN voice, Arabic dialect, and delivery emotion helpers', () => {
  test('orders available HUMAIN Arabic dialects canonically: ars -> apc -> arz -> ary', () => {
    expect(getAvailableDialects(HUMAIN_VOICES)).toEqual([...MOBILE_ARABIC_DIALECTS]);
    expect(getDialectLabel('ars', true)).toBe('السعودية');
    expect(getDialectLabel('apc', true)).toBe('الشامية');
    expect(getDialectLabel('arz', true)).toBe('المصرية');
    expect(getDialectLabel('ary', true)).toBe('المغربية');
    expect(getDialectLabel('ars', false)).toBe('Saudi');
    expect(getDialectLabel('apc', false)).toBe('Levantine');
    expect(getDialectLabel('arz', false)).toBe('Egyptian');
    expect(getDialectLabel('ary', false)).toBe('Moroccan');
  });

  test('filters voices by dialect and picks a matching voice when switching dialects', () => {
    expect(filterVoicesByDialect(HUMAIN_VOICES, 'ars').map((v) => v.label)).toEqual([
      'mul_nourah',
      'mul_abdullah',
    ]);
    expect(pickVoiceForDialect(HUMAIN_VOICES, 'arz', HUMAIN_VOICES[0]!.id)?.label).toBe('mul_youssef');
    expect(pickVoiceForDialect(HUMAIN_VOICES, 'apc', HUMAIN_VOICES[0]!.id)?.label).toBe('mul_fadi');
    expect(pickVoiceForDialect(HUMAIN_VOICES, 'ary', HUMAIN_VOICES[0]!.id)?.label).toBe('mul_yassin');
    // Keeps current voice when already inside the target dialect
    expect(pickVoiceForDialect(HUMAIN_VOICES, 'ars', HUMAIN_VOICES[1]!.id)?.label).toBe('mul_abdullah');
    expect(resolveActiveDialect(HUMAIN_VOICES, HUMAIN_VOICES[4]!.id, 'ars')).toBe('arz');
  });

  test('formats HUMAIN speaker names, genders, and all 7 Nebula emotions in Arabic and English', () => {
    expect(formatVoiceDisplayName({ label: 'mul_nourah' }, true)).toBe('نورة');
    expect(formatVoiceDisplayName({ label: 'mul_nourah' }, false)).toBe('Nourah');
    expect(formatVoiceDisplayName({ label: 'mul_youssef' }, true)).toBe('يوسف');
    expect(formatVoiceDisplayName({ label: 'mul_new_speaker' }, false)).toBe('New speaker');
    expect(formatVoiceGender('female', true)).toBe('أنثى');
    expect(formatVoiceGender('male', false)).toBe('Male');

    expect(getEmotionsForVoice(HUMAIN_VOICES[0])).toEqual([...MOBILE_VOICE_EMOTIONS]);
    expect(getEmotionLabel('neutral', true)).toBe('طبيعي');
    expect(getEmotionLabel('whisper', true)).toBe('هامس');
    expect(getEmotionLabel('happy', false)).toBe('Happy');
    expect(normalizeMobileVoiceEmotion('WHISPER')).toBe('whisper');
    expect(normalizeMobileVoiceEmotion('unknown')).toBeUndefined();
  });
});
