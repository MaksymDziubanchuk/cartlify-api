import { afterEach, describe, expect, it, jest } from '@jest/globals';

import { buildResetPasswordTemplate } from '@services/email/templates/auth/resetPassword.template.js';

// the logo of the shop is shown by its address at Cloudinary: the mail carries no attachment
const LOGO_URL = 'https://res.cloudinary.com/cartlify-test/image/upload/v1/test/shop/logo/a.png';

const resetUrl = 'https://shop.test/reset-password#token=abc123';

afterEach(() => {
  jest.useRealTimers();
});

describe('buildResetPasswordTemplate', () => {
  it('names the shop and the purpose in the subject', () => {
    const { subject } = buildResetPasswordTemplate({ locale: 'en', resetUrl });

    expect(subject).toContain('Cartlify');
    expect(subject.toLowerCase()).toContain('reset your password');
  });

  it('uses the given app name instead of the default one', () => {
    const { subject, html } = buildResetPasswordTemplate({
      locale: 'en',
      resetUrl,
      appName: 'Other Shop',
    });

    expect(subject).toContain('Other Shop');
    expect(html).toContain('Other Shop');
  });

  it('puts the reset link into the text and the html versions', () => {
    const { text, html } = buildResetPasswordTemplate({ locale: 'en', resetUrl });

    expect(text).toContain(resetUrl);
    expect(html).toContain(`href="${resetUrl}"`);
  });

  it('keeps the plain text version free of html', () => {
    const { text } = buildResetPasswordTemplate({
      locale: 'en',
      resetUrl,
      userName: 'Anna',
      logoUrl: LOGO_URL,
    });

    expect(text).not.toMatch(/<[a-z!/]/i);
  });

  it('says how long the link is valid when told, and nothing when not', () => {
    const withTtl = buildResetPasswordTemplate({ locale: 'en', resetUrl, expiresInText: '1 hour' });
    const withoutTtl = buildResetPasswordTemplate({ locale: 'en', resetUrl });

    expect(withTtl.text).toContain('1 hour');
    expect(withTtl.html).toContain('1 hour');
    expect(withoutTtl.text).not.toMatch(/valid for/i);
    expect(withoutTtl.html).not.toMatch(/valid for/i);
  });

  it('greets the user by name, or without one when the name is blank', () => {
    expect(buildResetPasswordTemplate({ locale: 'en', resetUrl, userName: 'Anna' }).html).toContain(
      'Hi Anna,',
    );
    expect(buildResetPasswordTemplate({ locale: 'en', resetUrl, userName: '   ' }).html).toContain(
      'Hi,',
    );
  });

  it('escapes the user name, it comes from the user and must not inject html', () => {
    const { html } = buildResetPasswordTemplate({
      locale: 'en',
      resetUrl,
      userName: '<img src=x onerror=alert(1)>',
    });

    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('escapes the link so it cannot break out of the href', () => {
    const { html } = buildResetPasswordTemplate({
      locale: 'en',
      resetUrl: 'https://shop.test/reset?token=a&b="><script>alert(1)</script>',
    });

    expect(html).not.toContain('"><script>');
    expect(html).toContain('token=a&amp;b=');
  });

  it('shows the logo by its address when the shop has one, the shop name otherwise', () => {
    expect(
      buildResetPasswordTemplate({ locale: 'en', resetUrl, logoUrl: LOGO_URL }).html,
    ).toContain(`src="${LOGO_URL}"`);
    expect(buildResetPasswordTemplate({ locale: 'en', resetUrl }).html).not.toMatch(/<img\b/);
  });

  it('puts the current year into the footer', () => {
    jest.useFakeTimers({ now: new Date('2031-05-01T12:00:00Z') });

    expect(buildResetPasswordTemplate({ locale: 'en', resetUrl }).html).toContain(
      '© 2031 Cartlify',
    );
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
  ])('refuses to build the email when the link is %s', (_case, url) => {
    expect(() => buildResetPasswordTemplate({ locale: 'en', resetUrl: url })).toThrow();
  });

  // the dictionary of the recipient's own language (src/locales), English unless told
  it('writes in the language given, English by default', () => {
    const en = buildResetPasswordTemplate({ locale: 'en', resetUrl });
    const uk = buildResetPasswordTemplate({ resetUrl, locale: 'uk' });
    const es = buildResetPasswordTemplate({ resetUrl, locale: 'es' });

    expect(en.html).toContain('Reset your password');
    expect(uk.html).toContain('Відновіть свій пароль');
    expect(es.html).toContain('Restablece tu contraseña');
    expect(uk.subject).toContain('Відновлення пароля');
    expect(es.subject).toContain('Restablece tu contraseña');
  });
});
