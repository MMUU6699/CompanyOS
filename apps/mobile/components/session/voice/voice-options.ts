/**
 * Pure HUMAIN Voice profile, Arabic dialect (`ars`, `apc`, `arz`, `ary`), and
 * Nebula delivery emotion (`generation_config.emotion`) helpers for Mobile Live Voice.
 */

export const MOBILE_ARABIC_DIALECTS = ['ars', 'apc', 'arz', 'ary'] as const;
export type MobileArabicDialect = (typeof MOBILE_ARABIC_DIALECTS)[number];

export const MOBILE_VOICE_EMOTIONS = [
  'neutral',
  'happy',
  'sad',
  'angry',
  'fearful',
  'surprised',
  'whisper',
] as const;
export type MobileVoiceEmotion = (typeof MOBILE_VOICE_EMOTIONS)[number];

export interface MobileVoiceProfile {
  id: string;
  label: string;
  gender?: string;
  dialect?: string;
  languages: string[];
  emotions?: string[];
  styles?: string[];
}

const DIALECT_LABELS: Record<MobileArabicDialect, { ar: string; en: string }> = {
  ars: { ar: 'السعودية', en: 'Saudi' },
  apc: { ar: 'الشامية', en: 'Levantine' },
  arz: { ar: 'المصرية', en: 'Egyptian' },
  ary: { ar: 'المغربية', en: 'Moroccan' },
};

const EMOTION_LABELS: Record<MobileVoiceEmotion, { ar: string; en: string }> = {
  neutral: { ar: 'طبيعي', en: 'Neutral' },
  happy: { ar: 'سعيد', en: 'Happy' },
  sad: { ar: 'حزين', en: 'Sad' },
  angry: { ar: 'غاضب', en: 'Angry' },
  fearful: { ar: 'خائف', en: 'Fearful' },
  surprised: { ar: 'متفاجئ', en: 'Surprised' },
  whisper: { ar: 'هامس', en: 'Whisper' },
};

const VOICE_NAMES: Record<string, { ar: string; en: string }> = {
  mul_nourah: { ar: 'نورة', en: 'Nourah' },
  mul_abdullah: { ar: 'عبدالله', en: 'Abdullah' },
  mul_sara: { ar: 'سارة', en: 'Sara' },
  mul_abdulaziz: { ar: 'عبدالعزيز', en: 'Abdulaziz' },
  mul_fadi: { ar: 'فادي', en: 'Fadi' },
  mul_yassin: { ar: 'ياسين', en: 'Yassin' },
  mul_youssef: { ar: 'يوسف', en: 'Youssef' },
};

export function normalizeMobileVoiceEmotion(raw: unknown): MobileVoiceEmotion | undefined {
  if (typeof raw !== 'string') return undefined;
  const candidate = raw.trim().toLowerCase();
  if ((MOBILE_VOICE_EMOTIONS as readonly string[]).includes(candidate)) {
    return candidate as MobileVoiceEmotion;
  }
  return undefined;
}

export function getDialectLabel(dialect: string, isAr: boolean): string {
  const key = dialect.trim().toLowerCase() as MobileArabicDialect;
  const entry = DIALECT_LABELS[key];
  if (entry) return isAr ? entry.ar : entry.en;
  return dialect.toUpperCase();
}

export function getEmotionLabel(emotion: string, isAr: boolean): string {
  const key = emotion.trim().toLowerCase() as MobileVoiceEmotion;
  const entry = EMOTION_LABELS[key];
  if (entry) return isAr ? entry.ar : entry.en;
  return emotion;
}

export function formatVoiceDisplayName(voice: Pick<MobileVoiceProfile, 'label'>, isAr: boolean): string {
  const slug = voice.label.trim().toLowerCase();
  const known = VOICE_NAMES[slug];
  if (known) return isAr ? known.ar : known.en;
  const stripped = voice.label.trim().replace(/^mul_/i, '').replace(/[_-]+/g, ' ');
  if (!stripped) return voice.label;
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

export function formatVoiceGender(gender: string | undefined, isAr: boolean): string | null {
  const g = gender?.trim().toLowerCase();
  if (g === 'female') return isAr ? 'أنثى' : 'Female';
  if (g === 'male') return isAr ? 'ذكر' : 'Male';
  return null;
}

/**
 * Returns dialects available in `voices`, preserving HUMAIN's canonical Arabic
 * dialect order (`ars` Saudi -> `apc` Levantine -> `arz` Egyptian -> `ary` Moroccan)
 * followed by any additional provider dialects.
 */
export function getAvailableDialects(voices: readonly MobileVoiceProfile[]): string[] {
  const present = new Set<string>();
  for (const voice of voices) {
    const d = voice.dialect?.trim().toLowerCase();
    if (d) present.add(d);
  }
  const ordered: string[] = [];
  for (const d of MOBILE_ARABIC_DIALECTS) {
    if (present.has(d)) {
      ordered.push(d);
      present.delete(d);
    }
  }
  for (const extra of present) ordered.push(extra);
  return ordered;
}

export function filterVoicesByDialect(
  voices: readonly MobileVoiceProfile[],
  dialect: string | null,
): MobileVoiceProfile[] {
  if (!dialect) return [...voices];
  const target = dialect.trim().toLowerCase();
  const matching = voices.filter((v) => v.dialect?.trim().toLowerCase() === target);
  return matching.length > 0 ? matching : [...voices];
}

export function resolveActiveDialect(
  voices: readonly MobileVoiceProfile[],
  activeVoiceId: string | null,
  preferredDialect: string | null,
): string | null {
  const available = getAvailableDialects(voices);
  if (available.length === 0) return null;
  if (activeVoiceId) {
    const current = voices.find((v) => v.id === activeVoiceId);
    const d = current?.dialect?.trim().toLowerCase();
    if (d && available.includes(d)) return d;
  }
  if (preferredDialect) {
    const p = preferredDialect.trim().toLowerCase();
    if (available.includes(p)) return p;
  }
  return available[0] ?? null;
}

export function pickVoiceForDialect(
  voices: readonly MobileVoiceProfile[],
  dialect: string,
  currentVoiceId: string | null,
): MobileVoiceProfile | null {
  const target = dialect.trim().toLowerCase();
  const inDialect = voices.filter((v) => v.dialect?.trim().toLowerCase() === target);
  if (inDialect.length === 0) return null;
  if (currentVoiceId) {
    const keep = inDialect.find((v) => v.id === currentVoiceId);
    if (keep) return keep;
  }
  return inDialect.find((v) => v.label.toLowerCase() === 'mul_nourah') ?? inDialect[0] ?? null;
}

export function getEmotionsForVoice(voice: MobileVoiceProfile | null | undefined): MobileVoiceEmotion[] {
  if (voice?.emotions && voice.emotions.length > 0) {
    const out: MobileVoiceEmotion[] = [];
    for (const raw of voice.emotions) {
      const norm = normalizeMobileVoiceEmotion(raw);
      if (norm && !out.includes(norm)) out.push(norm);
    }
    if (out.length > 0) return out;
  }
  return [...MOBILE_VOICE_EMOTIONS];
}
