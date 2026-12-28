# Phase 6 — Roadmap to Release

> **For agentic workers:** This is the conductor's map. Execute the task plans `2026-12-16-phase6-01-server.md` (sailviz) and `2026-12-16-phase6-02-app.md` (sailviz-field) with superpowers:subagent-driven-development, in the order below. Human gates (H27–H33) are done by the owner. Agents stop and ask when one blocks them.

**Goal:** Ship sailviz-field with the one-tap video flow and the shared practice page to TestFlight external beta and Play closed testing, and get through one real practice day end to end.

**Spec:** `docs/superpowers/specs/2026-12-16-practice-video-design.md` (canonical; IDs in §1, reconciliations in §2, release definition in §4) + `docs/superpowers/specs/sailviz-video-spec.md` (source).

## Global Constraints

The source spec's §5 applies to every task in both plans.

## Review Focus

Each plan has its own five. Across the two repos, the failure most likely to bite is **the app and server disagreeing on a field name or unit** (`recordedAt` ms vs s, `durationS`, `offsetMs`, JST `practiceDate`). The app's `FakeApiClient` must return JSON copied from the server's tests in S6.2/S6.4 (paste a fixture captured from the server test as the canonical sample), not shapes made up separately.

---

## 1. Order and dependencies

```
Wave A (start now, no human gate needed)
  S6.1 ─┬─ S6.4 ─┬─ F6.0
        │        └─ (F6.1 needs H29)
        └─ S6.6, S6.7 (pure parts can start right after S6.1)

Wave B (needs H27 R2)
  S6.2 ── F6.2 (also needs H29)
  S6.3 (stream part)

Wave C (needs H28 Drive OAuth)
  S6.3 (Drive proxy part) ── S6.5 ── GitHub Actions cron

Wave D
  W6.1 (needs S6.3, S6.4, S6.7)
  F6.3 ── F6.4 ── F6.5 (needs S6.3, S6.4, S6.6, S6.7; H29 for video_player)

Wave E — release
  H30 decided → small follow-up if not "org only"
  F6.R, H33, deploy, H32 field test, TestFlight external, Play closed test
```

Suggested sequence for one conductor: **S6.1 → S6.4 → F6.0 → S6.7 → S6.6 → S6.2 → S6.3 → F6.1 → F6.2 → S6.5 → W6.1 → F6.3 → F6.4 → F6.5 → F6.R**. Work that's blocked on a human gate is skipped and picked up when the gate clears. Nothing later depends on S6.5, so it can ship last.

## 2. Human gates: when each is needed

| Gate | Needed before | What the owner does | Output the agent needs |
|---|---|---|---|
| H27 | S6.2 integration, F6.2 manual test | Cloudflare account → R2 bucket `sailviz-videos` → lifecycle rule "delete after 7 days" → API token (Object Read & Write, this bucket only) → `fly secrets set R2_ACCOUNT_ID=… R2_BUCKET=… R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… -a sailviz-sit` (and `-a sailviz-sit-staging`). Set bucket CORS only if the web plays videos straight from R2 (yes, for W6.1): allow `GET` from `https://sailviz-sit.fly.dev`. | The secrets are set (the values never go into the repo or chat) |
| H28 | S6.5 | Spec §2.2 checks 1–3. Make a GCP project under the **club** account (not the university Workspace if the admin blocks it). Set up the OAuth consent screen with external user type, scope `drive.file` only, and status **In production**. Get a refresh token once (OAuth Playground or a one-off local script), then `fly secrets set GDRIVE_CLIENT_ID GDRIVE_CLIENT_SECRET GDRIVE_REFRESH_TOKEN`. | Yes/no on Workspace blocking. Secrets set. |
| H29 | F6.1, F6.3 | License check: `photo_manager` (Apache-2.0) and `video_player` (BSD-3-Clause). Approve. | "H29 approved" |
| H30 | release | Who sees videos: org only (current default) / follow each practice's visibility / guests? | The decision, recorded in spec §2 |
| H31 | release | Fly pricing page: outbound data per GB in the `nrt` region × the expected archive streaming (Drive → Fly → phone). The nightly copy (R2 → Fly → Drive) is about 1.8 GB/day of both ingress and egress. | Monthly estimate. If it's too high, limit archive streaming (e.g. only when on Wi-Fi). |
| H32 | release | 15 phones at the harbour meeting, using the manual-test "practice day end to end" checklist (F6.R). | Filled checklist, issues filed |
| H33 | release | App Store Connect: add Photos/Videos to the privacy label. Update `privacy.html` in sailviz to name Cloudflare R2 and Google Drive. Play Data safety: add Videos. | Done |

**Ask the owner for H27, H28 and H29 on day one.** They are account and approval tasks with lead time (H28 may need a university admin). With all three cleared, only H30–H33 remain at the end.

## 3. Deploy and release steps

Agents never run `fly deploy`. Each step below is the owner's.

1. Merge the server PRs into `develop`. Deploy to staging (`sailviz-sit-staging`) and run the app against staging (`lib/config.dart` base URL via `--dart-define`, as already set up).
2. Run the GitHub Actions `archive-nightly` with `workflow_dispatch` against staging once (pointed at the staging URL), and check that one video ends up in Drive and is gone from R2.
3. Merge `develop` → `main` in sailviz and deploy to production.
4. Build the app: `flutter build ipa --release` → Transporter → TestFlight internal → H32 field test.
5. Fix what H32 finds (new tasks F6.Px / S6.Px in the usual `-P` convention).
6. Submit TestFlight external (beta review; use the review note from `docs/release.md` §1.4, including the Photos line). Then submit for App Store review.
7. Android: `flutter build appbundle --release` → Play closed test (12 testers × 14 days for a personal account, `docs/release.md` §2.5). Video upload is hidden on Android, so the Data safety "Videos" entry covers viewing only. Check the wording at H33.

## 4. Done when

- Every task in both plans is merged, and `npm test` (sailviz) and `flutter test` + `flutter analyze` (sailviz-field) are green on their main branches.
- Spec §4 release definition items 1–4 hold.
- After the first real practice, the source spec's §4 example (steps 1–7) happened as written, and the thresholds in `server/config.js` have been reviewed against the real clips (the source says to tune them after the first practices). Record the outcome in `docs/release.md` §3 as a new table "R4 動画の対象艇".
