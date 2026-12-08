import env from '@config/env.js';

// The moments and the days a mail names, for a person to read: in the time zone of the shop, with
// its name, by the same helper in every mail (CLAUDE.md: the time of the database is utc, the local
// time is only in what a person reads). The zone of a caller is the one of the shop unless a test
// names another

export const mailZoneOf = (zone?: string | null): string => zone || env.SHOP_TIME_ZONE;

// the locale of the dates: british english writes the day before the month
const dateLocaleOf = (locale: string): string => (locale === 'en' ? 'en-GB' : locale);

// "23 October 2026 11:05 (Europe/Madrid)"
export const mailMoment = (date: Date | string, locale: string, zone?: string | null): string => {
  const timeZone = mailZoneOf(zone);
  return `${new Intl.DateTimeFormat(dateLocaleOf(locale), {
    dateStyle: 'long',
    timeStyle: 'short',
    timeZone,
  }).format(typeof date === 'string' ? new Date(date) : date)} (${timeZone})`.replace(',', '');
};
