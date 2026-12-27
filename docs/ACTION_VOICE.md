# Action Button voice messages

Press and hold the Action Button: recording starts, phone locked or not, without
opening the app, with a Live Activity showing it. iOS has no release event, so
the next press stops it (so does the Live Activity's stop button, the 5-minute
limit, or a system interruption). The recording then reaches the target
conversation with no further taps, as an owner message starting with
`[Action Button voice message]` (`[Action Button voice message, recorded <when>]`
when it arrives more than two minutes late). A message recorded with the phone
locked is treated the same as any other (owner decision, Nov 1 2026).

`voice_stopped` reports what ended it: `press`, `stop button`, `limit` or
`interruption`.

## Why whale does the work

After the microphone stops, iOS gives a background app about 30 seconds.
Transcribing takes a provider call and the reply needs a live connection, so the
phone does not do it. It uploads the finished WAV once to the update server over
the pinned SSH connection, and whale owns everything after that.

```
Action Button → ToggleVoiceMessageIntent (app process, no UI)
  ActionVoice: Live Activity + AudioRecorder → ActionVoice/<id>.wav
stop → beginBackgroundTask → PUT /v1/voice/<id> (127.0.0.1:46283 over SSH)
whale: server/src/voice.ts, durable before it answers
  transcribe_audio → queue_message { queueId: action-voice-<id>, timing: next-turn }
phone: GET /v1/voice/<id> until delivered → deletes its copy
```

`queue_message` with no `delegation` is an owner message. An idle conversation
starts a turn from the queue, a busy one takes it at its next tool boundary, and
the daemon deduplicates by `queueId` against its queue and its history, so a retry
after a lost acknowledgement cannot send twice. The target conversation is
`EXO_PHONE_VOICE_CONV` in the unit file; without it the routes answer 503 and the
phone keeps its recording.

## Never losing a recording

- The phone deletes its copy automatically only when whale answers `delivered`,
  which means a non-empty transcript went out (PAR-248).
- `PUT` is idempotent by recording id; a retry of something whale holds changes
  nothing. `retry=1` restarts a stopped recording. If transcription succeeded but
  queue delivery failed, retry reuses the transcript and the original recording time.
- `no_speech`, `too_short` and `failed` stop and wait for the owner: a notification,
  then Retry or Discard in Settings → Local storage (`actionVoice.*`).
- Discard removes the local copy. When SSH is connected the phone also requests
  deletion from whale. If whale receives that request it cancels further work and
  removes the audio and transcript. Like delivered receipts, discarded ids and
  their dates are pruned on startup after 30 days. A late `PUT` for one of these
  ids returns 410, even with `retry=1`. This cannot withdraw a message already
  handed to the daemon.
- Whale retries transcription and queue errors with a backoff (5 s up to 1 h) for
  seven days, and after five tries tells the target conversation once, tagged
  automated. It keeps the transcript between a good transcription and a confirmed
  queue so a retry doesn't pay twice, and drops audio and transcript once delivered.
- A recording cut off by a crash has placeholder WAV sizes. `VoiceSpool` repairs
  the header on the next list. Nothing unreadable is removed: before the first
  unlock every file reads as an error. A missing sidecar allows crash recovery.
  An existing unreadable sidecar waits for access. Malformed status or an id
  mismatch preserves the files and requires explicit Retry or Discard.
- If local removal fails, the recording stays out of delivery. An empty local
  `.discard` or `.cleanup` marker remembers a requested discard or a confirmed
  delivery respectively. If the directory will not accept a marker, the app holds
  the recording in memory and tries to save the marker again on list. Termination
  before storage recovers can lose that hold.

## Retrying with no network

The recording waits in the spool. Delivery runs on stop, when SSH connects, on
foreground, on the next press, and from `BGProcessingTask` /
`BGAppRefreshTask`, which iOS runs when it chooses. If the window ends with the
recording still on the phone, the Live Activity says Saved and a notification says
it isn't sent yet.

SSH needs no unlocked phone: the device key is
`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` and the spool's files are
`completeUntilFirstUserAuthentication`. Before the first unlock after a reboot
neither is readable, so nothing works until then.

## Starting from the background

`ToggleVoiceMessageIntent` is `AudioRecordingIntent` and `LiveActivityIntent`, in
the app and the widget extension so the control can name it; it runs in the app's
process. Apple documents `LiveActivityIntent` as starting a Live Activity without
opening the app, and `AudioRecordingIntent` as requiring one for as long as it
records. The `audio` background mode keeps the process running while it records.

iOS refuses a session that would interrupt other audio from the background, and
`.record` always would ("Session activation failed", first seen on the iPhone 17e,
Nov 1 2026). So a refused `.record` is retried as `.playAndRecord` with
`.mixWithOthers`; music keeps playing under such a recording. `voice_started`
reports which one worked and the code iOS gave.

If iOS refuses the microphone in the background anyway, the intent falls back to
`continueInForeground` (iOS 26+), recording starts with the app open, and it keeps
going when he leaves. Every start reports `voice_started` or `voice_start_failed`
to `/v1/report` with the app state, whether protected data was available and what
happened to the Live Activity, so it can be read with `publish --status` without
touching the phone.

## Binding the button

Settings → Action Button → Controls → Exocortex → Voice to Paramount. The same
intent is also an App Shortcut ("Voice to Paramount") under Shortcut, if the
control behaves differently.
