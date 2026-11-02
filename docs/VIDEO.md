# Attached videos

A video the model attached (Exocortex `docs/video-attachments.md`) arrives as an
ordinary poster image with `video: VideoRef` set. The chat shows the poster with
its length; tapping opens the viewer, which plays it at once with sound. Swiping
to another page pauses it, closing stops it, leaving the app pauses it and coming
back resumes it. The native player controls give pause, scrub, 10 s skip and
fullscreen, which rotates to landscape though the app is portrait. A GIF loops.
Share and Save hand over the stored file (up to 128 MiB).

## Getting bytes to the player

The web view can't reach whale: everything goes through the SSH channels the shell
owns, so a `<video src>` has no URL to load. Nor can iOS decode WebM or MKV.

```
<video> ← ManagedMediaSource ← VideoStream (web/src/state/video-stream.ts)
   ↑ raw SSH channel per request, GET /v1/video/<id>/… on 127.0.0.1:46283
update server (server/src/video.ts) ← ffmpeg ← <dataDir>/attachments/<id>.<ext>
```

This needs no native support. `ManagedMediaSource` is what iPhones have (plain
`MediaSource` is absent).

## Whale

`server/src/video.ts` turns each video into 2-second fragmented MP4 segments
under `~/.local/share/exocortex-phone/video/<id>/`, starting on the first request.
Segments are served while ffmpeg writes them, so a long conversion plays as it goes.

- H.264 8-bit, upright, at most 1920 px and 3 Mb/s is copied. Everything else (WebM,
  HEVC, GIF, 4K, high bitrate, rotated) is re-encoded to 1280 px at 2 Mb/s, at nice 10.
  Measured on Nov 2 2026, whale's uplink gives about 4 Mb/s over SSH to the Mac.
- AAC-LC audio is copied; any other audio becomes AAC.
- The cache holds 8 GiB, least recently watched goes first. ffmpeg stops and its
  output goes when nobody has asked for two minutes.
- `EXO_PHONE_ATTACHMENTS_DIR` in the unit turns this on; without it the routes answer
  503. Ids are 64 hex digits, and only files with a video extension in that directory
  are served.

## The page

`VideoStream` appends the segments from the playhead up to 30 s ahead, and only 6 s
while the system says it wants no data (`streaming`). A seek fetches from the new
place, data over 30 s behind is removed, a full buffer makes room and retries, a
dropped link retries for a minute, and it jumps holes up to 1 s (a GIF's first frame
starts late, which would stall forever). Once the last segment is in, it calls
`endOfStream` so the video ends; a later seek into what was skipped reopens it.

WebKit keeps painting the `poster` over a playing media source video. `VideoPage`
drops the attribute at the first frame. `currentTime` advances either way, so check
this with a screenshot, not the clock.

`video playing` (time to first frame, bytes) and `video failed` go to `/v1/report`.

## Testing

Logic: `web/test/video-stream.test.ts`, `server/test/video.test.ts` (real ffmpeg).
Decoding and gestures need a real WKWebView, so use a simulator: build with
`web/dist` embedded and a `bundle.json` version above any release, so the updater
leaves it alone, and don't pass `CODE_SIGNING_ALLOWED=NO` (the keychain then fails).

## Not here

Sending a video from the phone. Exocortex's messages carry images only, and the TUI
can't either. Photos shows images only, and Files gives "unsupported".
