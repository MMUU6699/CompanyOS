import { describe, expect, test } from 'bun:test';
import i18next from 'i18next';

import { resolveBootLocale } from '@/lib/utils/boot-locale';
import { localeDirection } from '@/lib/utils/locale-config';
import ar from './ar.json';
import en from './en.json';

function strings(node: unknown, prefix = '', result: Record<string, string> = {}) {
  if (typeof node === 'string') result[prefix] = node;
  else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) strings(value, prefix ? prefix + '.' + key : key, result);
  }
  return result;
}

describe('Arabic UI', () => {
  test('Arabic regional profiles have RTL layout', () => {
    expect(localeDirection(resolveBootLocale({ user_metadata: { locale: 'ar-EG' } }))).toBe('rtl');
    expect(localeDirection('en')).toBe('ltr');
  });

  test('every source message has a non-empty translation and keeps its substitutions', () => {
    const translated = strings(ar);
    const tokens = (text: string) => (text.match(/{{[^{}]+}}/g) ?? []).sort();
    for (const [key, message] of Object.entries(strings(en))) {
      expect(translated[key]?.trim(), key).toBeTruthy();
      // The Arabic singular may express one through inflection alone.
      const required = key.endsWith('_one') ? tokens(message).filter(t => t !== '{{count}}') : tokens(message);
      expect(tokens(translated[key]), key).toEqual(expect.arrayContaining(required));
      if (key.endsWith('_other')) {
        for (const form of ['zero', 'one', 'two', 'few', 'many', 'other']) {
          expect(translated[key.replace(/other$/, form)]?.trim(), key + ' ' + form).toBeTruthy();
        }
      }
    }
  });

  test('the six Arabic plural categories render without fallback', async () => {
    const instance = i18next.createInstance();
    await instance.init({ lng: 'ar', fallbackLng: false, resources: { ar: { translation: ar } } });
    expect([0, 1, 2, 5, 11, 102].map(count => instance.t('sessionList.subCount', { count }))).toEqual([
      'لا توجد جلسات فرعية', 'جلسة فرعية واحدة', 'جلستان فرعيتان', '5 جلسات فرعية',
      '11 جلسة فرعية', 'عدد الجلسات الفرعية 102',
    ]);
  });
});
