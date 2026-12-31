# 1-Tap iPhone Voice-to-Task (`josh-edge-hub`)

_Last updated: 2026-12-27 by an agent. Last checked: 2027-01-01 by Claude (partly: the shortcut on the phone)._

Use Apple Shortcuts to dictate a non-clinical operational or personal task straight to `POST https://edge.joshsimpson.me/api/voice-note`, where Cloudflare Workers AI transcribes the audio (`@cf/openai/whisper-large-v3-turbo`), checks it against the WA Health / clinical privacy policy, structures `{ title, body, priority }` (`@cf/ibm-granite/granite-4.0-h-micro`, deterministic fallback on timeout), and queues it into `inbox`.

> **Privacy hard line:** Never dictate patient identifiers, UMRNs, Medicare numbers, clinical notes, or WA Health mail. Any clinical/WA Health phrase is hard-blocked (`400 blocked_clinical_policy`) before task creation.

## Limits and error codes

- **Max audio size:** 8 MiB raw audio (`audio/*` binary or `application/octet-stream`), or ~10.7 MiB base64 JSON (`413 payload_too_large` above limit).
- **Rate limit (voice-only key):** 20 notes per hour (`429 rate_limited`).
- **ESTOP:** Returns `423` before any Workers AI call when global ESTOP is active or corrupt.
- **Timeout:** Whisper transcription times out cleanly after 25 seconds (`502 transcription_failed`).

## The voice-only key

> **Never put the hub's main key (`EDGE_HUB_TOKEN`) on the phone.** It also opens search, approvals and backups. If an older copy of this shortcut holds it, replace it with the voice-only key.

The phone's own key can only save a voice note (`POST /api/voice-note`). It can't read anything, reach any other route, or create a task for an agent — it always forces `target: "inbox"`, `priority: "normal"`, and `deliverAsync: false` regardless of query or body parameters — and it stops at 20 notes an hour.

1. Make a random key of 32 or more characters and keep it in 1Password as "Hub voice key (iPhone)".
2. Set the Worker secret `HUB_VOICE_KEYS` to `{"iphone":"<lowercase hex SHA-256 of the key>"}`, never the key itself.
3. If the phone is lost, remove `iphone` from `HUB_VOICE_KEYS`. Nothing else changes.

Until `HUB_VOICE_KEYS` is set, only the main key works.

## 4-Step Apple Shortcut Setup

1. **Record Audio**
   - Add action: **Record Audio** (`Quality: Normal`, `Start Recording: Immediately`, `Finish Recording: On Tap`).
2. **Base64 Encode**
   - Add action: **Base64 Encode** (`Input: Recorded Audio`, `Line Breaks: None`).
3. **Get Contents of URL** (`POST https://edge.joshsimpson.me/api/voice-note`)
   - Method: `POST`
   - Headers:
     - `Authorization`: `Bearer <voice-only key>` (see "The voice-only key" above, never the hub's main key)
     - `Content-Type`: `application/json`
   - Request Body (`JSON`):
     - `audio_base64`: `<Base64 Encoded>`
     - `target`: `inbox`
4. **Show Notification**
   - Add **Get Dictionary Value** for `structured.title` (or `id`) and show a confirmation notification (`Queued: <title>`).
