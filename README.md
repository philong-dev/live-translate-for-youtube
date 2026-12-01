# YouTube Live Translate

A Chrome extension that translates YouTube captions into any language while you watch.
It shows the original line and its translation together, or only the translation, and can
read the translation aloud as a voice-over.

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
| Turn on YouTube captions automatically | Presses CC for you on each video |
| Voice-over | Reads each translated line aloud and lowers the video's volume while it speaks. Speech speeds up for long lines, up to the *Max speed* you set. |
| Voice engine | **System voices** are Chrome's and Windows' own voices. **Neural · offline** voices are Piper voices that run on your computer's processor (see below). |

### Neural voices (Piper, offline)

1. In the popup, turn on **Voice-over** and pick **Neural · offline**.
2. Choose a voice. There are 190 voices across about 58 languages. Each voice is a one-time download of 30–140 MB from Hugging Face, saved inside the extension.
3. Some voices contain many **speakers**, for example *Libritts_r* (US English, 904 speakers), *Vctk* (UK English, 109), German *Mls* (236) and French *Mls* (125). Pick a speaker number, or press 🎲 **Random** to audition one.
4. Press **▶ Test** to hear it, and **Delete** to remove the download.

Speech is generated on the CPU, offline, and the next line is prepared while the current one plays. A neural voice that isn't downloaded yet falls back to the system voice.

### Different voice per person

Turn on **Different voice per person** under Voice-over.

- **Listening:** the extension listens to the video's own sound (`video.captureStream`), locally, with nothing uploaded. At the start of each caption line it takes about 1.2 s of audio and turns it into a voiceprint with a small speaker-recognition model (3D-Speaker CAM++). The model is a one-time 28 MB download and takes about 50 ms per clip on the CPU.
- **Who is speaking:** voiceprints that match, plus similar pitch, are treated as the same person. After each line, its full audio sharpens that person's voiceprint.
- **Choosing voices:** each person gets their own voice. With a multi-speaker neural voice (for example *Libritts_r*, 904 speakers), the extension picks the speaker whose pitch is closest to the person's, so deep voices get deep voices. With system voices it rotates through the installed voices.
- **The popup** lists the people found so far ("Person 2 · deep voice · 14 lines"). 🎲 **Other voice** gives someone a different voice.

How well it works:
- About 1.2 s of listening happens before each new line is spoken, and the speech speeds up to catch up.
- In tests, 2–4 clearly different voices were told apart reliably. Music, crowds, and people talking over each other confuse it.
- Recognised people are remembered while the video is open, so rewinding re-uses the right voices.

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

## Tests

```
node --test test/captions.test.js test/config.test.js test/background.test.js test/speakers.test.js
```

`background.test.js` makes real requests to Google Translate.

## Rebuilding the voice engine

The built files (`offscreen/piper-worker.js`, `vendor/`) are already included. To rebuild them:

```
cd tools/piper-engine
npm install
npm run build     # writes offscreen/piper-worker.js and vendor/
npm test          # downloads two small voices and synthesizes speech in Node
npm run test:speakers   # speaker voiceprints: synthetic conversation + real two-person recordings
```

`tools/piper-engine/harness.html` tests the built engine in a browser. Serve the extension
folder over http and open that page. Delete `tools/piper-engine/node_modules` afterwards to keep
the extension folder small. Licenses are listed in `vendor/LICENSES.md`. espeak-ng is GPL-3.0,
which is fine for personal use.
