/* Shared settings + language helpers.
   Loaded by the content scripts, the popup and the background service worker. */
(function (root) {
  'use strict';

  // Languages supported by Google Translate (code, English name).
  const LANGUAGES = [
    ['af', 'Afrikaans'], ['sq', 'Albanian'], ['am', 'Amharic'], ['ar', 'Arabic'],
    ['hy', 'Armenian'], ['as', 'Assamese'], ['ay', 'Aymara'], ['az', 'Azerbaijani'],
    ['bm', 'Bambara'], ['eu', 'Basque'], ['be', 'Belarusian'], ['bn', 'Bengali'],
    ['bho', 'Bhojpuri'], ['bs', 'Bosnian'], ['bg', 'Bulgarian'], ['ca', 'Catalan'],
    ['ceb', 'Cebuano'], ['ny', 'Chichewa'], ['zh-CN', 'Chinese (Simplified)'],
    ['zh-TW', 'Chinese (Traditional)'], ['co', 'Corsican'], ['hr', 'Croatian'],
    ['cs', 'Czech'], ['da', 'Danish'], ['dv', 'Dhivehi'], ['doi', 'Dogri'],
    ['nl', 'Dutch'], ['en', 'English'], ['eo', 'Esperanto'], ['et', 'Estonian'],
    ['ee', 'Ewe'], ['tl', 'Filipino'], ['fi', 'Finnish'], ['fr', 'French'],
    ['fy', 'Frisian'], ['gl', 'Galician'], ['ka', 'Georgian'], ['de', 'German'],
    ['el', 'Greek'], ['gn', 'Guarani'], ['gu', 'Gujarati'], ['ht', 'Haitian Creole'],
    ['ha', 'Hausa'], ['haw', 'Hawaiian'], ['iw', 'Hebrew'], ['hi', 'Hindi'],
    ['hmn', 'Hmong'], ['hu', 'Hungarian'], ['is', 'Icelandic'], ['ig', 'Igbo'],
    ['ilo', 'Ilocano'], ['id', 'Indonesian'], ['ga', 'Irish'], ['it', 'Italian'],
    ['ja', 'Japanese'], ['jw', 'Javanese'], ['kn', 'Kannada'], ['kk', 'Kazakh'],
    ['km', 'Khmer'], ['rw', 'Kinyarwanda'], ['gom', 'Konkani'], ['ko', 'Korean'],
    ['kri', 'Krio'], ['ku', 'Kurdish (Kurmanji)'], ['ckb', 'Kurdish (Sorani)'],
    ['ky', 'Kyrgyz'], ['lo', 'Lao'], ['la', 'Latin'], ['lv', 'Latvian'],
    ['ln', 'Lingala'], ['lt', 'Lithuanian'], ['lg', 'Luganda'], ['lb', 'Luxembourgish'],
    ['mk', 'Macedonian'], ['mai', 'Maithili'], ['mg', 'Malagasy'], ['ms', 'Malay'],
    ['ml', 'Malayalam'], ['mt', 'Maltese'], ['mi', 'Maori'], ['mr', 'Marathi'],
    ['mni-Mtei', 'Meiteilon (Manipuri)'], ['lus', 'Mizo'], ['mn', 'Mongolian'],
    ['my', 'Myanmar (Burmese)'], ['ne', 'Nepali'], ['no', 'Norwegian'], ['or', 'Odia'],
    ['om', 'Oromo'], ['ps', 'Pashto'], ['fa', 'Persian'], ['pl', 'Polish'],
    ['pt', 'Portuguese'], ['pa', 'Punjabi'], ['qu', 'Quechua'], ['ro', 'Romanian'],
    ['ru', 'Russian'], ['sm', 'Samoan'], ['sa', 'Sanskrit'], ['gd', 'Scots Gaelic'],
    ['nso', 'Sepedi'], ['sr', 'Serbian'], ['st', 'Sesotho'], ['sn', 'Shona'],
    ['sd', 'Sindhi'], ['si', 'Sinhala'], ['sk', 'Slovak'], ['sl', 'Slovenian'],
    ['so', 'Somali'], ['es', 'Spanish'], ['su', 'Sundanese'], ['sw', 'Swahili'],
    ['sv', 'Swedish'], ['tg', 'Tajik'], ['ta', 'Tamil'], ['tt', 'Tatar'],
    ['te', 'Telugu'], ['th', 'Thai'], ['ti', 'Tigrinya'], ['ts', 'Tsonga'],
    ['tr', 'Turkish'], ['tk', 'Turkmen'], ['ak', 'Twi'], ['uk', 'Ukrainian'],
    ['ur', 'Urdu'], ['ug', 'Uyghur'], ['uz', 'Uzbek'], ['vi', 'Vietnamese'],
    ['cy', 'Welsh'], ['xh', 'Xhosa'], ['yi', 'Yiddish'], ['yo', 'Yoruba'], ['zu', 'Zulu']
  ];

  const DEFAULTS = {
    enabled: true,
    targetLang: '',        // '' = use the browser's language
    display: 'dual',       // 'dual' (original + translation) | 'translation'
    fontScale: 1,          // multiplier for subtitle size
    position: 6,           // distance from the bottom of the player, in %
    autoCC: true,          // switch YouTube captions on automatically
    voice: false,          // read translations aloud (voice-over)
    voiceDuck: 0.25,       // original audio volume while the voice speaks (0..1)
    voiceRate: 1.0,        // normal speaking speed
    voiceMaxRate: 1.4,     // never speak faster than this, even for long lines
    voiceNames: {},        // chosen system voice per language, e.g. { en: 'Google UK English Female' }
    voiceEngine: 'system', // 'system' (Chrome/Windows voices) | 'piper' (offline neural voices)
    piperVoices: {}        // chosen Piper voice per language: { en: { key, model, config, speakers, speaker } }
  };

  // Links shown in the popup footer (hidden while empty).
  const LINKS = {
    donate: '',   // e.g. https://ko-fi.com/yourname
    source: ''    // e.g. https://github.com/yourname/live-translate-for-youtube
  };

  // Speech engines spell some languages differently from Google Translate.
  const TTS_ALIASES = { iw: 'he', jw: 'jv', tl: 'fil', no: 'nb', 'mni-mtei': 'mni' };

  /** How well a chrome.tts voice fits a language (0 = not at all). */
  function voiceScore(voice, lang) {
    const raw = String(lang || '').toLowerCase();
    const want = TTS_ALIASES[raw] || raw;
    const wantBase = want.split('-')[0];
    const vl = String((voice && voice.lang) || '').toLowerCase().replace(/_/g, '-');
    if (!vl || !want) return 0;
    let score = 0;
    if (vl === want) score = 3;
    else if (vl.split('-')[0] === wantBase || (wantBase === 'nb' && /^(no|nn)\b/.test(vl))) {
      score = want.includes('-') ? 1.5 : 2; // e.g. zh-TW asked, zh-CN available
    }
    if (score && /google/i.test(voice.voiceName || '')) score += 0.5; // natural-sounding voices
    return score;
  }

  // Different systems spell some languages differently (YouTube, BCP-47, Google).
  const ALIASES = { he: 'iw', jv: 'jw', fil: 'tl', nb: 'no', nn: 'no', in: 'id', ji: 'yi' };

  /** Normalise any language tag to a comparable key matching Google's codes. */
  function langKey(code) {
    if (!code) return '';
    const lower = String(code).trim().replace(/_/g, '-').toLowerCase();
    if (lower.startsWith('zh')) return /hant|tw|hk|mo/.test(lower) ? 'zh-TW' : 'zh-CN';
    if (lower.startsWith('mni')) return 'mni-Mtei';
    const base = lower.split('-')[0];
    return ALIASES[base] || base;
  }

  /** Map any language tag to a code from LANGUAGES (or '' if unsupported). */
  function resolveLang(code) {
    const key = langKey(code);
    const hit = LANGUAGES.find(([c]) => langKey(c) === key);
    return hit ? hit[0] : '';
  }

  function sameLanguage(a, b) {
    return !!a && !!b && langKey(a) === langKey(b);
  }

  function languageName(code) {
    const key = langKey(code);
    const hit = LANGUAGES.find(([c]) => langKey(c) === key);
    return hit ? hit[1] : (code || '');
  }

  root.YTLT = { LANGUAGES, DEFAULTS, LINKS, langKey, resolveLang, sameLanguage, languageName, voiceScore };
})(typeof globalThis !== 'undefined' ? globalThis : this);
