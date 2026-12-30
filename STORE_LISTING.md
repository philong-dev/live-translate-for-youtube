# Chrome Web Store listing — Live Translate for YouTube

Copy these into the Developer Dashboard (https://chrome.google.com/webstore/devconsole).
Upload: `dist/live-translate-for-youtube-<version>.zip` (build it with `node tools/package.mjs`).

## Store listing

**Name:** Live Translate for YouTube

**Summary** (max 132 characters):
> Translate YouTube captions into 130+ languages as you watch, with dual subtitles and an optional offline voice-over.

**Category:** Accessibility (alternative: Tools)

**Language:** English

**Description:**

> Watch any YouTube video in your language. Live Translate for YouTube translates the video's captions
> as you watch and shows them right inside the player, including in fullscreen.
>
> FEATURES
> • 130+ languages: pick your language once, and it works on every video with captions, including auto-generated ones
> • Dual subtitles: the original line and its translation together, which is great for language learners. Or show the translation only
> • Smart sentences: word-by-word auto-captions are joined into whole sentences before translating, so they read naturally
> • Perfectly in sync: lines are translated ahead of time, so they appear exactly when they are spoken
> • Voice-over (optional): hear the translation read aloud while the video plays more quietly underneath
> • Offline neural voices (optional): 190 natural-sounding voices in about 50 languages, generated on your own computer. Some voices have hundreds of speakers to choose from
> • Voices for about 70 languages: built-in, neural, or Google's online voice where nothing else exists
> • Adjustable: text size, font, position, voice speed, maximum speed for long lines, and how much to lower the original audio
> • Keyboard shortcut: Alt+T turns translation on or off
> • Live streams: translates the on-screen captions as they appear
> • NEW, experimental: Hard-coded subtitles. Reads subtitles that are part of the picture (Chinese, Japanese, English, Korean, Latin-alphabet languages, Russian, Arabic, Thai and more) and translates them. Runs on your computer, offline
> • NEW, experimental: Listen mode. For videos with no captions at all, makes captions from the sound with speech recognition on your own computer (a graphics card makes it faster)
> • Voice volume up to 200% for neural voices
>
> HOW TO USE
> 1. Open a YouTube video that has captions (or turn on Hard-coded subtitles or Listen mode for videos that don't).
> 2. Click the extension icon and choose your language.
> 3. Captions switch on automatically and the translation appears in the player.
> A help page with tips and answers opens after installing, and anytime from "Help" in the extension's window.
>
> PRIVACY
> No accounts, no tracking, no ads. Caption text is sent to Google Translate to translate it.
> Neural voices, speech recognition and subtitle reading run on your computer; the video's sound and picture never leave it. Full policy: https://github.com/philong-dev/live-translate-for-youtube/blob/main/PRIVACY.md
>
> FREE AND OPEN SOURCE
> This extension is free and open source (GPL-3.0). If you like this extension and find it helpful,
> please consider donating if you can: https://ko-fi.com/philong11145. Thank you and enjoy!
> Source code: https://github.com/philong-dev/live-translate-for-youtube
>
> Not affiliated with or endorsed by YouTube or Google.

**Screenshots** (1280×800): upload `store-assets/screenshot-1…4-*.png` in that order.
**Small promo tile** (440×280): `store-assets/promo-small-440x280.png`.
Regenerate them after UI changes with `node tools/screenshots.mjs`. They show the real popup and
subtitle styles, with an illustrated video frame so no one else's video appears.

## Privacy practices tab

**Single purpose:**
> Translates the captions of YouTube videos into the user's chosen language and shows or reads the translation while the video plays.

**Permission justifications:**

| Permission | Justification |
| --- | --- |
| `storage` | Saves the user's settings (language, subtitle size, font and position, voice choices). |
| `tts` | Reads translated captions aloud with the browser's built-in voices when the user turns on voice-over. |
| `offscreen` | Runs the optional offline engines in workers: the neural voice engine (and plays its audio; a service worker cannot play audio), speech recognition for Listen mode, and the subtitle reader for hard-coded subtitles. |
| Host `translate.googleapis.com`, `clients5.google.com` | Sends caption text to Google Translate and receives the translation (core function). With voice-over on, also reads translated text aloud with Google's online voice for languages that have no other voice. |
| Host `huggingface.co`, `*.hf.co` | Downloads the model files the user chooses: offline neural voices, the speech recognition model (Listen mode) and the subtitle reader (hard-coded subtitles). Data only, not code. |
| Content scripts on `www.youtube.com`, `www.youtube-nocookie.com` | Reads the captions of the video being watched and draws translated subtitles inside the player. With the optional experimental modes on, it also reads the video's sound (Listen mode) or the bottom of its picture (hard-coded subtitles) on the user's computer to make captions when the video has none. |

**Remote code:** No, I am not using remote code. All JavaScript and WebAssembly is included in the
package. Downloaded voice, speech recognition and subtitle reader models are data files (ONNX weights) that the bundled engines run.

**Data usage**, tick:
- ☑ *Website content*: the caption text of the current video is sent to Google Translate to translate it.

Then certify all three:
- ☑ I do not sell or transfer user data to third parties, apart from the approved use cases
- ☑ I do not use or transfer user data for purposes unrelated to my item's single purpose
- ☑ I do not use or transfer user data to determine creditworthiness or for lending purposes

**Privacy policy URL:** https://github.com/philong-dev/live-translate-for-youtube/blob/main/PRIVACY.md

## Before submitting

- [x] Donation link (Ko-fi) and source link set in `shared/config.js`
- [x] Source published: https://github.com/philong-dev/live-translate-for-youtube
- [ ] Bump `version` in `manifest.json` for every new upload
- [ ] `node --test test/*.test.js`, then `node tools/package.mjs`
- [ ] Load `dist/` contents unpacked once and test a video, voice-over and a neural voice
