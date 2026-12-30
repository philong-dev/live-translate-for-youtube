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

test('Google online voice list and unsupported neural voices', () => {
  const { hasGoogleVoice, UNSUPPORTED_PIPER, GOOGLE_VOICE } = globalThis.YTLT;
  assert.ok(hasGoogleVoice('am'));      // Amharic: no neural/Chrome voice, Google has one
  assert.ok(hasGoogleVoice('he'));      // alias of iw
  assert.ok(hasGoogleVoice('zh-Hant')); // -> zh-TW
  assert.ok(!hasGoogleVoice('zu'));     // Zulu: no free voice
  assert.ok(!hasGoogleVoice(''));
  assert.ok(UNSUPPORTED_PIPER.has('ja_JP-hi_fi_captain-medium'));
  assert.equal(typeof GOOGLE_VOICE, 'string');
});

test('splitForSpeech keeps pieces short and loses no words', () => {
  const { splitForSpeech } = globalThis.YTLT;
  assert.deepEqual(splitForSpeech('Short line.'), ['Short line.']);
  assert.deepEqual(splitForSpeech('   '), []);
  const long = 'This is the first sentence of a long caption line. ' + 'And then it keeps going with many more words '.repeat(6) + 'until the end.';
  const parts = splitForSpeech(long, 120);
  assert.ok(parts.length >= 2);
  for (const p of parts) assert.ok(p.length <= 120, p);
  assert.equal(parts.join(' ').replace(/\s+/g, ' '), long.replace(/\s+/g, ' ').trim());
  assert.ok(parts[0].endsWith('.'), 'prefers a sentence break');
  const cjk = '这是一个很长的句子没有空格'.repeat(30);
  for (const p of splitForSpeech(cjk, 100)) assert.ok(p.length <= 100);
});

test('language list is unique and named', () => {
  const keys = LANGUAGES.map(([c]) => langKey(c));
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(languageName('de'), 'German');
  assert.equal(languageName('en-US'), 'English');
  assert.equal(DEFAULTS.display, 'dual');
});

test('fontStack picks fonts for the language and keeps the default when unset', () => {
  const { fontStack, SUBTITLE_FONTS } = globalThis.YTLT;
  assert.equal(DEFAULTS.font, '');
  assert.equal(fontStack('', 'en'), '');
  assert.equal(fontStack('nonsense', 'en'), '');
  assert.equal(fontStack('constructor', 'en'), '');
  assert.match(fontStack('serif', 'zh-Hant'), /PMingLiU.*serif$/);
  assert.match(fontStack('serif', 'zh-Hans'), /SimSun/);
  assert.doesNotMatch(fontStack('serif', 'zh-Hans'), /PMingLiU/);
  assert.doesNotMatch(fontStack('serif', 'en'), /SimSun|Mincho/);
  for (const [key] of SUBTITLE_FONTS.slice(1)) {
    for (const lang of ['en', 'ja', 'ko', '', 'any', 'generic']) {
      assert.match(fontStack(key, lang), /^("[^"]+", )+[a-z-]+(, [a-z-]+)?$/, `${key} ${lang}`);
    }
  }
});
