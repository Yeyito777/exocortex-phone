# Parity status: media (§11 attachments, voice and media; §12 queue, stop, rewind, replay and compaction)

Branch `feat/media`. Evidence:
- **Unit tests**: `test/media.test.ts` (FakeBridge plus the scripted daemon).
- **e2e**: `e2e/media.ts` runs in Playwright WebKit (iPhone 13) against the real daemon through the dev bridge.
  - The default run makes no daemon mutations.
  - `--transcribe` makes one real `transcribe_audio` call.
  - `--live` uses one Haiku chat in `phone-app-test`.
- **Screenshots**: `.artifacts/media/` (whale, cerberus and tonikawa).

| ID | Status | Evidence / notes |
|---|---|---|
| PAR-237 | done | "+" opens a native-style action sheet titled "Add attachment or voice": Photo library, Take photo, Browse files, Paste image, Record voice. Sheets never overflow the keyboard. If the device has no camera, the shell rejects with `unavailable` and the user sees "No camera is available on this device." e2e: attachments. |
| PAR-238 | done | Limit is 6 items. The menu shows the cap message and disables imports at the cap; a racing import shows "You can attach up to 6 items…". Names are "Photo N", "Camera photo.jpg/png" and "Pasted image N". unit: "+ menu imports…"; e2e: attachments. |
| PAR-239 | done | The shell normalises images; the web side validates the type (png/jpeg/gif/webp) and size, and sends `images` on send_message, queue_message and initialMessage. e2e live: a chat is created with 2 photos and the re-send after rewind carries 2 images. |
| PAR-240 | done | `maxTextChars: 120000`. Text is clipped at 120k and flagged truncated. Undecoded text-like files are decoded UTF-8 → UTF-16 → Latin-1. The `<exocortex_file …>` envelope is byte-for-byte the old app's. All old-app error messages are used. unit: envelope + validation; e2e: document errors. |
| PAR-241 | done | Tray inside the island: 43pt chips, 33pt thumbnail or icon, name (max 118), size, "truncated" warning, 18pt ✕ ("Remove <name>") with a 44pt hit area, and a "Preparing…" chip. Hidden while recording. Persisted per draft (`attachments/<id>`). |
| PAR-242 | done | "Paste image" (`media.clipboardImage`) is in the "+" menu. Editor paste turns image files into attachments; an image-only clipboard falls back to the shell. |
| PAR-243 | done | Mic (idle trailing) or "Record voice" dismisses the keyboard, asks permission, then shows the 48pt strip: ✕, red dot + m:ss, waveform, pause, accent ✓ ("Finish recording and transcribe"). The editor stays mounted (hidden). |
| PAR-244 | done | Waveform comes from `audio.level` (already smoothed natively): 2pt bars, 3pt gaps, 2+level×28, accent 85%/20%. Paused shows "Paused · m:ss" with resume and "Transcribe saved recording"; also "Microphone…" and "Transcribing…" spinners, with ✕ becoming "Cancel transcription". 0.2s cross-fade, none with Reduce Motion. There is no native pause, so pause stops the segment and resume starts a new one; segments are joined into one WAV (`util/wav.ts`). |
| PAR-245 | done | The shell keeps the screen awake while recording (`Shell.applyIdleTimer` ORs the recording flag with the web flag, so the previous state is restored automatically). The web side does not touch the idle timer. |
| PAR-246 | done | 5-minute total across segments: stop, keep, show the old message. The native 30-minute `limit` interruption is also handled. |
| PAR-247 | done | `transcribe_audio {audioBase64, mimeType: Recording.mimeType (audio/wav)}` → `transcription_result`, 90s timeout with the old message. Text is trimmed and inserted with a space, and the editor refocuses. The daemon reports silence as an error ("…returned an empty result"), which maps to "No speech was detected…". e2e `--transcribe`: real call, draft became "Note: Hello from the phone test." |
| PAR-248 | done | Deleted only after a non-empty transcript or explicit ✕/Discard. It is kept on too short (<150ms of PCM, never uploaded), no speech, errors, `audio.interrupted`, backgrounding, page/chat exit and reload. Cancelling a running transcription keeps the audio. unit + e2e. |
| PAR-249 | done | `voice/<draftId>` is cross-checked with `audio.list` on launch. The bar reads "A saved voice recording is available to retry." with Retry voice / Discard recording. A new recording is blocked with the old message. unit: relaunch; e2e: reload then Retry. |
| PAR-250 | done | Every attempt has an id. A late result after cancel or a newer attempt is dropped, and results always go to the originating draft. unit tests cover both. |
| PAR-251 | no | P2 pending-voice send placeholder, not done. Submit is disabled while transcribing. |
| PAR-252 | done | Full-screen viewer: swipe pager with an "n/N" counter, pinch 1–6×, pan, double-tap 2.5×, swipe down to close, "Decoding image…", "Image unavailable / The image bytes are missing or could not be decoded." with Retry, Share (`share.present`) and Save (`media.save`). e2e live: 1/2 → 2/2 and save. Pinch was not exercised in automation (desktop WebKit has no multi-touch). |
| PAR-253 | done | `get_image`: at most 3 in flight; retry backoff 250ms → 4s; bounded LRU (existing). |
| PAR-254 | done | Save from the viewer via `media.save`. |
| PAR-255 | done | Images without bytes or an id render an "N image attachment(s)" block. Rewind refuses them (PAR-266). |
| PAR-256 | done | Optimistic shadow with spinner. Settles on `ack` or on a `queue_updated` containing the id or listing it in `settledQueueIds`. 20s timeout; failure restores the text and attachments. unit + e2e live. |
| PAR-257 | done | `App.submit` re-checks streaming when the "Deliver message" choice is confirmed and sends directly if the turn ended (seen live when Haiku finished early). |
| PAR-258 | done | `queue_updated` is authoritative plus unsettled shadows. Rows show timing, images, wait target, command and automation (no edit). Daemon FIFO order is kept within groups, so reordering is visible. |
| PAR-259 | done | Remove keeps the row ("Removing…") until the ack; a rejection keeps it with the error in the caption. unit + e2e. |
| PAR-260 | done | Queue editor: text, Next turn / Message end, and images (removable; `update_queued_message` carries `images`). Unavailable for optimistic and automated entries. Move earlier/later goes through `move_queued_message`. A delivered entry shows a friendly note. e2e live. |
| PAR-261 | done | "Edit in composer" unqueues, then restores the text, documents and images (restoreRejected semantics). unit + e2e. |
| PAR-262 | done | `/queue [duration\|chat\|📁 folder] text`: the duration wins; chats are matched newest first. Also `/queue … /replay\|/compact`, `/replay /queue …`, a draft-to-new-conversation target with captured settings, and "Nothing to queue." unit. feat/composer also handles inline `/queue`; mine wins (theirs is registered as a fallback). |
| PAR-263 | done | Toast plus a coloured notice row in the conversation. unit. |
| PAR-264 | done | `abort {expectedStartedAt}`. Resolves on ack, `message_complete` or `streaming_stopped`. 12s timeout, `waitForReady: false`. A second press gives "Exocortex is already stopping this response." Stop shows a spinner. unit + e2e live. |
| PAR-265 | done | "Move tool to background" (`background_tool`) is in the chat menu while a tool call is running. |
| PAR-266 | done | Requires a fingerprint plus a canonical row, editable checkpoint, image bytes present, and no streaming or syncing. Reasons appear in the long-press menu. unit. |
| PAR-267 | done | "Edit sent message" sheet with the explainer and "N image(s)/file(s) will be restored". Documents come back as attachments, not envelope text. Text and attachments are written with a direct `storage.setMany` before `unwind_conversation {operationId, userMessageIndex, targetFingerprint, expectedStartedAt}`; if storage fails, nothing is unwound. The sheet can't be dismissed while busy. While pending, stream/history events are dropped and submit is refused with the old message. unit + e2e live: first message with 2 photos + doc rewound and re-sent with its images. |
| PAR-268 | done | Chat menu "Edit…": queued items (newest first), then the last 12 sent messages, then instructions. Instructions appear only if a `/instructions` command is registered, and only when the draft is empty. |
| PAR-269 | done | `conversation_unwound.contextTokens` is applied by the reducer. |
| PAR-270 | done | `/replay`: local live tail, accepted by `streaming_started` with our startedAt, plus the three guards. e2e live. |
| PAR-271 | done | `/compact`: local tail plus `compactionStartedAt` ("Compacting context…"), divider on completion. e2e live. |
| PAR-272 | done | `/trim <mode> <n>` → `trim_conversation`; with no arguments it opens a help sheet with current/max context and the Anthropic note. |
| PAR-273 | no | P2 (auto next-turn during a Chrono sleep) belongs to the composer's queue menu. |
| PAR-274 | no | P2 branching (clone, then rewind the clone) is not done. |

