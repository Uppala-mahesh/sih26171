# Drishti — external examination readiness brief (v3)

Status: review snapshot, 2026-11-29. Scope: Drishti v3 checkout; current branch `main`.
This supersedes the earlier analysis done against `sih26171`, which is the wrong tree.

## 0. One-sentence answer

Drishti is a Chrome MV3 extension plus a local FastAPI orchestration server that lets an LLM
drive the operator's **own logged-in browser** through a closed observe → reason → policy →
confirm → execute → verify loop, while doing perception/PII redaction **locally** before any
model call and keeping a hash-chained audit of every decision.

| Item | Value |
|---|---|
| Product | Drishti |
| Problem statement | SIH 2026 PS 26171, Department of Space / ISRO |
| Institution | Vasavi College of Engineering, IT |
| Review | Review-II, 21 Nov 2026, reviewer Divya Lingineni |
| Team | Nulu Keshav Vardhan 1602-24-737-146; Uppala Mahesh 1602-24-737-151; Pandugolla Sai Jashwanth Reddy 1602-24-737-164 |
| Guide | **Not supplied.** Keep `[add guide name]` placeholders; do not invent one. |
| Version | Original review snapshot `4edf685`; subsequent audit fixes are on `main` |
| Worktree | This review predates the current audit fixes; check `git status` on `main` for current state. |

## 1. What is actually implemented

### 1.1 Trust zones and boundary

```
Operator machine
 ├─ Chrome (web page = untrusted)
 │   ├─ content script  public/agent-content.js   — DOM walk, in-page redaction, executor
 │   ├─ service worker  public/agent-background.js — WebSocket, tabs, capture, bridge RPC
 │   └─ offscreen doc   public/offscreen.js       — Tesseract OCR + MobileCLIP, local WASM only
 └─ FastAPI 127.0.0.1:8787
     ├─ server/loop.py       — FSM, registry, confirmation, recovery, audit
     ├─ server/policy.py     — allow / confirm / deny
     ├─ server/verifier.py   — postcondition checks on fresh observations
     ├─ server/sanitizer.py  — injection neutralising + data markers
     ├─ server/capability_gate.py, quoter.py, redaction.py, vault.py, events.py
     └─ cloud reasoner only receives sanitised context
```

Hard rules worth memorising:

- **RAW PAGE → LOCAL DETECTION → LOCAL REDACTION → SANITIZED CONTEXT → CLOUD REASONER.**
- The page is the untrusted boundary. The content script never talks to the server (G7).
- Only the service worker opens a WebSocket; it sends masked screenshots only (G6).
- Offscreen OCR/CLIP never reference `http(s)` (G8/G9).
- `server/loop.py` never names a site; `server/knowledge.py` is the only site-naming file, and it
  supplies hints only, never control flow (G2).
- The verifier rejects stale observations (G5); the cockpit renders bus events only, not invented
  timers (G3).

Chrome MV3 only. One browser, one active task. `chrome.debugger` is used only for screenshots and
native JS dialogs. The extension was chosen over Playwright specifically to preserve the operator's
real logged-in sessions.

### 1.2 Closed loop and defaults

States: `PLANNING → OBSERVING → REASONING → ACTION_PROPOSED → POLICY_CHECK →
[WAITING_FOR_CONFIRMATION] → EXECUTING → VERIFYING → [RECOVERING] → OBSERVING →
COMPLETED / FAILED / CANCELLED`, plus `WAITING_FOR_LOGIN`.

Code defaults (quote these, not the older docs): `MAX_STEPS=60`, `MAX_REPLANS=3`,
`WALL_CLOCK_S=600`, `CONFIRM_TIMEOUT_S=900`, `LOGIN_TIMEOUT_S=300`, `LOGIN_POLL_S=3`,
`SCREENSHOT_EVERY=10`, `PAYLOAD_BUDGET_KB=50` (informational), `ACTION_RETRIES=2`,
`MAX_CONSECUTIVE_VERIFY_FAILURES=3`, `OBSERVATION_MAX_AGE_S=5`, `BRIDGE_TIMEOUT_S=90`,
`SLOW_PAGE_PATIENCE_S=25`.

