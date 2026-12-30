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
    font: '',              // subtitle font: '' = YouTube's, or a key from SUBTITLE_FONTS
    position: 6,           // distance from the bottom of the player, in %
    autoCC: true,          // switch YouTube captions on automatically
    voice: false,          // read translations aloud (voice-over)
    voiceDuck: 0.25,       // original audio volume while the voice speaks (0..1)
    voiceVolume: 1,        // loudness of the voice-over itself (0..2; above 1 = boosted, neural/Google voices only)
    voiceRate: 1.0,        // normal speaking speed
    voiceMaxRate: 1.4,     // never speak faster than this, even for long lines
    voiceNames: {},        // chosen system voice per language, e.g. { en: 'Google UK English Female' }
    voiceEngine: 'system', // 'system' (Chrome/Windows voices) | 'piper' (offline neural voices)
    piperVoices: {},       // chosen Piper voice per language: { en: { key, model, config, speakers, speaker } }
    listen: false,         // Listen mode: make captions from the video's sound when it has none
    listenModel: 'base',   // Whisper size: 'tiny' | 'base' | 'small'
    listenLang: '',        // spoken language ('' = detect)
    listenDevice: '',      // '' = graphics card if available, 'wasm' = processor only (Listen mode and OCR)
    ocr: false,            // read subtitles burned into the picture (OCR)
    ocrLine: 'all',        // two-line subtitles: read 'all' | 'upper' | 'lower'
    ocrScript: 'ch'        // OCR model: 'ch' (Chinese/English/Japanese) | 'latin' | 'korean' | 'cyrillic' | ...
  };

  // Listen mode speech models (downloaded from huggingface.co/onnx-community on request).
  const LISTEN_MODELS = [
    ['tiny', 'Fast · less accurate'],
    ['base', 'Balanced'],
    ['small', 'Most accurate · needs a GPU']
  ];

  // OCR models for subtitles in the picture (PaddleOCR PP-OCRv5, downloaded on request).
  const OCR_SCRIPTS = [
    ['ch', 'Chinese, Japanese, English'],
    ['latin', 'Latin alphabet (French, Spanish, German…)'],
    ['korean', 'Korean'],
    ['cyrillic', 'Cyrillic (Russian, Ukrainian…)'],
    ['arabic', 'Arabic script'],
    ['th', 'Thai'],
    ['el', 'Greek'],
    ['devanagari', 'Devanagari (Hindi, Marathi…)'],
    ['ta', 'Tamil'],
    ['te', 'Telugu']
  ];

  // Languages Whisper understands, by our language codes.
  const WHISPER_LANGS = new Set(('en zh-CN zh-TW de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi iw uk el ms cs ro da ' +
    'hu ta no th ur hr bg lt la mi ml cy sk te fa lv bn sr az sl kn et mk br eu is hy ne mn bs kk sq sw gl mr pa si ' +
    'km sn yo so af oc ka be tg sd gu am yi lo uz fo ht ps tk mt sa lb my bo tl mg as tt haw ln ha ba jw su yue').split(' '));

  /** Whisper's code for one of our language codes, or '' if Whisper doesn't know it. */
  function whisperLang(code) {
    const c = resolveLang(code);
    if (!WHISPER_LANGS.has(c)) return '';
    return { 'zh-CN': 'zh', 'zh-TW': 'zh', iw: 'he', jw: 'jw' }[c] || c;
  }

  // Subtitle fonts. Only fonts already on the computer are used, so nothing is downloaded.
  const SUBTITLE_FONTS = [
    ['', 'Default (YouTube)'],
    ['sans', 'Sans-serif'],
    ['serif', 'Serif'],
    ['rounded', 'Rounded'],
    ['handwriting', 'Handwriting'],
    ['mono', 'Monospace']
  ];
  const DEFAULT_FONT_STACK = '"YouTube Noto", Roboto, "Noto Sans", Arial, sans-serif'; // same as overlay.css

  // Windows, macOS and Linux/ChromeOS names. Chinese, Japanese and Korean need fonts of their
  // own, chosen by language because they draw many shared characters differently.
  const FONT_FAMILIES = {
    sans: {
      any: ['Verdana', 'DejaVu Sans', 'Helvetica Neue', 'Arial'], generic: 'sans-serif',
      'zh-TW': ['Microsoft JhengHei', 'PingFang TC', 'Noto Sans TC', 'Noto Sans CJK TC'],
      'zh-CN': ['Microsoft YaHei', 'PingFang SC', 'Noto Sans SC', 'Noto Sans CJK SC'],
      ja: ['Yu Gothic', 'Meiryo', 'Hiragino Sans', 'Noto Sans JP', 'Noto Sans CJK JP'],
      ko: ['Malgun Gothic', 'Apple SD Gothic Neo', 'Noto Sans KR', 'Noto Sans CJK KR']
    },
    serif: {
      any: ['Cambria', 'Times New Roman', 'Noto Serif'], generic: 'serif',
      'zh-TW': ['PMingLiU', 'MingLiU', 'Songti TC', 'Noto Serif TC', 'Noto Serif CJK TC', 'SimSun'],
      'zh-CN': ['SimSun', 'Songti SC', 'Noto Serif SC', 'Noto Serif CJK SC'],
      ja: ['Yu Mincho', 'MS PMincho', 'Hiragino Mincho ProN', 'Noto Serif JP', 'Noto Serif CJK JP'],
      ko: ['Batang', 'AppleMyungjo', 'Noto Serif KR', 'Noto Serif CJK KR']
    },
    rounded: {
      any: ['Arial Rounded MT Bold', 'Arial Rounded MT', 'SF Pro Rounded', 'Nunito', 'Varela Round'], generic: 'ui-rounded, sans-serif',
      'zh-TW': ['Yuanti TC', 'YouYuan'],
      'zh-CN': ['YouYuan', 'Yuanti SC'],
      ja: ['HGMaruGothicMPRO', 'Hiragino Maru Gothic ProN'],
      ko: ['Gulim', 'NanumGothic']
    },
    handwriting: {
      any: ['Segoe Print', 'Comic Sans MS', 'Chalkboard SE', 'Comic Neue'], generic: 'cursive',
      vi: ['Comic Sans MS'], // its letters match the font that fills in for ế, ữ…
      'zh-TW': ['DFKai-SB', 'BiauKai', 'Kaiti TC', 'KaiTi'],
      'zh-CN': ['KaiTi', 'Kaiti SC', 'STKaiti'],
      ja: ['UD Digi Kyokasho NP-R', 'Klee', 'YuKyokasho'],
      ko: ['Gungsuh', 'Nanum Pen Script']
    },
    mono: {
      any: ['Consolas', 'Menlo', 'Noto Sans Mono', 'Courier New'], generic: 'monospace',
      'zh-TW': ['MingLiU', 'NSimSun'], 'zh-CN': ['NSimSun'], ja: ['MS Gothic', 'Osaka-Mono'], ko: ['GulimChe', 'D2Coding']
    }
  };

  /** CSS font-family for a subtitle font in one language, or '' to keep the default. */
  function fontStack(font, lang) {
    const f = Object.prototype.hasOwnProperty.call(FONT_FAMILIES, font) ? FONT_FAMILIES[font] : null;
    if (!f) return '';
    const key = langKey(lang);
    const own = key !== 'any' && Array.isArray(f[key]) ? f[key] : [];
    // Chinese, Japanese and Korean: Latin letters first, then the language's own characters.
    return (key === 'vi' ? [...own, ...f.any] : [...f.any, ...own]).map((n) => `"${n}"`).join(', ') + ', ' + f.generic;
  }

  // Links shown in the popup footer (hidden while empty).
  const LINKS = {
    donate: 'https://ko-fi.com/philong11145',
    source: 'https://github.com/philong-dev/live-translate-for-youtube'
  };

  // Languages Google Translate's online speech can read aloud (checked 2026-12-01 against
  // translate_tts for every language above). Used when there is no other voice.
  const GOOGLE_TTS = new Set(['af', 'sq', 'am', 'ar', 'eu', 'bn', 'bs', 'bg', 'ca', 'zh-CN', 'zh-TW',
    'hr', 'cs', 'da', 'nl', 'en', 'et', 'tl', 'fi', 'fr', 'gl', 'de', 'el', 'gu', 'ha', 'iw', 'hi',
    'hu', 'is', 'id', 'it', 'ja', 'jw', 'kn', 'km', 'ko', 'la', 'lv', 'lt', 'ms', 'ml', 'mr', 'my',
    'ne', 'no', 'pl', 'pt', 'pa', 'ro', 'ru', 'sr', 'si', 'sk', 'es', 'su', 'sw', 'sv', 'ta', 'te',
    'th', 'tr', 'uk', 'ur', 'vi', 'cy']);
  const GOOGLE_VOICE = '__google__'; // voice-picker value meaning "Google's online voice"

  // Neural voices that need a pronunciation system this extension doesn't bundle
  // (phoneme_type "japanese" / "pinyin"). Others are detected when downloading.
  const UNSUPPORTED_PIPER = new Set(['ja_JP-hi_fi_captain-medium', 'zh_CN-chaowen-medium', 'zh_CN-xiao_ya-medium']);

  /** Split text into pieces of at most `max` characters, preferring sentence and word breaks. */
  function splitForSpeech(text, max = 190) {
    const out = [];
    let rest = String(text || '').replace(/\s+/g, ' ').trim();
    while (rest.length > max) {
      const slice = rest.slice(0, max + 1);
      let cut = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('! '), slice.lastIndexOf('? '),
        slice.lastIndexOf('。'), slice.lastIndexOf('！'), slice.lastIndexOf('？'));
      if (cut > max * 0.4) cut += 1;
      else cut = slice.lastIndexOf(' ') > max * 0.4 ? slice.lastIndexOf(' ') : max;
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) out.push(rest);
    return out;
  }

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

  function hasGoogleVoice(code) {
    return GOOGLE_TTS.has(resolveLang(code));
  }

  root.YTLT = {
    LANGUAGES, DEFAULTS, LINKS, GOOGLE_VOICE, UNSUPPORTED_PIPER, LISTEN_MODELS, OCR_SCRIPTS, whisperLang,
    SUBTITLE_FONTS, DEFAULT_FONT_STACK, fontStack,
    langKey, resolveLang, sameLanguage, languageName, voiceScore, hasGoogleVoice, splitForSpeech
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