## Merge notes

- **Composer (feat/composer).** Their `registerComposerExtension` matches `MEDIA_COMPOSER_EXTENSION` in `src/ui/media/extension.tsx`.
  - After merging, replace my hook-ins in `Composer.tsx` (ComposerNotice, AttachmentTray, VoiceStrip, AttachButton, MicButton, paste, `useTranscriptFocus`, `hasContent`) with `registerComposerExtension(MEDIA_COMPOSER_EXTENSION)`.
  - Their `opts.deliver` seam corresponds to my attachment branch in `App.submit`: `resolveText` + `toImageAttachments` + budget check, and `restoreDraft` on failure.
- **Shared-hub edits** (small and additive):
  - `state/app.ts`: stores, events, submit/abort/unqueue, isIdle, queue_notice.
  - `state/sidebar.ts`: `isOptimisticQueued`.
  - `state/transcript/reducer.ts`: `local_turn_start/failed`.
  - `state/drafts.ts`: exports `storageId`.
  - `state/images.ts`: limiter and backoff.
  - UI: `ui/overlay/overlay.tsx` (`canClose`), `ui/chat/{Composer,Transcript,messages,ChatScreen,blocks}.tsx`, `ui/Root.tsx` (ImageViewerHost).
- **Native**: no additions needed.
  - Pause/resume is done in the web layer by joining WAV segments.
  - A native `audio.pause`/`audio.resume` would avoid the segment join, but nothing requires it.
