# Working on TabSub

This guide applies to the entire repository. TabSub is a Manifest V3 Chrome extension written in native JavaScript modules. Load the root directory directly in Chrome. Keep runtime code self-contained and compatible with the extension CSP.

## Find the owner of a change

| Area | Start here |
| --- | --- |
| Permissions, shortcuts, entry points | `manifest.json` |
| Capture session, tab authorization, message routing and worker recovery | `src/background/service-worker.js` |
| Player transitions and cached replay | `src/background/follow.js`, `src/content/playback.js` |
| Page overlay and fullscreen behavior | `src/content/overlay.js` |
| Audio routing, recognition lifecycle and metrics | `src/offscreen/offscreen.js`, `src/audio/pcm-worklet.js`, `src/offscreen/latency.js` |
| Provider implementations and translation queue | `src/offscreen/asr/`, `src/offscreen/translator/` |
| Panel, settings, models, transcript list and study tools | `src/sidepanel/` |
| Message names, defaults, persistence and exports | `src/shared/` |

## Before editing

- Inspect the working tree and read the affected modules and tests. Keep unrelated local changes intact.
- Trace a message through sender, receiver and UI state before changing its payload. Check both the suspended and active worker paths.
- Keep the English landing page, Japanese guide and Simplified Chinese guide aligned when installation, privacy or user-facing behavior changes. Use the actual UI labels.

## Behavior to preserve

- Capture requires user action. Hiding the overlay or closing the panel must leave the session running. Distinguish smart pause, explicit stop, shortcut stop and manual listening.
- Preserve tab audio playback. Stop sending audio and reconnecting during smart pause. Discard callbacks from superseded recognition sessions. Test pending translations and the final segment on stop.
- Match cached captions to the player, language settings and measured interval. Keep media positions separate from capture-relative export timestamps.
- Preserve sequence numbers when translations update finalized lines. The live window is bounded. Exports can merge persisted lines with that window.
- Keep forced on-device recognition local. Respect incognito and history settings. Avoid recording raw audio, credentials or real transcripts in logs, fixtures and screenshots. Keep keys scoped to their service and endpoint. Explain any new permission in the privacy documentation.

## Validate

1. Run `npm test` from the root using Node.js 22.13 or later. Add focused regressions to `tests/core.mjs` for behavioral changes.
2. For panel or playback changes run `npm run test:panel`. Desktop Chrome and a resolvable Playwright installation are required. If needed, run `npm install --no-save --package-lock=false playwright` locally. The test uses a temporary profile and mocked extension APIs.
3. For capture changes, load the unpacked root at `chrome://extensions/`. Try a test video with non-sensitive audio. Check start, pause, resume, seek, fullscreen, explicit stop, history and export. Verify the tab remains audible. Report which checks ran and which require real models or provider access.
4. For documentation changes check relative links, locale navigation, the store item ID and the version in download URLs.

## Package a release

Run `python3 scripts/package.py` only when building a release. It reads the version from `manifest.json` and rewrites the runtime ZIP and checksum under `release/<version>/`. Run `shasum -a 256 -c SHA256SUMS.txt` inside that directory. Review the ZIP contents, update all three download links and retain published versions. Keep store submission notes and credentials out of public commits.
