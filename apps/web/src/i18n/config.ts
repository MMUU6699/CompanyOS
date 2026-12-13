import { locales } from './catalog.mjs';

export type Locale = (typeof locales)[number];
export { defaultLocale, localeNames, locales } from './catalog.mjs';

export function localeDirection(locale: string): 'rtl' | 'ltr' {
  return locale === 'ar' ? 'rtl' : 'ltr';
}
