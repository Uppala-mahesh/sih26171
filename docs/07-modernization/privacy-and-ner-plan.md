# Privacy and local NER modernization

Status: implementation complete; reload the unpacked extension to activate it, then check live-site scrolling and navigation. This brief consolidates architecture analysis, scenario decisions, assessment, data flow, dependency map, implementation plan, UI design, integration coverage, and runtime validation for the current privacy work.

## Scope and scenario decisions

| Scenario | Decision |
|---|---|
| Identify personal names that regex misses | Run a packaged token-classification model locally in the extension offscreen document. Accept `PER` entities above the model confidence threshold; use deterministic patterns as a fallback. |
| Keep page content private | Raw page text may cross the page-to-extension boundary through `chrome.runtime` for local inference. It must never enter the WebSocket request, audit event, NER result metadata, or cloud reasoner. |
| Keep names out of diagnostics | Report only NER status, count, and elapsed time. Keep names in content-script memory only for the current observation. |
| Prevent interface labels from looking like names | Apply a UI vocabulary guard to both regex and NER candidates. Preserve standard non-sensitive labels such as “Code Approaches”, “Coding Goals”, and “Profile Information”. |
| Redact screenshots during nested scrolling | Keep each mask associated with its source element and recompute its viewport rectangle on captured document scroll and resize events. |
| Keep fast mode responsive | Skip NER in fast mode and report that it was skipped; retain the smaller deterministic pattern set. |
| NER certainty | Treat NER as a recall improvement, not a guarantee. Keep re-OCR fail-closed behavior and disclose model unavailability. |
| Make the settings control useful | Put editable privacy and loopback-server settings in Settings; keep server health and local-stack details labeled as diagnostics. |
| Explain model and effort separately | Show the configured AI provider chain and last successful provider/model separately from the Low, Max, and Extra high effort profiles. |
| Remove broken appearance controls | Keep one fixed light appearance; remove dark-mode and theme-selection controls. |

## Assessment

### Findings

1. The prior NAME rule used capitalized word pairs. It missed many non-title-case names and treated ordinary interface phrases as names unless every UI token happened to be in a hand-maintained list.
2. Live mask boxes were created from viewport coordinates, converted to document coordinates, and attached to `body`. That does not follow an element when an inner page panel scrolls independently.
3. The microphone grant page contained inline JavaScript despite extension-page CSP, and the manifest requested Chrome's unsupported `microphone` permission.
4. The packaged Transformers.js bundle contained an unused bare `onnxruntime-web/webgpu` import. Extension pages cannot resolve that npm specifier at runtime.
5. The extension's WebSocket refusal is separate from those code defects. The local reasoning server must be running; the checked-in `.venv` originally pointed at a missing Python installation. A working repo-local environment was restored and the loopback server started.

### NER model boundary

The packaged checkpoint is the MIT-licensed ONNX conversion of `dslim/bert-base-NER`, fine-tuned on English CoNLL-2003. Its upstream card reports F1 0.9259 on that dataset's test set; that is not a Drishti measurement and does not guarantee coverage on web forms. See the [upstream model card](https://huggingface.co/onnx-community/bert-base-NER-ONNX) and the [Transformers.js token-classification API](https://huggingface.co/docs/transformers.js/api/pipelines). The quantized ONNX weight is about 109 MB, which adds that size to the unpacked extension.

The model classifies English news-style entities. Names in Indian-language scripts, misspellings, abbreviations, OCR-only text, and domain-specific labels remain difficult. Drishti therefore combines high-confidence local PER spans with existing PII patterns and page-local OCR checks. It does not claim perfect coverage.

## Current architecture and data flow

```mermaid
sequenceDiagram
    participant Page as Untrusted page DOM
    participant CS as Content script
    participant SW as MV3 service worker
    participant OS as Offscreen document
    participant Server as Loopback FastAPI
    participant LLM as Configured model provider

    Page->>CS: Visible text, labels, allowed field values
    CS->>SW: Local-only NER scan text via chrome.runtime
    SW->>OS: Local-only NER scan text
    OS->>OS: Packaged ONNX token classification
    OS-->>SW: PER spans and confidence
    SW-->>CS: Entity values in local extension memory
    CS->>CS: Apply NER + deterministic redaction; create source-linked masks
    CS-->>SW: Sanitized observation and mask boxes
    SW->>SW: Mask screenshot; OCR-check masked pixels
    SW->>Server: Sanitized text/metadata and verified masked screenshot only
    Server->>LLM: Sanitized prompt
```

