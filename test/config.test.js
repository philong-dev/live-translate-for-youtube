// Run with: node --test test/*.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
require('../shared/config.js');
const { langKey, resolveLang, sameLanguage, languageName, LANGUAGES, DEFAULTS } = globalThis.YTLT;

test('language tags from YouTube / browsers map to Google codes', () => {
  assert.equal(resolveLang('en-US'), 'en');
  assert.equal(resolveLang('pt-BR'), 'pt');
  assert.equal(resolveLang('zh-Hans'), 'zh-CN');
  assert.equal(resolveLang('zh-Hant-TW'), 'zh-TW');
  assert.equal(resolveLang('zh-HK'), 'zh-TW');
  assert.equal(resolveLang('he'), 'iw');
  assert.equal(resolveLang('fil'), 'tl');
  assert.equal(resolveLang('nb-NO'), 'no');
  assert.equal(resolveLang('vi'), 'vi');
  assert.equal(resolveLang('xx-unknown'), '');
  assert.equal(resolveLang(''), '');
});

test('sameLanguage compares across spellings', () => {
  assert.ok(sameLanguage('en', 'en-GB'));
  assert.ok(sameLanguage('he', 'iw'));
  assert.ok(sameLanguage('zh-Hans', 'zh-CN'));
  assert.ok(!sameLanguage('zh-CN', 'zh-TW'));
  assert.ok(!sameLanguage('', 'en'));
});

test('voiceScore matches speech voices to translation languages', () => {
  const { voiceScore } = globalThis.YTLT;
  assert.ok(voiceScore({ voiceName: 'Google Deutsch', lang: 'de-DE' }, 'de') > voiceScore({ voiceName: 'Microsoft Hedda', lang: 'de-DE' }, 'de'));
  assert.equal(voiceScore({ voiceName: 'x', lang: 'fr-FR' }, 'de'), 0);
  assert.ok(voiceScore({ voiceName: 'x', lang: 'he-IL' }, 'iw') > 0);
  assert.ok(voiceScore({ voiceName: 'x', lang: 'zh-TW' }, 'zh-TW') > voiceScore({ voiceName: 'x', lang: 'zh-CN' }, 'zh-TW'));
  assert.equal(voiceScore({ voiceName: 'x' }, 'en'), 0);
});

test('language list is unique and named', () => {
  const keys = LANGUAGES.map(([c]) => langKey(c));
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(languageName('de'), 'German');
  assert.equal(languageName('en-US'), 'English');
  assert.equal(DEFAULTS.display, 'dual');
});
