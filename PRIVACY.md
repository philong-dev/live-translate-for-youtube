# Privacy Policy — Live Translate for YouTube

_Last updated: 12 December 2026 (version 1.2.0)_

Live Translate for YouTube is a free, open-source browser extension. It has no accounts, no analytics,
no tracking and no advertising. The developer runs no servers and receives no data from you.

## What the extension does with data

| Data | Where it goes | Why |
| --- | --- | --- |
| **Caption text** of the YouTube video you are watching | Sent to **Google Translate** (`translate.googleapis.com`, or `clients5.google.com` as a fallback) | To translate the subtitles. Only the caption text and the chosen language are sent. Google's [Privacy Policy](https://policies.google.com/privacy) applies to those requests. |
| **Neural voice files** (optional) | Downloaded from **Hugging Face** (`huggingface.co`), saved inside the extension on your computer | Only when you click *Download* for a voice. Speech is then generated **on your computer**, offline. |
| **The video's sound** (optional, Listen mode) | Processed **on your computer** by the speech model; never recorded to disk or sent anywhere | Only with Listen mode on, for videos without captions. The recognised text is then translated like captions (see above). |
| **The video's picture** (optional, hard-coded subtitles) | The bottom part of the frame is read **on your computer** by the subtitle reader; never saved or sent anywhere | Only with *Hard-coded / burned-in subtitles* on. The subtitle text it finds is then translated like captions. |
| **Subtitle reader files** (optional) | Downloaded from **Hugging Face** (`huggingface.co`), kept in the extension's browser cache | Only when you click *Download* under *Hard-coded / burned-in subtitles*. |
| **Speech model files** (optional, Listen mode) | Downloaded from **Hugging Face** (`huggingface.co`), kept in the extension's browser cache | Only when you click *Download* in Listen mode. |
| **Translated text read aloud with Google's online voice** (optional) | Sent to **Google Translate's speech service** (`translate.googleapis.com`) | Only with voice-over on, for languages that have no voice in your browser, or when you pick "Google voice". Only the text and the language are sent. |
| **Translated text read aloud with system voices** (optional) | Your browser's speech engine (`chrome.tts`) | Some voices built into Chrome (for example "Google US English") are online voices, so the browser sends the text to Google to speak it. Voices marked "on this PC" and neural voices work offline. |
| **Your settings** (language, text size, font, voice choices) | `chrome.storage.sync` | Saved by Chrome. They sync to your other computers only if you use Chrome Sync. |

The extension reads YouTube pages only to find the captions and the video player. It does not collect
your browsing history, video history, personal information, or anything you type.

## What the extension never does

- Sell, share or transfer your data to anyone.
- Use your data for advertising, credit checks or anything unrelated to translating captions.
- Send data to the developer.

## Removing your data

Uninstalling the extension deletes its settings and any downloaded voices. You can also delete single
voices in the popup with the *Delete* button.

## Changes and contact

Changes to this policy will be published with new versions of the extension. Questions or problems:
open an issue at https://github.com/philong-dev/live-translate-for-youtube/issues