The extension service worker remains the only network egress path. The new NER request carries raw text only between extension contexts on the same device. The offscreen worker returns entity spans to the content script; it does not write names to storage or diagnostics.

## Data architecture

| Data | Location | Lifetime | Egress |
|---|---|---|---|
| Raw visible text and allowed input values | Page and extension message memory during NER | One observation | Local extension runtime only |
| NER model weights and tokenizer | `public/models/onnx-community/bert-base-NER-ONNX/` | Packaged with extension | Never uploaded |
| Person entity spans | Offscreen response, then content-script memory | One observation | Not included in response metadata |
| Redacted DOM text | Content script and sanitized observation | One task step | Loopback server, then configured provider |
| Live mask source references | Content-script memory | Until next observation/page close | Never serialized |
| Live mask boxes | Sanitized observation | One task step | Used for local screenshot masking |
| NER telemetry | `name_ner`: status, entity count, elapsed ms | Audit observation record | Count/timing only; no entity text |

## Dependency map

```mermaid
flowchart LR
  UI[React side panel] -->|TASK_CREATE| SW[MV3 service worker]
  SW -->|AGENT_OBSERVE| CS[Content script]
  CS -->|AGENT_NER_SCAN, local only| SW
  SW -->|runtime message| OS[Offscreen document]
  OS -->|Transformers.js + ONNX Runtime WASM| NER[bert-base NER]
  OS -->|Tesseract + MobileCLIP| OCR[OCR and visual grounding]
  CS -->|sanitized observation| SW
  SW -->|masked image + sanitized observation| API[FastAPI on loopback]
  API -->|sanitized prompt| MODEL[Configured model chain]
```

| Component | Depends on | Trust rule |
|---|---|---|
| `public/agent-content.js` | DOM APIs, Chrome runtime messaging | Redacts values before observation leaves the tab; never opens network connections |
| `public/agent-background.js` | Chrome tabs/debugger/runtime APIs | Relays local NER and handles the only server connection; image masking happens before send |
| `public/offscreen.js` | Packaged Transformers.js, ONNX WASM, NER weights, Tesseract, MobileCLIP | Runs all text and image inference locally; no remote model loading |
| `server/sanitizer.py` | Pydantic `Observation` | Receives already-redacted content and emits reasoner-safe data |
| `server/loop.py` | Sanitizer, policy, verifier, reasoner | Executes only approved verbs and verifies fresh observations |

## Implementation plan

| Step | Work | Status |
|---|---|---|
| 1 | Add local bert-base NER to offscreen inference and bridge the names to content-script redaction | Implemented; packaged model inference exercised in Node, browser reload still pending |
| 2 | Report NER status/count/duration only and surface local status in More Details | Implemented in source |
| 3 | Keep common UI vocabulary out of name redaction and regression-test known labels | Implemented |
| 4 | Keep live mask overlays synchronized to their source elements on nested scroll/resize | Implemented; covered by source-level scroll synchronizer tests |
| 5 | Remove invalid microphone permission and inline permission-page JavaScript | Implemented |
| 6 | Remove unresolved unused WebGPU import from the packaged local Transformers.js bundle | Implemented |
| 7 | Run JavaScript suite and production build | Production build passed after the final BERT and tokenizer exports |
| 8 | Run Python gates/tests and live Chrome workflow | Python tests and gates passed; local server started. Browser reload and nested-scroll behavior still need a user-side pass |

## Integration-test matrix

| Case | Input | Expected result |
|---|---|---|
| Full person name | “Mahesh Uppala” in a visible profile | Local NER adds `NAME`; only the redacted value and counts reach the model |
| UI phrases | “Code Approaches”, “Coding Goals”, “Profile Information” | No name entity; visible text and screenshot labels remain readable |
| Local model unavailable | NER initialization failure | Observation reports `unavailable`; deterministic patterns still run |
| Fast privacy mode | Any page | NER reports `skipped-fast-mode`; selected deterministic fast patterns run |
| Inner scrolling | Sensitive value inside an inner scroll pane | Mask follows the source element's current viewport rectangle |
| Scroll out of view | Source element moves beyond viewport | Its live overlay hides until the element returns |
| Permission page | Chrome loads the microphone grant page | External `permission.js` executes; manifest has no `microphone` permission |
| Model isolation | Run NER with network disabled | Packaged model loads from extension resources; no remote model fallback |

