# TabSub · Live bilingual captions for Chrome

**English** · [日本語](README.ja.md) · [简体中文](README.zh-CN.md)

Watch a lecture with captions in two languages, pause on a difficult sentence, then jump back to hear it again. TabSub listens to audio from the Chrome tab you select and keeps a searchable transcript beside the video.

**[Get TabSub on the Chrome Web Store ↗](https://chromewebstore.google.com/detail/ommembfohldaejfkjjpmofkieamgcpbf?hl=en)** · [Download v1.3.5 ZIP](https://github.com/youyubestman/tabsub/raw/refs/heads/main/release/1.3.5/TabSub-1.3.5.zip) · [Privacy policy](https://tabsub-privacy.burlybrass512.chatgpt.site)

If the store listing is unavailable, unzip the download, open `chrome://extensions/`, enable **Developer mode**, choose **Load unpacked**, and select the folder containing `manifest.json`. Keep that folder in place.

![TabSub showing bilingual video captions and the searchable side panel](release/1.3.5/store/01-live.png)

## Try it on a video

The extension interface is currently in Chinese. The labels below match the controls you will see.

1. Pin TabSub to the toolbar. Open a video or podcast and click **TabSub** on that tab. Opening the panel alone does not start capture.
2. Select the spoken language and translation language. The default is US English → Simplified Chinese. For Chrome speech recognition, pick a specific source language and download any requested language packs.
3. Click **开始跟随** (Start following). If the player stays paused, press play on the page. Drag the captions to reposition them or double-click to reset.
4. Pause to stop recognition and resume playback to reconnect. Click **停止跟随** (Stop following) to end the session and pause the player. When paused, choose **关闭自动恢复** to disarm automatic restart.

| Shortcut | Action |
| --- | --- |
| `Alt + Shift + S` | Start or stop capture without controlling playback |
| `Alt + Shift + C` | Show or hide the overlay |

Closing the panel or hiding captions leaves capture active. While paused, Chrome may still show its capture indicator. Use the stop control to release the tab. For meetings or players that cannot be detected, choose continuous manual listening and stop it explicitly.

## Study and export

![Sentence analysis with vocabulary and grammar notes](release/1.3.5/store/02-study.png)

- Search the transcript and click a blue timestamp to revisit a line. Seeking can reuse captions from the latest 2,000 lines when the media, language settings and measured interval match.
- Click **分析** to pause by default and explore vocabulary and grammar in context. For Japanese, N5–N1 labels are model estimates. Save words with **收藏** and import the two-column UTF-8 TSV into Anki.
- Export bilingual SRT, TXT or Markdown. SRT starts at capture time. Pauses, seeking and speed changes can shift captions relative to the video. Adjust the offset by up to ±10 seconds.

## Choose how audio and text are processed

| Task | Options |
| --- | --- |
| Speech recognition | Chrome on-device by default, OpenAI Realtime, Deepgram or a Whisper-compatible server |
| Translation | Chrome on-device by default, an OpenAI-compatible chat endpoint or no translation |
| Sentence analysis | Chrome LanguageModel where available, a configured API or automatic selection |

Chrome model availability varies by device and language. For local services, start a compatible Whisper server at `http://127.0.0.1:8000/v1` or Ollama at `http://127.0.0.1:11434/v1` and select an installed model. Leave the key blank for local services without authentication.

Cloud recognition sends audio to the chosen provider. Translation and analysis can send text and context. **Automatic analysis can reuse a configured cloud API even when speech recognition runs locally.** Select local engines for all three tasks to keep processing on-device. Providers may charge for requests.

By default, regular windows save finalized captions, translations, page titles, URLs and timing locally in IndexedDB. Raw audio is not archived. Incognito sessions skip transcript history. Turning off history stops future saves. Select a saved session and click **清空** to delete it. Vocabulary and API keys are stored separately in local extension storage.

## Development

Load the project root as an unpacked Manifest V3 extension. No build step is required. Run `npm test` with Node.js 22.13+ and see [AGENTS.md](AGENTS.md) for browser tests and packaging.
