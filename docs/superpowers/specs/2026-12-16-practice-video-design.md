# Practice Video & Shared Practice Page — Design (Phase 6)

- **Date:** 2026-12-16
- **Source:** `docs/superpowers/specs/sailviz-video-spec.md` (the design chat output, kept verbatim). This document is the **canonical** version: it keeps every requirement from the source, renumbers the tasks to the backlog conventions, and records where the source collided with the code as it stands on `sailviz@develop` (74a0c81) and `sailviz-field@main` (a920dd1).
- **Plans:**
  - `docs/superpowers/plans/2026-12-16-phase6-00-roadmap-to-release.md` — order, human gates, release
  - `docs/superpowers/plans/2026-12-16-phase6-01-server.md` — sailviz (server + web)
  - `docs/superpowers/plans/2026-12-16-phase6-02-app.md` — sailviz-field (Flutter)

Everything in the source's §1 (context, already-decided items, measured load), §2 (architecture), §4 (example day), §5 (critical constraints) and §6 (out of v1) stands unchanged. Read it first. This document only adds what the source could not know.

---

## 1. Task ID map

Phase 6 follows the existing convention: `S` = sailviz server, `W` = sailviz web, `F` = sailviz-field app, `H` = human gate (continuing after H26).

| Source | New | Repo | Title |
|---|---|---|---|
| V-S1 | S6.1 | sailviz | Video table, session `role`, practice-day lookups |
| V-S2 | S6.2 | sailviz | SigV4 signer + R2 multipart upload API |
| V-S3 | S6.3 | sailviz | Stream URL + Drive Range proxy |
| V-S4 | S6.4 | sailviz | Practice-day sessions / videos / window |
| V-S5 | S6.5 | sailviz | Archive job R2 → Drive |
| V-S6 | S6.6 | sailviz | Speed ranking |
| V-S7 | S6.7 | sailviz | Target boat detection + manual override |
| V-W1 | W6.1 | sailviz | Web: icons on target boat, play uploaded videos |
| V-F0 | F6.0 | sailviz-field | Safety boat recording mode |
| V-F1 | F6.1 | sailviz-field | Find today's videos on the phone |
| V-F2 | F6.2 | sailviz-field | Convert 720p + background upload (iOS) |
| V-F3 | F6.3 | sailviz-field | Shared practice page |
| V-F4 | F6.4 | sailviz-field | Voice summary button on shared page |
| V-F5 | F6.5 | sailviz-field | Archive browser |
| V-H1 | H27 | human | Cloudflare R2 bucket, 7-day lifecycle, Fly secrets |
| V-H2 | H28 | human | Club Google account OAuth → refresh token secret |
| V-H3 | H29 | human | Approve `photo_manager` **and `video_player`** |
| V-H4 | H30 | human | Who can see videos |
| V-H5 | H31 | human | Fly outbound data price check |
| V-H6 | H32 | human | 15-phone field test at the harbour |
| — | H33 | human | Release: App Store Connect privacy label + review notes for Photos |

V-F4 and V-F5 sat under "Website" in the source but describe the app's shared page; they are app tasks here. The web still needs to *play* uploaded videos, which the source did not list — that is part of W6.1.

---

## 2. Reconciliation with the current code

### 2.1 An earlier video feature already exists (sailviz, 2026-10-28)

`docs/superpowers/specs/2026-10-28-practice-video-auto-link-design.md` (sailviz): the web reads videos from the Drive-for-Desktop **sync folder** via the File System Access API; each practice's `web_state.videos` holds `{ id, t, name, durationMs }`; videos are identified by **`[name, t]`** (`src/videolink.js` `videoKey`); `video_comments.video_key` stores that pair. Video files were never on the server.

**Decision:** both kinds live side by side.
- Uploaded videos live in the new `videos` table. Their identity for comments is `[original_name, recorded_at_ms]`, so `video_comments` works unchanged.
- Legacy sync-folder videos stay in `web_state.videos` and keep playing from the local folder on the web. They are not migrated.
- The web practice page lists both. If a table video and a legacy entry share the same `[name, t]`, show the table one (it streams everywhere).
- Legacy entries get an optional `target: { sessionId, source: 'manual' }` field so they can be pinned to a boat by hand (source §3 V-W1, "set by hand"). They are never auto-detected, because their safety-boat session link is unknown. The format stays backward-compatible (the old readers ignore the extra field).

### 2.2 Drive API was previously ruled out

The 2026-10-28 design says "University Workspace restrictions → no Drive API / OAuth". The source now plans OAuth on a **club** Google account. **H28 must confirm before S6.5 starts:**
1. The account that owns the archive folder accepts third-party OAuth (a university Workspace admin may block unverified apps).
2. Scope is **`https://www.googleapis.com/auth/drive.file`** only (files the app created). It is non-sensitive, so the OAuth app can be set to **"In production"** without Google verification. In "Testing" status, refresh tokens **expire after 7 days**, which would silently stop archiving.
3. If 1 fails: fallback = keep R2 as the only store for a short time and let a member's Drive-for-Desktop machine pull the files (out of scope; decide at H28).

S6.1–S6.4, S6.6, S6.7 and all app tasks do not depend on H28.

### 2.3 Fly machine suspends when idle

`fly.toml`: `auto_stop_machines = "suspend"`, `min_machines_running = 0`, 512 MB. A timer inside Node does not fire while the machine is suspended.

