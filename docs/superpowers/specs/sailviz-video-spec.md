# SailViz — Practice Video & Shared Practice Page Spec (v1)

> **Role for the conductor:** You are building the "one-tap video + shared practice page" feature across **sailviz** (Node.js server on Fly.io) and **sailviz-field** (Flutter app).
> **Before starting:** check this spec against the current `develop` / `main` of both repos. It was written from a design chat on 2026-12-16 and may assume state that has since changed. Renumber task IDs to match backlog.md conventions.

---

## 1. Context

**Today's pain:** GPS is recorded in a separate logger app → several taps to export → the file is sent to another member → that person uploads it to the website. Videos are handled separately. The **practice meeting right after practice** (reviewing video, giving each other feedback, and asking who was fastest and why) can't use any of this in time.

**Goal:** from the end of practice to the whole team watching every boat's track and video on their own phones, with **one tap per person**.

**Already designed or decided (do not redesign):**
- Practice data is grouped by **org × date** (one practice day overlays all boats).
- Practice visibility settings: private / org / public. Races are always public.
- GPS auto-upload on Stop (crew, boat number and CSV, uploaded in chunks).
- Voice reflection: each person speaks into their own phone → transcript → structured fields fill that person's reflection. Manual entries are never overwritten.
- Server: Node.js with no external dependencies, `node:sqlite`, JWT auth, Fly.io.
- **No paid or licensed libraries. Near-zero budget.**

**New decision (2026-12-16): the safety boat records GPS too.**
- Videos are filmed from the safety boat. Because its track is recorded, the server can work out **which sailing boat each video is filming** from the distance between the safety boat and every sailing boat during the clip.
- Current bug this fixes: the video icon is attached to a random boat.

**Measured load (from the team):**
- 20–30 videos per practice day, 2–3 min each, shot on iPhone 17 at 1080p → **40–90 min/day**.
- Original ≈ 60 MB/min (HEVC) → 2.4–5.4 GB/day. At 720p H.264 (~2.5 Mbps) ≈ 20 MB/min → **0.8–1.8 GB/day**.
- The club Google Drive (school account) has no practical storage limit; about 200 GB is stored there already.

---

## 2. Architecture

```
iPhone (sailviz-field)
  ├─ Stop ─────────────► sailviz server ─► SQLite (GPS, sessions)
  └─ 1 tap: transcode 720p ─► R2 (direct, presigned multipart)   ← HOT, ~24 h
                                   │
           meeting: phones stream R2 via presigned GET (free egress)
                                   │
  nightly job (server): R2 ──copy──► Club Google Drive            ← ARCHIVE, permanent
                         └─ delete from R2 only after Drive copy is confirmed
  later: phones stream archived video via server proxy (Drive alt=media + Range)
```

**Storage choice and reasons**
- **Hot tier: Cloudflare R2.** Free egress, so 15 phones streaming costs nothing. The free tier is 10 GB-month, averaged over daily peaks, so 5.4 GB held for one day is a small fraction of it.
- **Archive: the club's Google Drive,** through one club Google account (OAuth refresh token kept as a Fly secret). Members never sign in to Google.
- **Not YouTube:** uploads through the API from an unaudited project are locked to private.
- **Not Drive for the meeting:** Drive's embedded player has no supported seek API, and streaming everything through the Fly server would cost bandwidth.

---

## 3. Tasks

### Server (sailviz)

**V-S1 — Video data model**
- `videos` table: id, org_id, practice_date, uploader_user_id, recorded_at (UTC, from the video's creation date), duration_s, size_bytes, storage (`r2` | `drive`), r2_key, drive_file_id, status (`uploading` | `ready` | `archived` | `failed`), created_at, archived_at, r2_deleted_at, visibility, **filmed_from_session_id** (the safety boat's GPS session), **target_session_id** (the boat being filmed), **target_confidence** (`high` | `low` | `none`), **target_source** (`auto` | `manual`), **also_in_shot** (other session IDs within range).
- GPS sessions get a **boat role**: `sailing` | `safety`. The safety boat has no crew or sail number requirement.
- Default visibility: **org**. (See HUMAN gate V-H4.)
- Acceptance: migration plus tests. The rule against re-running the existing import script still applies.

