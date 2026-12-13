'use client';

import { localeNames } from '@/i18n/config';
import { LOCALE_CHANGE_EVENT } from '@/i18n/locale';
import { useLocale } from '@/i18n/use-translations';

// Switch in place so an email, pending verification or mobile handoff survives.
// Signed-in users save their persistent preference in account settings.
export function SignInLanguage() {
  const next = useLocale() === 'ar' ? 'en' : 'ar';
  return (
    <button
      type="button"
      className="text-muted-foreground hover:text-foreground absolute end-4 top-4 rounded-md px-3 py-2 text-sm focus-visible:outline-2"
      lang={next}
      onClick={() => window.dispatchEvent(new CustomEvent(LOCALE_CHANGE_EVENT, { detail: next }))}
    >
      {localeNames[next]}
    </button>
  );
}
