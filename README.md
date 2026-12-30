# Live Translate for YouTube

A free, open-source Chrome extension that translates YouTube captions into any language while you
watch. It shows the original line and its translation together, or only the translation, and can
read the translation aloud as a voice-over, including with offline neural voices.

Not affiliated with or endorsed by YouTube or Google.

## Branches

| Branch | Folder | What it is |
| --- | --- | --- |
| `main` | `youtube-live-translate` | The release build for the Chrome Web Store |
| `experimental` | (branch only) | Adds "different voice per person" (speaker recognition from the video's audio). Still in development |
| `listen-mode` | `youtube-live-translate-experimental` | Where Listen mode and hard-coded subtitles were developed (merged into `main` in 1.2.0) |

## Install (developer mode)

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this folder (`youtube-live-translate`).
4. Refresh any YouTube tabs that were already open.

## Use

- Open any YouTube video that has captions (uploaded or auto-generated).
- Click the extension icon and pick the language under **Translate captions to**.
- Captions are switched on for you. Press **CC** on the player to hide or show the translation.
- **Alt+T** turns translation on or off. You can change the shortcut at `chrome://extensions/shortcuts`.

Popup settings:

| Setting | What it does |
| --- | --- |
| Show | *Original + translation*, or *Translation only* |
| Text size / Height above bottom | Size and position of the subtitles |
| Font | Sans-serif, serif, rounded, handwriting or monospace, using fonts already on your computer. Styles your computer has no font for in your language are hidden. |
| Turn on YouTube captions automatically | Presses CC for you on each video |
| Voice-over | Reads each translated line aloud and lowers the video's volume while it speaks. Speech speeds up for long lines, up to the *Max speed* you set (on a sped-up video, up to 2×). |
| Voice volume | 10–200%. Above 100% works for neural and Google voices (boosted with a limiter); system voices stop at 100%. |
| Voice engine | **System voices** are Chrome's and Windows' own voices. **Neural · offline** voices are Piper voices that run on your computer's processor (see below). |

### Neural voices (Piper, offline)

1. In the popup, turn on **Voice-over** and pick **Neural · offline**.
2. Choose a voice. There are 190 voices across about 58 languages. Each voice is a one-time download of 30–140 MB from Hugging Face, saved inside the extension.
3. Some voices contain many **speakers**, for example *Libritts_r* (US English, 904 speakers), *Vctk* (UK English, 109), German *Mls* (236) and French *Mls* (125). Pick a speaker number, or press 🎲 **Random** to audition one.
4. Press **▶ Test** to hear it, and **Delete** to remove the download.

Speech is generated on the CPU, offline, and the next line is prepared while the current one plays. A neural voice that isn't downloaded yet falls back to the system voice.

### Hard-coded / burned-in subtitles (experimental)

Tick **Hard-coded / burned-in subtitles**, pick the subtitle language and **Download** the reader (PaddleOCR PP-OCRv5,
13–21 MB). The bottom 38% of the frame is read up to 4 times a second (only when it changes), on the GPU when
available; `content/ocr.js` decides what is a subtitle (centred, confident, not a static logo) and when it
changes or ends. Translations are shown just above the picture's subtitles. Test:
`node tools/e2e-listen.mjs --fixture --audio burned-subs.mp4 --ocr --listen off --to vi` (make the clip with
ffmpeg from `test/fixtures/burned-subs.srt`, see the commit that added it).

### Listen mode: videos without captions (experimental)

1. In the popup, turn on **Listen mode**, pick a speech model and press **Download** (one time, from Hugging Face).
2. Optionally set the **Spoken language**; by default Whisper works it out itself.
3. Play a video that has no captions. After about 3.5 s without a CC button (or 9 s without any captions),
   the extension listens to the video's sound (`video.captureStream()`), cuts it into sentences at pauses,
   turns each into text with OpenAI's Whisper on your computer, then translates and (with voice-over on) reads it.

Lines appear 1–3 seconds after they are spoken. Whisper runs on the graphics card (WebGPU) when the browser
offers it, otherwise on the processor (`listenDevice: 'wasm'` in settings forces the processor).
On the processor, measured in tests: the small model takes about 1 s per sentence, the medium model about 2 s.

## How it works

- `content/hook.js` runs in the page and reads the caption file that YouTube's own player
  downloads (`/api/timedtext`). Nothing is changed.
- `content/captions.js` turns caption fragments, including word-by-word auto-captions, into
  whole sentences. Sentences translate better than fragments.
- `content/content.js` translates in batches of up to 30 lines. It starts at the current
  playback position and works up to 10 minutes ahead. It then draws the subtitles inside the
  player, so they also work in fullscreen, and hides YouTube's own captions.
- If the caption file can't be read (live streams, for example), it falls back to **live mode**:
  it translates the captions YouTube is showing on screen as they change.
- `background.js` sends translation requests to Google Translate's free web endpoint, with a
  second Google host as fallback. It keeps a cache and runs the voice-over: system voices through
  `chrome.tts`, neural voices through a hidden offscreen page (`offscreen/`).
- `offscreen/piper-worker.js` is the Piper engine: the espeak-ng phonemizer plus ONNX Runtime,
  both WebAssembly, in `vendor/`. It is built from `tools/piper-engine` and runs on the CPU in a worker.

## Limits

- The video needs captions. Videos without any captions can't be translated.
- Translations come from Google Translate's unofficial free endpoint. Caption text is sent to
  Google. Heavy use can be rate-limited, in which case the extension retries with backoff.
- Voice-over needs a voice for the target language. Chrome includes Google voices for many
  languages, and the popup tells you if none is installed.

## Releasing to the Chrome Web Store

```
node tools/release.mjs patch          # tests -> version 1.0.1 -> zip -> git commit + tag v1.0.1
node tools/release.mjs minor --push   # same, 1.1.0, and push main + tag to GitHub
node tools/release.mjs --dry-run      # only run the checks and build the zip
node tools/screenshots.mjs            # regenerate store images in store-assets/
```

The zip lands in `dist/`. Upload it in the Chrome Web Store dashboard.

Listing text, permission justifications and the privacy answers are in
[STORE_LISTING.md](STORE_LISTING.md). The privacy policy is [PRIVACY.md](PRIVACY.md). Set the
donation and source links in `shared/config.js` (`LINKS`); the popup shows them once they're set.

## Support

The extension is free. If you like this extension and find it helpful, please consider
[donating on Ko-fi](https://ko-fi.com/philong11145) ☕ if you can. Thank you and enjoy!

## License

GPL-3.0 (see [LICENSE](LICENSE)). The bundled espeak-ng phonemizer is GPL-3.0, so the whole
extension is distributed under the GPL. Other components are listed in `vendor/LICENSES.md`.

## Tests

```
node --test test/captions.test.js test/config.test.js test/background.test.js test/listen.test.js
node tools/e2e-listen.mjs --fixture --model base --to vi [--voice on]
```

`background.test.js` makes real requests to Google Translate. `e2e-listen.mjs` loads the extension into
headless Chrome and runs Listen mode on `test/fixtures/speech.wav` in a page shaped like YouTube's player
(on CPU). Real YouTube stalls playback for automated browsers, so test it there by hand.

## Rebuilding the voice engine

The built files (`offscreen/piper-worker.js`, `vendor/`) are already included. To rebuild them:

```
cd tools/piper-engine
npm install
npm run build     # writes offscreen/piper-worker.js and vendor/
npm test          # downloads two small voices and synthesizes speech in Node
```

Listen mode's speech recognition is built the same way from `tools/whisper-engine`
(`npm install && npm run build`, writes `offscreen/whisper-worker.js` and `vendor/ort-webgpu/`).

`tools/piper-engine/harness.html` tests the built engine in a browser. Serve the extension
folder over http and open that page. Delete `tools/piper-engine/node_modules` afterwards to keep
the extension folder small. Licenses are listed in `vendor/LICENSES.md`.