**V-S2 — R2 presigned multipart upload API**
- `POST /api/videos` → creates the row and returns the upload ID plus presigned part URLs (parts ≥ 5 MB).
- `POST /api/videos/:id/complete` → completes the multipart upload and sets status to `ready`.
- Sign requests with AWS SigV4 using `node:crypto` (**no SDK dependency**).
- Auth: JWT. Only members of the org can create videos.
- Acceptance: unit tests for the SigV4 signer against AWS's published test vectors; an interrupted upload can resume.

**V-S3 — Stream URL API**
- `GET /api/videos/:id/stream` → `ready`: presigned R2 GET URL (short expiry, e.g. 2 h). `archived`: a server proxy URL.
- Proxy: pass `Range` through to Drive `files.get?alt=media` and return 206 responses.
- Enforce visibility on every request.

**V-S4 — Practice day video list**
- `GET /api/practices/:org/:date/videos` → videos sorted by `recorded_at`, each with start/end times, so the client can find which video covers a given moment.
- `GET /api/practices/:org/:date/window` → earliest Start to latest Stop of that day's GPS sessions (used by the app to find the right videos on the phone).

**V-S5 — Nightly archive job**
- For each `ready` video older than about 3 h (after the meeting): stream it from R2 to Drive with a resumable upload → save `drive_file_id` → set status to `archived`.
- Delete from R2 **only after** the Drive copy is confirmed (sizes match). Then set `r2_deleted_at`.
- Folder layout in Drive: `SailViz/{org}/{YYYY-MM-DD}/`.
- On failure: retry next night. Never delete the R2 copy.
- Backstop: an R2 lifecycle rule deletes objects after **7 days**. This is only a safety net; normal deletion happens at about 24 h.
- Acceptance: tests with fake R2 and Drive clients covering success, a Drive failure (R2 copy kept), and a mismatched size (R2 copy kept).

**V-S6 — Speed ranking for a practice day**
- Per boat: top speed (10 s rolling average, to ignore GPS spikes), average speed while sailing (exclude speeds under 1 kn), distance sailed.
- Returns ranked rows plus the time of each boat's fastest stretch, which the client uses for tap-to-jump.

**V-S7 — Work out which boat a video is filming**
- Input: the video's time range (recorded_at → +duration), the safety boat's track, and every `sailing` track that day.
- Find the safety boat track: the uploader's own `safety` session covering the clip; if none, that day's org `safety` session covering the clip.
- For each second of the clip, compute the distance from the safety boat to each sailing boat (interpolate the GPS points to the same second). Take each boat's **median** distance over the clip, so a moment when another boat passes close doesn't decide it.
- Target = the boat with the smallest median.
  - `high` confidence if the second-nearest boat's median is at least 1.5× farther **and** at least 15 m farther.
  - Otherwise `low`, and the boats within that margin go in `also_in_shot`.
  - `none` if there's no safety track for the clip, or the nearest boat is farther than 300 m.
- Run on upload complete, and again whenever a GPS session for that day is added or changes. Never overwrite a `manual` choice.
- `PATCH /api/videos/:id/target` lets an org member correct the target (sets `target_source = manual`).
- Thresholds (1.5×, 15 m, 300 m) are config values; tune them after the first real practices.
- Acceptance: tests with synthetic tracks covering a clear target, two boats side by side (`low`, both listed), the boat changing partway through a clip (the median picks the one filmed longest), no safety track (`none`), and a manual choice surviving a re-run.

### App (sailviz-field)

**V-F0 — Safety boat recording mode**
- On Start, choose **Sailing boat** or **Safety boat**. Safety boat mode skips crew and sail number entry.
- Same Stop → automatic upload as sailing boats.
- The phone that films should ideally run Safety boat mode, but it doesn't have to; V-S7 can use another phone's safety boat track for that day.

**V-F1 — Find today's videos on the phone**
- Read the photo library (with permission) for videos whose creation date falls in the practice window from V-S4, or today's videos not yet uploaded if no window exists. The person filming may not have recorded GPS.
- Show one card: **"Upload 12 videos from today's practice"** → one tap.

**V-F2 — Convert and upload**
- iOS: `AVAssetExportSession` with the 1280×720 preset (H.264) and `shouldOptimizeForNetworkUse = true`, so the MP4 can start streaming before it fully downloads. Use a platform channel; no paid package.
- Upload with a **background URLSession** so it keeps going when the phone is locked. Use presigned part URLs from V-S2, and resume after a network drop.
- Show progress per video and overall. Notify when everything is uploaded.
- Android: later (all filming is on iPhone for now).