## Follow-up bug audit: tabs, clicks, approvals, and task status

| Finding | Fix |
|---|---|
| A target-blank product link could leave the current page unchanged, causing the click fallback to fire a second time and open duplicate tabs. | Route non-parent link targets into the current task tab, skip the fallback click for links, and verify that one link activation is not retried. |
| A slow navigation could time out after Chrome had already updated the current tab; the fallback then opened another tab. | Recheck the existing tab, retry navigation once in that same tab, and create a replacement only if the original is gone and no usable tab remains. |
| A model-proposed `open_tab` could create a new tab even when the user only asked to move to another site. | Reuse the task's current tab by default; honor clearly requested new tabs. |
| The registry retained `active_task_id` after completion or cancellation, so health could report a stale task. | Clear the active ID and running-task reference in a `finally` block. |
| The pre-approval checkbox's persisted state and request payload needed an explicit regression guard. | Cover the UI wiring, storage round-trip, task payload, and Ask-mode reset. Keep pre-approval opt-in; password and authentication fields still require a person. |
| The manifest and worker could execute the content script twice in one page, redeclaring `AGENT_BUILD` and duplicating listeners. | Scope declarations in an IIFE, guard each build in the isolated world, and dispose the prior build's listeners before replacing it. |
| Transformers.js tried to put `chrome-extension://` model responses into the browser Cache API. | Disable browser-cache writes for the packaged local model stack. |
| Plan, perception, observation, decisions, and screenshots were stacked in one narrow details column. | Add six accessible cockpit tabs, keyboard navigation, a real action history, and clear detail panels when a new task begins. |

## Runtime validation record

- `npm test`: **173 tests passed across 15 files** after NER span reconstruction, mask-scroll synchronization, CSP/permission checks, link single-dispatch, pre-approval wiring, tab reuse, cockpit panels, and model-bundle export checks.
- `npm run build`: passed; the offscreen Transformers.js bundle is self-contained, keeps the CLIP and BERT exports, includes the model and ONNX runtime assets, and skips unsupported browser-cache writes.
- `npm run test:py`: **257 passed** (one upstream deprecation warning).
- `npm run gates`: **14/14 passed** after the tab, click, and task-registry fixes.
- `npm run lint`: passed after excluding nested `.pytest_cache` and local virtual-environment folders from repository-wide traversal.
- Local NER inference: the packaged checkpoint identified “Mahesh Uppala” as `PER` in the on-device sample. It labeled “Vasavi College” as `ORG` and did not promote “Settings” or “Code Approaches” to `PER`; those remain visible. This is a smoke sample, not a benchmark.
- `npm run server`: restarted on `127.0.0.1:8787` with the task-status fix loaded; `/health` reports `browser_connected: true`, `active_task: null`, and the configured provider chain `gemini`. The latest-successful provider/model fields are empty until a model response succeeds. The current browser automation host did not expose the open Chrome page, so a live UI reload/scroll pass remains unverified.

## Frontend design notes

- Keep the composer control labeled **Privacy** and distinguish it from **Power**.
- Label the effort profiles **Low**, **Max**, and **Extra high**, and describe their run/vision limits. These control agent effort; they do not switch the connected AI provider.
- Show the configured provider chain (for example, `gemini`) separately from the provider/model of the last successful response. An empty last-response field means no response has succeeded yet.
- Keep Settings focused on editable privacy and server settings; label connection health and on-device model inventory as status information.
- Use the single light appearance consistently and omit theme controls.
- Show NER state only in the privacy details panel; never show candidate names in badges, tooltips, or logs.
- Display “local name NER · N entities · N ms” when it ran, and an explicit fallback status when it did not.
- Keep known site navigation phrases readable. The vocabulary guard is a targeted usability aid; NER confidence and the other PII detectors remain active.

## Plan index

This is the active plan for this workstream. Existing system architecture, UML, backlog, and test strategy are indexed at [the documentation index](../README.md).
