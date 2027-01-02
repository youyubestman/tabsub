# TabSub · Live bilingual captions for Chrome

**English** · [日本語](README.ja.md) · [简体中文](README.zh-CN.md)

Watch a lecture with captions in two languages, pause on a difficult sentence, then jump back to hear it again. TabSub listens to audio from the Chrome tab you select and keeps a searchable transcript beside the video.

**[Install TabSub from the Chrome Web Store](https://chromewebstore.google.com/detail/ommembfohldaejfkjjpmofkieamgcpbf?hl=en)** · [Download v1.3.5 ZIP](https://github.com/youyubestman/tabsub/raw/refs/heads/main/release/1.3.5/TabSub-1.3.5.zip) · [Privacy policy](https://tabsub-privacy.burlybrass512.chatgpt.site)

**Manual ZIP installation**

Unzip the download, open `chrome://extensions/`, enable **Developer mode**, choose **Load unpacked**, and select the folder containing `manifest.json`. Keep that folder in place.

![TabSub showing bilingual video captions and the searchable side panel](release/1.3.5/store/01-live.png)

## Try it on a video

The extension interface is currently in Chinese. The labels below match the controls you will see.

1. Pin TabSub to the toolbar. Open a video or podcast and click **TabSub** on that tab. Opening the panel alone does not start capture.
2. Select the spoken language and translation language. The default is US English → Simplified Chinese. For Chrome speech recognition, pick a specific source language and download any requested language packs.
3. Click **开始跟随** (Start following). If the player stays paused, press play on the page. Drag the captions to reposition them or double-click to reset.
4. Pause to stop recognition while keeping the current captions visible. Resume playback to reconnect. Click **停止跟随** (Stop following) to end the session and pause the player. When paused, choose **关闭自动恢复** to disarm automatic restart.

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
| Speech recognition | Chrome on-device by default, OpenAI Realtime or 千问AI |
| Translation | Chrome Translator by default, Gemini Nano, 千问AI, an OpenAI-compatible chat endpoint or no translation |
| Sentence analysis | Chrome LanguageModel where available, a configured API or automatic selection |

Chrome model availability varies by device and language. For local services, start Ollama at `http://127.0.0.1:11434/v1` and select an installed model. Leave the key blank for local services without authentication.

Cloud recognition sends audio to the chosen provider. Translation and analysis can send text and context. **Automatic analysis can reuse a configured cloud API even when speech recognition runs locally.** Select local engines for all three tasks to keep processing on-device. Providers may charge for requests.

By default, regular windows save finalized captions, translations, page titles, URLs and timing locally in IndexedDB. Raw audio is not archived. Incognito sessions skip transcript history. Turning off history stops future saves. Select a saved session and click **清空** to delete it. Vocabulary and API keys are stored separately in local extension storage.

## 千问AI speech recognition · local build 1.3.12

Load the project folder or [unzip the 1.3.12 test build](release/1.3.12/TabSub-1.3.12.zip). The 1.3.5 ZIP above predates 千问AI support. In Settings, select **千问AI** and choose **识别模式**.

| Mode | What happens |
| --- | --- |
| 极速模式 | Streams audio to `qwen-audio-4-asr-streaming` and shows interim captions. |
| 精准模式 | Sends WAV segments to `qwen-audio-4-asr` after a pause or at the length limit. |
| 实时同传模式 | One audio stream to `qwen3.8-livetranslate-flash-realtime` returns source captions and translated text. |

**[Live translation](https://platform.qianwenai.com/docs/developer-guides/speech/realtime-translation)** detects the source language automatically. Set the target on the captions tab. Both Chinese variants use `zh`. The selected region receives audio including silence and the target language, even when only originals are displayed. This mode uses the speech key and may incur charges. It disables the separate translator until you switch back.

**Local translation** — Under **双语实时翻译引擎**, select **Gemini Nano（本地翻译）**, then **下载并试译** to download and test or **本地试译** to test an installed model. Chrome checks the language pair and device. The [Prompt API](https://developer.chrome.com/docs/ai/prompt-api) processes captions and the previous line locally. Unsupported pairs do not fall back to a cloud translator. Recognition and study have independent privacy settings.

After upgrading, the former dual mode switches to **极速模式**. It streams audio once and skips the second WAV upload. The shared glossary and translation price settings have been removed.

Choose Beijing or Singapore in **千问AI地域**. Click **授权并应用地址** and enter a [千问AI](https://www.qianwenai.com/models/qwen-audio-4-asr-streaming?region=cn-beijing#api-reference) key for that region. Authorize again when switching to streaming. Keys from older Alibaba Cloud endpoints are not transferred.

### 千问AI translation and study

Choose **千问AI** separately under **双语实时翻译引擎** and **AI 词汇与语法分析**. Select Beijing or Singapore, click **授权并应用地址**, then enter a regional key in each section. Speech, translation and analysis keys are stored separately. Translation defaults to `qwen-flash` and can include interim captions. Analysis defaults to `qwen-plus` and sends the selected sentence, translation and nearby text when you click **分析**. Both use the [千问AI](https://platform.qianwenai.com/docs/api-reference/chat/openai-chat) and may incur charges. If the previous speech engine is unavailable after upgrading, select the source language again in Chrome on-device mode.

**Privacy.** Audio and language settings go to the selected 千问AI region. Fast mode streams audio including silence. Audio is not archived. The extension uses `declarativeNetRequestWithHostAccess` and the selected WebSocket host permission to add an authorization header only to its own handshake at the exact inference URL. The temporary rule is removed after the handshake.

## Development

Load the project root as an unpacked Manifest V3 extension. No build step is required. Run `npm test` with Node.js 22.13+ and see [AGENTS.md](AGENTS.md) for browser tests and packaging.