**V-F3 — Shared practice page**
- Map with every visible boat's track for that org × date, plus a timeline slider.
- Video player synced to the timeline: moving the slider seeks the video that covers that time, and playing the video moves the boats.
- Time offset: start with `recorded_at`. Add a manual ±seconds nudge per video, and reuse the website's existing sync method if one exists.
- Speed ranking panel (V-S6). Tapping a boat's fastest stretch jumps the map and the video there.
- Side-by-side comparison of two boats.
- **Video icons:** put each video's icon on its **target boat's track** at the clip's time. `low` → icon on the most likely boat with a "?"; tapping it lets the user pick from the nearby boats in `also_in_shot`. `none` → icon on the safety boat's track; tapping it asks which boat.
- Show the safety boat's track in a distinct, muted style, and leave it out of the speed ranking.
- Filtering by boat: selecting a boat shows only the videos filming that boat, in time order.

### Website (sailviz)

**V-W1 — Fix video icon placement on the web dashboard**
- Replace the current behaviour (icon on a random boat) with V-S7's target, using the same `high` / `low` / `none` display rules as V-F3.
- Older videos with no safety track stay `none` until someone sets them by hand.

**V-F4 — Voice summary entry on the shared page**
- A button on the shared page opens the existing voice reflection flow for the current user and practice day. No new pipeline.

**V-F5 — Archive browser**
- List past practice days → the same shared page, streaming archived videos through V-S3.

### HUMAN gates (the owner decides or does these)

| ID | What | Why it needs a human |
|---|---|---|
| V-H1 | Create the Cloudflare account and R2 bucket, set the 7-day lifecycle rule, store the keys as Fly secrets | Account signup (may ask for a card even on the free tier) |
| V-H2 | Connect the club Google account (OAuth consent) and store the refresh token as a Fly secret | Sign-in and consent |
| V-H3 | Approve the photo-library dependency (e.g. `photo_manager`) after a license check | Dependency rule: no paid licenses |
| V-H4 | Confirm who can see videos: org only, or does it follow each practice's visibility setting? Can guests see them? | Privacy: videos show members |
| V-H5 | Check Fly.io's outbound data price for the nightly copy and for archive streaming | Cost |
| V-H6 | Field test: 15 phones streaming during a real meeting at the harbour | Only possible on site |

---

## 4. Example: one practice day

1. 13:00–16:00 practice. Each sailor's app records GPS in Sailing boat mode. The member on the safety boat starts Safety boat mode and films 25 clips on the same iPhone.
2. 16:05 on shore: sailors press **Stop** → the GPS logs upload automatically.
3. The filming member opens the app → **"Upload 25 videos from today's practice"** → tap → about 1.5 GB converted and uploaded in the background (roughly 10 min at about 20 Mbps).
4. As each clip finishes uploading, the server compares the safety boat's track with every boat. Clip 7 was filmed about 20 m from boat 3 with everyone else more than 100 m away, so its icon goes on boat 3 (`high`). Clip 12 was filmed while boats 2 and 5 sailed side by side, so it gets a "?" listing both.
5. 16:30 meeting: everyone opens the shared page for today. The speed ranking shows boat 3 was fastest upwind; tap → map and boat 3's video jump to that leg. Someone taps the "?" on clip 12 and picks boat 5. Members record voice summaries.
6. That night, the server copies all 25 videos to Drive under `SailViz/shibaura/2026-12-20/` and deletes them from R2 once the copies are confirmed.
7. Three weeks later, a first-year opens that practice from the archive, selects boat 3, and watches only boat 3's clips in the same synced view.

---

## 5. Critical constraints (repeat)

- **One tap per person** for GPS and for videos. No manual file sending.
- **Everyone can stream on their own phone during the few hours after practice.**
- **Never delete the R2 copy before the Drive copy is confirmed.**
- **No paid or licensed libraries. Stay on free tiers** (R2 10 GB-month; school Drive).
- Server stays **dependency-free** (SigV4 and Google OAuth implemented with `node:crypto`).
- Videos are **org-only by default** until V-H4 is decided.
- Convert to **720p H.264 with fast-start** before upload.
- **Each video's icon goes on the boat it's filming,** worked out from the safety boat's GPS. Never on a random boat. A manual correction is never overwritten.

## 6. Out of v1

- Android video conversion.
- Using the camera's direction (which way the phone was pointing) to help decide between two boats close together.
- Automatic race ranking from GPS.
- The AI feature that connects seniors' knowledge to newer members (planned separately).
