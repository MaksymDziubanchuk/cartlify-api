import { afterEach, describe, expect, it, jest } from '@jest/globals';

import { buildVerifyEmailTemplate } from '@services/email/templates/auth/verifyEmail.template.js';

// the logo of the shop is shown by its address at Cloudinary: the mail carries no attachment
const LOGO_URL = 'https://res.cloudinary.com/cartlify-test/image/upload/v1/test/shop/logo/a.png';

const verifyUrl = 'https://shop.test/login?verify=abc123';

afterEach(() => {
  jest.useRealTimers();
});

describe('buildVerifyEmailTemplate', () => {
  it('names the shop and the purpose in the subject', () => {
    const { subject } = buildVerifyEmailTemplate({ locale: 'en', verifyUrl });

    expect(subject).toContain('Cartlify');
    expect(subject.toLowerCase()).toContain('verify your email');
  });

  it('uses the given app name instead of the default one', () => {
    const { subject, html } = buildVerifyEmailTemplate({
      locale: 'en',
      verifyUrl,
      appName: 'Other Shop',
    });

    expect(subject).toContain('Other Shop');
    expect(html).toContain('Other Shop');
  });

  it('puts the verification link into the text and the html versions', () => {
    const { text, html } = buildVerifyEmailTemplate({ locale: 'en', verifyUrl });

    expect(text).toContain(verifyUrl);
    expect(html).toContain(`href="${verifyUrl}"`);
  });

  it('keeps the plain text version free of html', () => {
    const { text } = buildVerifyEmailTemplate({
      locale: 'en',
      verifyUrl,
      userName: 'Anna',
      logoUrl: LOGO_URL,
    });

    expect(text).not.toMatch(/<[a-z!/]/i);
  });

  it('says how long the link is valid when told, and nothing when not', () => {
    const withTtl = buildVerifyEmailTemplate({
      locale: 'en',
      verifyUrl,
      expiresInText: '24 hours',
    });
    const withoutTtl = buildVerifyEmailTemplate({ locale: 'en', verifyUrl });

    expect(withTtl.text).toContain('24 hours');
    expect(withTtl.html).toContain('24 hours');
    expect(withoutTtl.text).not.toMatch(/valid for/i);
    expect(withoutTtl.html).not.toMatch(/valid for/i);
  });

  it('greets the user by name, or without one when the name is blank', () => {
    expect(buildVerifyEmailTemplate({ locale: 'en', verifyUrl, userName: 'Anna' }).html).toContain(
      'Hi Anna,',
    );
    expect(buildVerifyEmailTemplate({ locale: 'en', verifyUrl, userName: '   ' }).html).toContain(
      'Hi,',
    );
  });

  it('escapes the user name, it comes from the user and must not inject html', () => {
    const { html } = buildVerifyEmailTemplate({
      locale: 'en',
      verifyUrl,
      userName: '<a href="https://evil.test">claim prize</a>',
    });

    expect(html).not.toContain('<a href="https://evil.test"');
    expect(html).toContain('&lt;a href=');
  });

  it('escapes the link so it cannot break out of the href', () => {
    const { html } = buildVerifyEmailTemplate({
      locale: 'en',
      verifyUrl: 'https://shop.test/login?verify=a&b="><script>alert(1)</script>',
    });

    expect(html).not.toContain('"><script>');
    expect(html).toContain('verify=a&amp;b=');
  });

  it('shows the logo by its address when the shop has one, the shop name otherwise', () => {
    expect(buildVerifyEmailTemplate({ locale: 'en', verifyUrl, logoUrl: LOGO_URL }).html).toContain(
      `src="${LOGO_URL}"`,
    );
    expect(buildVerifyEmailTemplate({ locale: 'en', verifyUrl }).html).not.toMatch(/<img\b/);
  });

  it('puts the current year into the footer', () => {
    jest.useFakeTimers({ now: new Date('2031-05-01T12:00:00Z') });

    expect(buildVerifyEmailTemplate({ locale: 'en', verifyUrl }).html).toContain('© 2031 Cartlify');
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
  ])('refuses to build the email when the link is %s', (_case, url) => {
    expect(() => buildVerifyEmailTemplate({ locale: 'en', verifyUrl: url })).toThrow();
  });

  // the dictionary of the recipient's own language (src/locales), English unless told
  it('writes in the language given, English by default', () => {
    const en = buildVerifyEmailTemplate({ locale: 'en', verifyUrl });
    const uk = buildVerifyEmailTemplate({ verifyUrl, locale: 'uk' });
    const es = buildVerifyEmailTemplate({ verifyUrl, locale: 'es' });

    expect(en.html).toContain('Verify your email');
    expect(uk.html).toContain('Підтвердьте свою електронну адресу');
    expect(es.html).toContain('Verifica tu correo electrónico');
    expect(uk.subject).toContain('Підтвердьте свою електронну адресу');
    expect(es.subject).toContain('Verifica tu correo');
  });
});
