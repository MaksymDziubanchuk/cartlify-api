import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { startApp, stopApp } from '../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../helpers/csrf.js';
import { closeSessions, createUser, uniqueEmail, type TestUser } from '../../helpers/factories.js';
import { watchMail } from '../../helpers/mail.js';
import { resetShopSettings, setShopSettings } from '../../helpers/shopSettings.js';
import { withCaptcha } from '../../helpers/turnstile.js';

// a person with no language of their own (a guest, or an account that never set one) is mailed
// in the shop's own language (shopSettings().shopLocale), and a different one once root changes
// it. tests/unit/helpers/locale.test.ts proves the rule itself (mailLocaleOf); this file proves a
// real send-helper actually asks it, through the password-forgot mail of an account with no
// locale of its own (the same path a guest's mail takes: mailLocaleOf(null))
// *.shopwide.test.ts: the table is one for every test file running next to it, this file runs
// alone while it runs (tests/setup/integration.shopState.ts)

let app: FastifyInstance;
let csrf: Csrf;
let root: TestUser;
const userIds: number[] = [];

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  root = await createUser({ role: 'ROOT' });
  userIds.push(root.id);
});

afterAll(async () => {
  try {
    resetShopSettings();
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

// the language of the shop as root sets it, in the memory of this file: a change of it in the
// database waits for every text of the catalog to have the new language (SHOP_LOCALE_TEXTS_MISSING,
// tests/integration/api/shopSettings), which the shared catalog of the tests never has; the mails
// read the language from here (src/helpers/locale.ts)
const setShopLocale = async (shopLocale: string, enabledLocales = ['en', 'uk', 'es']) => {
  setShopSettings({ shopLocale, enabledLocales });
};

const forgot = (email: string) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/password/forgot',
    headers: withCsrf(csrf),
    payload: withCaptcha({ email }),
  });

describe('a mail to a person with no language of their own', () => {
  it.each([
    ['uk', 'Відновлення пароля'],
    ['es', 'Restablece tu contraseña'],
  ])("goes in the shop's own language, %s, once root sets it", async (shopLocale, subjectPart) => {
    await setShopLocale(shopLocale);

    const user = await createUser({ email: uniqueEmail('mail-locale') });
    userIds.push(user.id);
    const mails = watchMail();

    const res = await forgot(user.email);

    expect(res.statusCode).toBe(200);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toContain(subjectPart);
  });

  // a language of their own always wins over the shop's: it is enabled, this person took it
  it("still goes in the person's own language when they have one", async () => {
    await setShopLocale('uk');

    const user = await createUser({ email: uniqueEmail('mail-locale'), locale: 'es' });
    userIds.push(user.id);
    const mails = watchMail();

    const res = await forgot(user.email);

    expect(res.statusCode).toBe(200);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toContain('Restablece tu contraseña');
  });
});
