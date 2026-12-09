# PRD: OpenBoxy Browser MCP Upgrade (Parity With & Beyond Simular `box`)

## 1. Objective
Upgrade OpenBoxy's browser MCP toolset so agents can browse, read, interact with, and debug web apps with **fewer round-trips**, **zero disruption to the user's live `/view` tab**, **full form/SPA/iframe/canvas reliability**, and **first-class visual & structured extraction**—achieving full parity with Simular `box`'s browser capabilities while leveraging OpenBoxy's existing strengths (`browser_network_log`, `browser_history`, `browser_pdf`, `request_human_control`, `set_vpn_country`, `share`, `publish_app`).

---

## 2. Priority 1 — Close Every Browser Gap vs. Simular `box`

### 2.1 New Tool: `browser_fetch` (Background Authenticated Page Read)
**Problem:** Currently, reading a page requires `browser_navigate`, which hijacks the user's active tab in `/view` and leaves state behind.
**Requirement:** Add a read-only background fetch tool that reuses OpenBoxy's persistent browser context (cookies, sessions, localStorage, active VPN country) in a hidden tab, waits for load + network idle, extracts content, and closes the tab without touching the user's visible tabs.

- **Input Schema:**
  - `url` (string, required): Target `http://` or `https://` URL.
  - `wait_until` (enum: `"networkidle" | "load" | "domcontentloaded"`, default `"networkidle"`).
  - `timeout_s` (integer, default `15`, max `45`): Max wait before returning partially loaded content instead of failing hard.
  - `format` (enum: `"text" | "markdown" | "html"`, default `"text"`): Output format (`markdown` preserves links/headings/tables cleanly).
  - `selector` (string, optional): CSS selector to scope extraction.
  - `offset` (integer, default `0`) & `max_chars` (integer, default `20000`, max `50000`): Pagination controls.
- **Output:** `{ title, final_url, status_code, content, total_chars, next_offset? }`.
- **Acceptance Criteria:**
  - Never changes the active tab or UI focus in `/view`.
  - Always closes its temporary tab in a `finally` block (including on timeout/error).
  - Inherits logged-in cookies and the active `set_vpn_country` proxy setting.

### 2.2 New Tool: `browser_fill` (Single-Call Multi-Field Form Fill & Submit)
**Problem:** Filling a 5-field form currently takes 6–7 sequential MCP calls (`browser_type` ×5 + `browser_click` + `browser_snapshot`).
**Requirement:** Add a batch form-filling tool that populates multiple fields in order and optionally submits/clicks in one round-trip.

- **Input Schema:**
  - `fields` (array, required): Ordered list of `{ ref: string, value: string | boolean | string[], clear?: boolean }`
    - Text/textarea/contenteditable: clears existing value by default (`clear: true`) and fills `value`.
    - `<select>` / ARIA combobox: matches option by visible label **or** `value` attribute (array supported for `<select multiple>`).
    - Checkbox / radio / ARIA switch: sets checked state to boolean `value`.
  - `click` (string, optional): Element `ref` to click after filling (e.g., Submit button).
  - `submit` (boolean, optional): Press Enter on the last field if `click` is omitted.
  - `snapshotId` (integer, optional): Defaults to latest snapshot of the target tab.
  - `tab` (string | integer, optional): Target tab ID/index (see §2.5).
- **Output:** Filled field summary + **automatic fresh snapshot** of the resulting page after navigation/DOM settle.
- **Acceptance Criteria:**
  - Stops on the first missing/disabled ref and reports which field failed and which succeeded.
  - Waits briefly for navigation or DOM mutation after `click`/`submit` before capturing the returned snapshot.

### 2.3 Auto-Snapshot & Optional `snapshotId` on Interactive Tools
**Problem:** `browser_navigate` only returns readable text (requiring a second `browser_snapshot` call before clicking), `browser_click` and `browser_type(submit=true)` don't return the updated page snapshot, and requiring `snapshotId` on every call causes avoidable retry loops.
**Requirement:**
- **`browser_navigate`**:
  - Add `include_snapshot` (boolean, default `true`): Return both compact page metadata and the interactive `[ref=eN]` accessibility snapshot in the same response.
  - Add `front` (boolean, default `false` when using an agent tab, `true` if explicitly requested): Brings the tab to front in `/view` when the user needs to see it.
- **`browser_click` & `browser_type(submit=true)` & `browser_press`**:
  - Automatically detect URL change, new tab opened, or significant DOM update (modal opened, route changed) and include the fresh `snapshotId` + updated ref-tagged snapshot in the response.
  - If a click opens a new tab (`target="_blank"`), report the new tab's ID/index and return its snapshot.