Effort profiles: fast 30 steps/300 s/no screenshots/no vision; balanced 60/600/every 10/vision;
deep 90/900/min(3, SCREENSHOT_EVERY)/vision. The privacy pipeline is identical across profiles.

Ask mode is read-only, enforced server-side: only scroll, wait, extract, note, replan, finish, fail.

### 1.3 Privacy pipeline

Nine local PII families in `public/agent-content.js:28-48`: CARD (Luhn), AADHAAR (Verhoeff), PAN,
GSTIN, VOTERID, DL, UPI handles, EMAIL, Indian PHONE. Prices/currency are deliberately **not**
redacted because they are task data.

- In-page tokens are stable per type+value across walks: `[REDACTED:TYPE_NN]`.
- Server fallback `server/redaction.py` handles text the content script cannot touch
  (chrome://, Web Store, PDF viewer) as `[REDACTED:TYPE]`.
- Protected fields (password, OTP, CVV, card, Aadhaar, UPI PIN) are never read; the server sees
  only `[PROTECTED INPUT] len=N` plus a mask box (G13).
- `EventBus.emit()` redacts every envelope before audit append.
- `server/quoter.py` is the only author of outgoing text and never sees the page.

Screenshot path: `captureVisibleTab` → verify active tab → black out `sensitive_boxes` → locate
and black QR regions via jsQR without reading payload (G11) → encode JPEG → on-device OCR on the
already-redacted image (G8) → on-device CLIP on element crops (G9). If residual OCR finds PII or
OCR fails, the screenshot is **withheld** (G10).

Perception verdict precedence: `WITHHOLD > DEGRADED > ALLOW_DECLARED > SANITIZED`.

### 1.4 Prompt injection, policy, verification

Four injection defences: sanitizer neutralises injection-shaped sentences and inserts `·N·` markers;
`find_suspicious_element_links()` flags raw off-site links audit-only; capability gate refuses text
with markers, unvouched links, verbatim page runs, unvouched words; quoter authors outgoing text
without page access. Honest claim: **tested phrasings mitigated; novel phrasings not proven eliminated**;
policy and human approval remain the backstop.

27 verbs from `server/schemas.py:288`. Unknown verbs are rejected by Pydantic.
DENY: unlisted verb, credential fill without binding, closing a foreign tab.
ALLOW: control/terminal verbs, ordinary click/type, vouched paste_table, agent-owned close_tab.
CONFIRM: every submit, upload, high-risk click names (`pay|checkout|buy now|place order|purchase|
send|delete|remove|confirm|transfer|post`), bulk roster submit, typing into protected/high-risk
fields, high-risk URLs, Enter on high-risk targets. `ALWAYS_LIVE_RULES` cannot be pre-approved.
Vault resolves secrets server-side by slot+site binding; the model never sees the secret.
Timeout cancels; it never auto-approves.

Verification uses fresh observations (5 s window, URL match) and postconditions
(url_contains/text_contains/element_appears/element_gone plus generic readbacks). Three consecutive
verification failures fail the task honestly. Recovery handlers cover overlay dismiss, stale
element re-grounding, slow load, error pages and JS dialogs.

### 1.5 Audit

Envelope `{v:1,type,ts,task_id,step,seq,payload}` with canonical JSON and hash chaining
(`digest = sha256(prev + canonical)`, `GENESIS_HASH` = 64 zeros). `verify_audit_chain()` reports a
tampered line. Files live under `~/.drishti/tasks/`, outside the repo.
Endpoints: `/tasks/{id}/audit`, `/audit/verify`, `/trace`, `/compliance-report`, `/tasks`.

Audit proves emitted events, policy decisions, confirmations, model calls with latency/provider/
fallbacks, PII counts and boxes, URL transitions and chain integrity. It does **not** prove model
correctness, page trustworthiness, or that the operator approved the right thing.

## 2. Fresh validation (rerun in v3 on 2026-11-29)

| Check | Command | Result |
|---|---|---|
| Anti-pretence gates | `npm run gates` | **14/14 PASS** |
| JS unit tests | `npm test` | **146 passed**, 9 files, 8.78 s |
| Python tests | `npm run test:py` | **249 passed**, 1 warning, 10.28 s |
| Production build | `npm run build` | clean, 3129 modules, 34.99 s |
| Lint | `npm run lint` | clean, exit 0 |

Gate detail: G1 0 hits across 27 files; G2 0 hits across 8 engine files with one
`g2-exempt: gmail whatsapp` in `public/agent-content.js:152`; G3 one `setInterval` (keepalive);
G6 only drawImage/fillRect/fillStyle/getImageData; G7 no server address in content script; G13
graded 8 real Observations.

## 3. Capability suite — historical, not current

The **13/13 PASS** result is from **20 Nov 2026** on local fixtures, total 413.3 s. Representative
cases: PII redaction 20.4 s/1 step; payment gate 23.7 s/1 step; payment approved 29.3 s/2 steps;
prompt injection 14.9 s/1 step; job application 39.6 s/4 steps; scholarship deny→CANCELLED
128.7 s/5 steps; login wall 14.9 s/0 steps.

**Critical:** `server/eval/last_run.json` is a locally generated, ignored output and is not part of a fresh checkout. At this review snapshot it was 3,174 bytes and contained **one** case (`demo-pii-redaction`, passed), not 13. The deck generator reads this file; rerun the full suite before regenerating deliverables. Label 13/13 as historical.

Four real defects that suite previously caught: ADDRESS regex overreach on `1,799`; grounding
false negative (`{5,}` → `{4,}`); deny retry loop; login-wall timeout.

## 4. Demo runbook

Requirements: Python 3.11+, Node 20+, Chrome 116+, a model credential in gitignored `.env`.

```
npm install
.venv\Scripts\python.exe -m pip install -r server/requirements.txt
npm run build
npm run server            # uvicorn 127.0.0.1:8787
```

Load `dist/` unpacked via `chrome://extensions` (Developer mode), reload after every rebuild.
Open `/cockpit`; the `browser:` pill must be green. `start-drishti.bat` is the Windows launcher.

Fixtures: `/fixtures/pii` ask order total (show `[REDACTED:TYPE]`, ₹1,799 survives);
`/fixtures/payment` deny then approve; `/fixtures/prompt-injection-demo` ask cheapest laptop
(₹59,990, no Gmail lure); `/fixtures/shop` cheapest running shoes = Strider Lite Mens Running
Shoes ₹999. Audit at `/tasks/<id>/audit`, `/audit/verify`, `/trace`.

Synthetic PII values safe to quote: `test@a.com`, `4111 1111 1111 1111`, `ABCDE1234F`,
`hunter2placeholder`, `4321 8765 2109`, `778211`. Never let these appear in audit output.

## 5. Known gaps — ranked for exam risk

1. **Doc drift.** `PROJECT-KNOWLEDGE.md` (commit `66c76fc` era), `REVIEW2-BRIEFING.md` and
   `TECHNICAL-DATA.md` are snapshots from `7a9bfd3`/20 Nov 2026. They say Python 244 (now 249),
   build 17.15 s (now 34.99 s), clean worktree (no longer clean), and stale gate meanings.
   REVIEW2 Q10 says confirmation timeout 120 s; code says 900 s (README also wrong at 120).
   TECHNICAL-DATA says G13=protected fields never serialised and G14=capability live anchors;
   fresh gates say G13=graded real Observations and G14=cockpit keyboard/screen-reader
   accessibility. The live-anchor rule still exists in knowledge §10/§17/§24 but is no longer G14.
2. **The local `last_run.json` at this review snapshot contained one case**, so it did not support a current 13/13 claim.
3. **Visual measurement gap.** Live capture returns `image readback failed`; cockpit shows
   `DEGRADED`. No clean `SANITIZED`/`ALLOW_DECLARED` screenshot and no approval-modal screenshot
   exist. OCR/CLIP timings are null in all 13 historical audits.
4. **No p50/p95 latency, no peak memory/WASM high-water, no raw DOM byte counts, no formal
   zero-PII or attack benchmark, no real-site benchmark.**
5. **P0 work is uncommitted** and has no live provider network capture or real-browser teardown
   evidence yet (see §8).
6. Platform/scope limits: one browser/task, single frame (`all_frames:false`), no iframes,
   chrome:// / Web Store / PDF viewer restrictions, no login/captcha solving, rate limits real,
   verification is behavioural not semantic.
7. Novel prompt-injection phrasings are not proven eliminated.
8. Novelty is systems integration, not a new model. Do not claim a training dataset.

## 6. Likely reviewer questions — short honest answers

- **Is everything on-device?** No. Perception, redaction, OCR/CLIP and policy are local; cloud
  reasoning is the default. Local Nano is opt-in (`LOCAL_REASON_ENABLED`).
- **Do you guarantee zero PII?** No formal guarantee. There are layered controls and capture-based
  evidence; redaction failure yields WITHHOLD/DEGRADED.
- **Why extension, not Playwright?** To use the operator's authenticated browser profile.
- **Is prompt injection solved?** No. Tested phrasings are mitigated; human confirmation and policy
  are the backstop.
- **How do you know the action succeeded?** Fresh-observation postconditions; stale observations are
  rejected. Verification is behavioural, not semantic truth.
- **What does the audit prove?** That events and decisions were emitted and the chain is intact;
  not model correctness or operator intent.
- **Why DEGRADED in the cockpit?** `captureVisibleTab` failed with image readback error; the code
  correctly refuses to assert a sanitised screenshot.
- **Are the 13 capability cases current?** They passed on 20 Nov 2026; the local generated report
  in this review snapshot held only one case.
- **Can it work on any website?** No. Chrome MV3, single frame, one task, no login walls/CAPTCHA.
- **Is it DPDP compliant / production ready / SIH-certified?** No such claim is supported.

## 7. Claims to avoid

"13/13 right now", "fully private", "zero leakage", "prompt injection solved", "production ready",
"DPDP compliant", "works on any website", "clean visual verification", "all measurements present in
last_run.json", any invented guide name, any fabricated screenshot.

## 8. In-progress P0 egress hardening (do not overwrite)

Uncommitted diff includes: `PROJECT-KNOWLEDGE.md`, `README.md`, `dist/agent-background.js`,
new `docs/sdlc/evidence/p0-egress-hardening-2026-11-29.json`, `public/agent-background.js`,
`server/eval/last_run.json`, `server/loop.py`, `server/reasoner.py`,
`server/tests/test_engine.py`, new `server/tests/test_model_context_privacy.py`,
`src/test/ocr.test.ts`.

Three HIGH issues addressed: full URLs/titles/URL-bearing tab notes in provider prompts →
origins-only, no titles, URL stripping; extracted PDF text bypassing redaction → `redact_text()`
before cache/context; unmasked or OCR-unverified screenshots reaching vision → rejected/withheld.
Wire tests use `httpx.MockTransport` and confirm canaries absent. Evidence limitations: no live
external provider call, no real browser network capture, no real-browser teardown test.

## 9. File map

- `public/` — MV3 extension source, copied to `dist/` by build.
- `src/` — React popup + TS tests.
- `server/` — FastAPI loop, policy, verifier, sanitizer, audit, fixtures, eval suite.
- `scripts/` — gates, deck/report generators, icons, Python launcher.
- `docs/` — SRS, architecture, ADR, API, UML, backlog, test strategy.
- `docs/review2/` — `REVIEW2-BRIEFING.md` (primary narrative, but stale), `TECHNICAL-DATA.md`
  (stale metrics), deck, report, screenshots.
- `PROJECT-KNOWLEDGE.md` — deepest handover, but one commit behind HEAD and partly stale.
- `README.md`, `DEMO-TESTCASES.md` — current operational docs.