**Decision:** the archive job (S6.5) is a function `runArchive({ now })` behind `POST /api/jobs/archive` (auth: `Authorization: Bearer $JOB_TOKEN`, a Fly secret). A **GitHub Actions scheduled workflow** in the sailviz repo calls it at **03:00 JST** (`cron: '0 18 * * *'` UTC) and wakes the machine. This is free and needs no new Fly resources. The job is idempotent: every run picks up all `ready` videos older than 3 h, so a missed night is caught up the next night. Video bytes are **streamed** from R2 to Drive in 8 MiB chunks (a multiple of 256 KiB, as Drive's resumable upload requires). The job never buffers a whole file, so it stays within 512 MB.

### 2.4 Sessions require a sail number and crew

`POST /api/sessions` rejects an empty `boatNo` or `crew`. **Decision:** add `role` (`sailing` default | `safety`). For `safety`, `boatNo` may be empty and `crew` may be `[]`. The safety boat's visibility defaults to `org`. Existing rows backfill to `sailing`.

### 2.5 Practice days are rows, not `org × date` paths

Practice days are `practice_days(id, org_id, date JST 'YYYY-MM-DD')`. Org-scoped routes already look like `/api/orgs/:orgId/...`. **Decision:** the new day endpoints are
- `GET /api/orgs/:orgId/practice/:date/sessions` (new; the shared page needs every visible boat)
- `GET /api/orgs/:orgId/practice/:date/videos`
- `GET /api/orgs/:orgId/practice/:date/window`
- `GET /api/orgs/:orgId/practice/:date/ranking`

`:date` is JST `YYYY-MM-DD`. Tracks come from the existing `GET /api/sessions/:id/track`.

### 2.6 Additions the source implied but did not list

- **Per-video time offset** (`offset_ms`, shared, set with `PATCH /api/videos/:id`). The source asks for a "manual ±seconds nudge per video". It is stored on the server so one person's fix applies to everyone. Playback time is `recorded_at + offset_ms`.
- **Resumable uploads:** `GET /api/videos/:id/parts` returns the part numbers R2 already holds and fresh presigned URLs for the missing ones. Presigned PUT URLs expire after **12 h**, and the stream GET URL after **2 h**.
- **No duplicate uploads:** a unique key `(org_id, uploader_user_id, original_name, recorded_at)`. A repeated `POST /api/videos` returns the existing row (200) and does not create a second one. The app also stores which photo-library asset IDs it has uploaded.
- **`video_player`** (BSD-3, flutter.dev) is needed for playback in the app. It is added to the H29 approval together with `photo_manager` (Apache-2.0).
- **Map in the app:** tracks are drawn with `CustomPaint` (local equirectangular projection, no tiles). That needs no new dependency. Map tiles are out of v1.
- **Android:** the upload card (F6.1/F6.2) only appears on iOS. The shared page (F6.3–F6.5) works on both.

---

## 3. Data model (S6.1, exact)

`videos`:

| column | type | notes |
|---|---|---|
| id | TEXT PK | UUID |
| org_id | TEXT NOT NULL | |
| practice_date | TEXT NOT NULL | JST `YYYY-MM-DD` |
| uploader_user_id | TEXT NOT NULL | |
| original_name | TEXT NOT NULL | e.g. `IMG_0123.MOV` (comment key) |
| recorded_at | INTEGER NOT NULL | UTC ms, from the asset's creation date |
| duration_s | REAL NOT NULL | |
| size_bytes | INTEGER NOT NULL | transcoded size |
| offset_ms | INTEGER NOT NULL DEFAULT 0 | |
| storage | TEXT NOT NULL | `r2` \| `drive` |
| r2_key | TEXT | `videos/{org}/{date}/{id}.mp4` |
| r2_upload_id | TEXT | multipart upload id, null after complete |
| drive_file_id | TEXT | |
| status | TEXT NOT NULL | `uploading` \| `ready` \| `archiving` \| `archived` \| `failed`. `archiving` is internal: the archive job's claim, so two runs never copy the same video. APIs report it as `ready`. |
| visibility | TEXT NOT NULL DEFAULT 'org' | `org` (H30 may add others) |
| filmed_from_session_id | TEXT | safety session |
| target_session_id | TEXT | |
| target_confidence | TEXT NOT NULL DEFAULT 'none' | `high` \| `low` \| `none` |
| target_source | TEXT NOT NULL DEFAULT 'auto' | `auto` \| `manual` |
| also_in_shot | TEXT NOT NULL DEFAULT '[]' | JSON array of session ids |
| created_at, archived_at, r2_deleted_at | INTEGER | UTC ms |

`UNIQUE (org_id, uploader_user_id, original_name, recorded_at)`; `INDEX (org_id, practice_date, recorded_at)`; `INDEX (status, created_at)`.

`rec_sessions.role TEXT NOT NULL DEFAULT 'sailing' CHECK (role IN ('sailing','safety'))`.

Target-detection thresholds live in `server/config.js` as `video.targetRatio = 1.5`, `video.targetMarginM = 15`, `video.targetMaxM = 300`. The archive age is `video.archiveAfterMs = 3 * 3600_000`.

---

## 4. Release definition (what "finished" means)

The app ships to TestFlight (internal → external beta review) and Play closed testing when all of the following hold:
1. Source §4 "one practice day" runs end to end on real devices (H32).
2. The §5 constraints are each covered by a test or a manual-test line in `docs/manual-test.md`.
3. `docs/release.md` has the Photos/Videos entries (privacy label, Data safety, review note), and `privacy.html` on the server names Cloudflare R2 and Google Drive as processors (H33).
4. The open `TODO(F4.5)` session dropdowns are either done or explicitly deferred in `docs/release.md`.