- **`snapshotId` parameter across all tools**:
  - Make `snapshotId` **optional** (defaulting to the target tab's latest snapshot). If provided and stale, return a clear error plus the latest snapshot ID.

### 2.4 Upgrade `browser_type` (Clear + Native `<select>` Support)
**Requirement:**
- Add `clear` (boolean, default `false` for backward compatibility, or replace-on-true): Selects all and clears existing input text (works on standard inputs and React/Vue controlled inputs + `contenteditable`).
- Support `<select>` and ARIA `combobox` elements: passing `text` selects the matching option by label or `value` and dispatches `input` + `change` events.
- Add optional `tab` parameter.

### 2.5 Upgrade `browser_read` (Element Scoping & Pagination)
**Problem:** `browser_read()` currently takes no arguments and cannot read a specific container or paginate past truncation.
**Requirement:**
- Add optional parameters:
  - `ref` (string, optional): Read visible text of only that element/subtree (e.g., a table, article body, email thread, or dialog).
  - `selector` (string, optional): CSS selector fallback if no snapshot ref is held.
  - `offset` (integer, default `0`): 0-based character offset.
  - `max_chars` (integer, default `20000`, max `50000`): Maximum characters returned.
  - `format` (enum: `"text" | "markdown"`, default `"text"`).
  - `tab` (string | integer, optional): Target tab without switching active view.
- **Output:** When truncated, explicitly include `next_offset` and `total_chars` so the agent knows how to continue reading.

### 2.6 Per-Call Tab Targeting & Background Agent Tab Isolation
**Problem:** Every tool mutates the single active tab shown in `/view`, colliding with what the user is browsing.
**Requirement:**
- Assign every open tab a stable `tabId` (string) in `browser_tabs(action="list")`, alongside `index`, `title`, `url`, `active`, and `owner` (`"user" | "agent"`).
- Support an optional `tab` parameter (`tabId`, numeric `index`, `"active"`, or `"agent"`) on:
  `browser_navigate`, `browser_snapshot`, `browser_read`, `browser_click`, `browser_type`, `browser_fill`, `browser_press`, `browser_scroll`, `screenshot`, `browser_pdf`.
- Add `background: boolean` on `browser_tabs(action="new")` and `browser_navigate` so an agent can open/operate on its own tab without switching the user's active tab in `/view`.

### 2.7 Upgrade `screenshot` (Inline Vision, Cropped Regions, Element & Full-Page)
**Problem:** `screenshot` currently only saves the viewport PNG to the workspace, without region cropping, scaling, element capture, or returning inline image content directly to the model.
**Requirement:**
- Add parameters:
  - `return_image` (boolean, default `true`): Return MCP `image` content (base64 PNG/JPEG) directly in the tool response so vision-capable agents see the page immediately, in addition to saving to `path` if desired (or `save: boolean`, default `true`).
  - `max_edge` (integer, default `1280`, `0` for native resolution): Resize long edge to save vision tokens; return `{ width, height, scale_factor }` so coordinate clicks map accurately.
  - `region` (`{ x, y, w, h }`, optional): Capture a high-resolution crop (in coordinates of the previous scaled screenshot or viewport).
  - `ref` (string, optional): Capture a specific element by snapshot ref.
  - `full_page` (boolean, default `false`): Capture full scrollable page height.
  - `tab` (string | integer, optional): Capture a specific tab.

---

## 3. Priority 2 — Capabilities to Make Boxy Strictly *More Capable* Than `box`

### 3.1 New Tool: `browser_wait` (Deterministic SPA Synchronization)
Eliminates guessing and wasted polling loops on dynamic sites.
- **Parameters:** `selector?`, `text?`, `text_gone?`, `url_includes?`, `state?: "visible" | "hidden" | "attached" | "enabled"`, `network_idle?: boolean`, `timeout_s?: number` (default `15`, max `60`), `tab?`.
- **Output:** Matched condition + optional fresh snapshot.

### 3.2 New Tool: `browser_upload` (Workspace File Upload)
- **Parameters:** `ref` (file input or button that triggers a file chooser), `paths` (array of workspace file paths), `snapshotId?`, `tab?`.
- Uses Playwright's `setInputFiles` / `waitForEvent('filechooser')` so agents can upload generated PDFs, CSVs, or images directly from the Boxy workspace without OS file dialogs.

### 3.3 Enhanced Pointer & Canvas Fallback (`browser_hover`, `browser_drag`, Coordinate Click)
- Add `x, y` optional fallback to `browser_click` (mapped against last `screenshot` dimensions) + `button?: "left" | "right" | "middle"`, `double_click?: boolean`, `modifiers?: ("Alt"|"Control"|"Meta"|"Shift")[]`. Enables interacting with Canvas, WebGL, maps, charts, and non-ARIA custom widgets that ref-only snapshots cannot address.
- Add `browser_hover(ref | x,y, tab?)` (reveals hover menus/tooltips and returns updated snapshot).
- Add `browser_drag(from_ref | from_xy, to_ref | to_xy, tab?)` (drag-and-drop sliders, kanban cards, file dropzones).

### 3.4 Iframe & Open Shadow DOM Penetration
- Ensure `browser_snapshot` traverses **open Shadow DOM** and **visible iframes** (including payment/embed/widget frames), prefixing frame refs deterministically (e.g., `f1:e4`) so `browser_click`, `browser_type`, `browser_fill`, and `browser_read` work seamlessly inside iframes and web components.

### 3.5 Browser Download Interception & Workspace Integration
- Automatically intercept Playwright `download` events triggered by `browser_click` / `browser_navigate`.
- Save downloaded files to `downloads/<suggestedFilename>` in the Boxy workspace and return `{ downloaded_file, size_bytes, mime_type }` directly in the triggering tool's response (so the agent can immediately inspect via `shell`/`read_file` or share via `share`).

### 3.6 Dialog Handling (`alert` / `confirm` / `prompt`)
- Automatically capture JS dialogs so they never hang Playwright actions.
- Expose `browser_dialog(action: "accept" | "dismiss", prompt_text?)` or `on_dialog` handling, and always surface any triggered dialog message in the tool response.

### 3.7 New Tool: `browser_eval` (Structured Data Extraction)
- **Parameters:** `expression` (string: JS function/expression run in page context), `arg?` (JSON value), `tab?`, `timeout_s?` (default `10`).
- Returns JSON-serialized result (capped at e.g. 50 KB). Ideal for extracting structured tables, pagination metadata, or DOM attributes cleanly in one call instead of parsing 20 KB of raw text.

### 3.8 Auth & Cookie Portability (`browser_storage`)
- Add `browser_storage(action: "export_cookies" | "import_cookies" | "list_domains" | "clear_domain", domain?, path?)` so users/agents can back up or import Netscape/JSON cookies (e.g., exported from a local browser) into OpenBoxy's persistent profile without manual re-login. (Never print secret cookie values to chat by default—write/read via workspace files with `0600` perms.)

### 3.9 MCP Server `instructions` & Tool-Use Guidance
- Currently OpenBoxy returns `instructions: null` in the MCP `initialize` response.
- Populate `instructions` with concise, high-signal routing rules so every connected AI client automatically uses the fastest tool tier:
  1. Read-only lookup on a URL → `browser_fetch` (don't disturb active tab).
  2. Multi-field form → `browser_fill` (single call).
  3. Inspecting SPA data/APIs → `browser_network_log(only_api=true)` or `browser_eval`.
  4. Login / 2FA / CAPTCHA / Checkout → `request_human_control`.
  5. Visual verification or Canvas UI → `screenshot(return_image=true)` + region zoom.
  6. Media / articles / sharing → `download_media`, `save_article`, `share`, `publish_app`.

---

## 4. Non-Functional & Compatibility Requirements
1. **100% Backward Compatibility:** Existing calls with the current parameter sets (e.g., `browser_click(ref, snapshotId)`, `browser_read()`, `browser_navigate(url)`, `screenshot(path)`) must continue to work without breaking existing prompts or clients.
2. **Token Efficiency:**
   - Prune empty/decorative nodes from `browser_snapshot`; include `role`, accessible `name`, `value`/`checked`/`selected`/`disabled`, and `<select>` option values cleanly.
   - Cap snapshot & text outputs with explicit truncation markers and pagination offsets.
3. **Reliability:**
   - Auto-scroll target elements into view before clicking/typing; retry transient Playwright "element detached / intercepted" errors once before failing.
   - All tools must enforce hard timeouts so a hung tab never blocks the MCP server.

---

## 5. Verification / Acceptance Test Suite
1. **Non-disruptive read:** Open page A in `/view`; call `browser_fetch(page B)` (logged-in site). Confirm page B's authenticated content is returned and `/view` remains untouched on page A with no leaked tab.
2. **One-shot form fill:** Navigate to a form containing text inputs, a `<select>`, a checkbox, and a Submit button. Call `browser_fill` once; confirm all fields set, form submitted, and post-submit snapshot returned.
3. **Zero-extra-turn browsing:** `browser_navigate` → `browser_click` → `browser_type(clear=true, submit=true)` works in 3 calls total without any separate `browser_snapshot` calls.
4. **Long page & scoped read:** Call `browser_read(ref=...)` on a specific table/section, then paginate a >25 KB page via `offset` until complete.
5. **Iframe & file upload:** Upload a workspace file via `browser_upload` and interact with an element inside an iframe + open Shadow DOM.
6. **Download interception:** Click a CSV/PDF download link and verify the file lands in `downloads/` and is reported in the `browser_click` response.
7. **Visual zoom & canvas click:** Call `screenshot(max_edge=1024)` → `screenshot(region=...)` → `browser_click(x, y)` on a canvas button.