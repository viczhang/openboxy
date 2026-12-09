import assert from "node:assert/strict";
import { existsSync, rmSync, statSync } from "node:fs";
import path from "node:path";

const TEST_USER = `verify_mcp_${Date.now()}`;
const BASE_MCP = `http://127.0.0.1:${process.env.MCP_PORT || 3100}/mcp?user=${encodeURIComponent(TEST_USER)}`;

let rpcId = 0;

async function mcpRpc<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
  const id = ++rpcId;
  const res = await fetch(BASE_MCP, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} calling ${method}: ${text}`);
  }
  const parsed = JSON.parse(text) as { result?: T; error?: { code: number; message: string } };
  if (parsed.error) {
    throw new Error(`RPC error (${parsed.error.code}) in ${method}: ${parsed.error.message}`);
  }
  return parsed.result as T;
}

type ToolContent = Array<{ type: string; text?: string; data?: string; mimeType?: string }>;

async function callTool<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ json: T; rawContent: ToolContent }> {
  const res = await mcpRpc<{ content: ToolContent; isError?: boolean }>("tools/call", {
    name,
    arguments: args,
  });
  if (res.isError) {
    const errText = res.content.map((c) => c.text || "").join("\n");
    throw new Error(`Tool ${name} returned error: ${errText}`);
  }
  const textPart = res.content.find((c) => c.type === "text")?.text || "{}";
  return {
    json: JSON.parse(textPart) as T,
    rawContent: res.content,
  };
}

function startFixtureServer() {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);

      if (url.pathname === "/page-a") {
        return new Response(
          `<!doctype html><html><head><title>Page A</title></head><body><h1>Active Tab A</h1><p>This stays active.</p></body></html>`,
          { headers: { "Content-Type": "text/html" } },
        );
      }

      if (url.pathname === "/auth-set") {
        return new Response(
          `<!doctype html><html><head><title>Auth Set</title></head><body><h1>Logged In</h1></body></html>`,
          {
            headers: {
              "Content-Type": "text/html",
              "Set-Cookie": "obx_session=secret_token_12345; Path=/; HttpOnly",
            },
          },
        );
      }

      if (url.pathname === "/auth-secret") {
        const cookie = req.headers.get("cookie") || "";
        if (!cookie.includes("obx_session=secret_token_12345")) {
          return new Response("Forbidden", { status: 403 });
        }
        return new Response(
          `<!doctype html><html><head><title>Secret Page</title></head><body><main><h2>Authenticated Secret</h2><p>SECRET_VALUE_98765</p></main></body></html>`,
          { headers: { "Content-Type": "text/html" } },
        );
      }

      if (url.pathname === "/form") {
        return new Response(
          `<!doctype html><html><head><title>Batch Form</title></head><body>
            <form id="f">
              <label for="uname">Username</label>
              <input id="uname" name="username" type="text" value="old_name" />
              <label for="role">Role</label>
              <select id="role" name="role">
                <option value="viewer">Viewer</option>
                <option value="admin">Administrator</option>
              </select>
              <label for="tags">Tags</label>
              <select id="tags" multiple>
                <option value="alpha">Alpha</option>
                <option value="beta">Beta</option>
                <option value="gamma">Gamma</option>
              </select>
              <label><input id="agree" type="checkbox" /> Agree Terms</label>
              <label><input id="plan_pro" name="plan" type="radio" value="pro" /> Pro Plan</label>
              <button id="notif_switch" type="button" role="switch" aria-checked="false" aria-label="Notifications"
                onclick="this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true'))">Toggle</button>
              <button id="submit_btn" type="submit">Submit Form</button>
            </form>
            <pre id="out"></pre>
            <script>
              document.getElementById('f').addEventListener('submit', (e) => {
                e.preventDefault();
                const res = {
                  username: document.getElementById('uname').value,
                  role: document.getElementById('role').value,
                  tags: Array.from(document.getElementById('tags').selectedOptions).map(o => o.value),
                  agree: document.getElementById('agree').checked,
                  plan_pro: document.getElementById('plan_pro').checked,
                  notifications: document.getElementById('notif_switch').getAttribute('aria-checked') === 'true',
                };
                document.getElementById('out').textContent = 'SUBMITTED:' + JSON.stringify(res);
              });
            </script>
          </body></html>`,
          { headers: { "Content-Type": "text/html" } },
        );
      }

      if (url.pathname === "/nav-start") {
        return new Response(
          `<!doctype html><html><head><title>Nav Start</title></head><body>
            <h1>Step 1</h1>
            <a href="/nav-mid">Go To Mid</a>
          </body></html>`,
          { headers: { "Content-Type": "text/html" } },
        );
      }

      if (url.pathname === "/nav-mid") {
        return new Response(
          `<!doctype html><html><head><title>Nav Mid</title></head><body>
            <h1>Step 2</h1>
            <a href="/nav-end" target="_blank">Open End Tab</a>
            <article id="summary">MID_CONTENT_READY</article>
          </body></html>`,
          { headers: { "Content-Type": "text/html" } },
        );
      }

      if (url.pathname === "/nav-end") {
        return new Response(
          `<!doctype html><html><head><title>Nav End</title></head><body><h1>End Page Opened</h1></body></html>`,
          { headers: { "Content-Type": "text/html" } },
        );
      }

      if (url.pathname === "/long-article") {
        const chunk = "This is a detailed paragraph about OpenBoxy autonomous cloud browsing and verification. ".repeat(15);
        const bodyParas = Array.from({ length: 65 }, (_, i) => `<p>Section ${i + 1}: ${chunk}</p>`).join("\n");
        return new Response(
          `<!doctype html><html><head><title>Long Article</title></head><body>
            <nav><a href="/">Ignored Nav</a></nav>
            <article id="article">
              <h1>Architecture Guide</h1>
              <ul><li>First point</li><li>Second point</li></ul>
              <table><tr><th>Name</th><th>Value</th></tr><tr><td>Mode</td><td>Fast</td></tr></table>
              ${bodyParas}
            </article>
          </body></html>`,
          { headers: { "Content-Type": "text/html" } },
        );
      }

      if (url.pathname === "/iframe-child") {
        return new Response(
          `<!doctype html><html><head><title>Child Frame</title></head><body>
            <button id="frame_btn" onclick="document.getElementById('fstatus').textContent='IFRAME_CLICKED'">Click Inside Frame</button>
            <div id="fstatus">waiting</div>
          </body></html>`,
          { headers: { "Content-Type": "text/html" } },
        );
      }

      if (url.pathname === "/shadow-iframe") {
        return new Response(
          `<!doctype html><html><head><title>Shadow & Iframe</title></head><body>
            <div id="shadow-host"></div>
            <iframe src="/iframe-child" style="width:300px;height:120px;border:1px solid #ccc;"></iframe>
            <div>
              <input id="direct_file" type="file" />
              <input id="hidden_file" type="file" style="display:none" />
              <button id="custom_upload_btn" onclick="document.getElementById('hidden_file').click()">Upload via Button</button>
            </div>
            <div id="upload_status">none</div>
            <script>
              const host = document.getElementById('shadow-host');
              const sr = host.attachShadow({ mode: 'open' });
              sr.innerHTML = '<input id="shadow_inp" type="text" placeholder="Shadow Input" /><span id="shadow_echo"></span>';
              sr.getElementById('shadow_inp').addEventListener('input', (e) => {
                sr.getElementById('shadow_echo').textContent = 'SHADOW:' + e.target.value;
              });
              document.getElementById('direct_file').addEventListener('change', (e) => {
                const f = e.target.files[0];
                document.getElementById('upload_status').textContent = 'DIRECT:' + (f ? f.name : '');
              });
              document.getElementById('hidden_file').addEventListener('change', (e) => {
                const f = e.target.files[0];
                document.getElementById('upload_status').textContent = 'CUSTOM:' + (f ? f.name : '');
              });
            </script>
          </body></html>`,
          { headers: { "Content-Type": "text/html" } },
        );
      }

      if (url.pathname === "/download-page") {
        return new Response(
          `<!doctype html><html><head><title>Downloads</title></head><body>
            <a id="dl_link" href="/file-report.txt" download="report.txt">Download Report</a>
          </body></html>`,
          { headers: { "Content-Type": "text/html" } },
        );
      }

      if (url.pathname === "/file-report.txt") {
        return new Response("OpenBoxy Verification Report\nOK=true\n", {
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Disposition": 'attachment; filename="report.txt"',
          },
        });
      }

      if (url.pathname === "/canvas-page") {
        return new Response(
          `<!doctype html><html><head><title>Canvas & Drag</title>
            <style>body{margin:0;padding:0;} canvas{display:block;border:0;} #drag_src,#drag_dst{width:60px;height:40px;position:absolute;top:320px;background:#ddd;} #drag_src{left:20px;} #drag_dst{left:220px;}</style>
          </head><body>
            <canvas id="c" width="400" height="300"></canvas>
            <div id="coords">none</div>
            <div id="drag_src">Src</div>
            <div id="drag_dst">Dst</div>
            <div id="drag_status">not_dropped</div>
            <script>
              const c = document.getElementById('c');
              const ctx = c.getContext('2d');
              ctx.fillStyle = '#eee';
              ctx.fillRect(0, 0, 400, 300);
              ctx.fillStyle = '#e11d48';
              ctx.fillRect(160, 110, 80, 80); // center = (200, 150)
              c.addEventListener('click', (e) => {
                const r = c.getBoundingClientRect();
                const x = Math.round(e.clientX - r.left);
                const y = Math.round(e.clientY - r.top);
                document.getElementById('coords').textContent = x + ',' + y;
              });
              let dragging = false;
              document.getElementById('drag_src').addEventListener('mousedown', () => { dragging = true; });
              const dst = document.getElementById('drag_dst');
              dst.addEventListener('mouseup', () => {
                if (dragging) document.getElementById('drag_status').textContent = 'MOUSE_UP_ON_DST';
                dragging = false;
              });
            </script>
          </body></html>`,
          { headers: { "Content-Type": "text/html" } },
        );
      }

      if (url.pathname === "/async-dialog") {
        return new Response(
          `<!doctype html><html><head><title>Async & Dialogs</title></head><body>
            <div id="delayed" style="display:none">LOADED_ASYNC</div>
            <button id="hover_btn" onmouseenter="document.getElementById('hover_menu').style.display='block'">Hover Me</button>
            <div id="hover_menu" style="display:none"><button id="menu_item">Revealed Menu Item</button></div>
            <button id="alert_btn" onclick="alert('Hello Alert'); document.getElementById('dlg_out').textContent='ALERT_DONE'">Trigger Alert</button>
            <button id="prompt_btn" onclick="const v = prompt('Enter secret:'); document.getElementById('dlg_out').textContent='PROMPT:' + v">Trigger Prompt</button>
            <div id="dlg_out">idle</div>
            <script>
              setTimeout(() => {
                const d = document.getElementById('delayed');
                d.style.display = 'block';
              }, 350);
            </script>
          </body></html>`,
          { headers: { "Content-Type": "text/html" } },
        );
      }

      return new Response("Not Found", { status: 404 });
    },
  });
}

async function main() {
  const srv = startFixtureServer();
  const base = `http://127.0.0.1:${srv.port}`;
  console.log(`[verify] Fixture server listening on ${base}, user=${TEST_USER}`);

  try {
    // 0. Initialize + instructions + tool list
    const init = await mcpRpc<{ instructions?: string; serverInfo: { name: string; version: string } }>("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "openboxy-verifier", version: "1.0.0" },
    });
    assert.ok(init.instructions && init.instructions.length > 50, "MCP server instructions should be non-empty");
    const toolsList = await mcpRpc<{ tools: Array<{ name: string }> }>("tools/list");
    const toolNames = new Set(toolsList.tools.map((t) => t.name));
    for (const reqTool of [
      "browser_fetch",
      "browser_navigate",
      "browser_snapshot",
      "browser_read",
      "browser_click",
      "browser_type",
      "browser_fill",
      "browser_press",
      "browser_scroll",
      "browser_hover",
      "browser_drag",
      "browser_wait",
      "browser_upload",
      "browser_dialog",
      "browser_eval",
      "browser_storage",
      "screenshot",
      "browser_tabs",
      "browser_pdf",
    ]) {
      assert.ok(toolNames.has(reqTool), `Missing expected MCP tool: ${reqTool}`);
    }
    console.log(`[PASS] 0. MCP initialize instructions + all ${toolNames.size} tools registered`);

    // 1. Non-disruptive browser_fetch (§5.1) + cookie sharing + background tab isolation (§2.6)
    await callTool("browser_navigate", { url: `${base}/auth-set` });
    await callTool("browser_navigate", { url: `${base}/page-a` });
    const tabsBefore = (await callTool<{ tabs: Array<{ url: string; tabId: string; owner: string; active: boolean }> }>("browser_tabs", { action: "list" })).json.tabs;
    assert.equal(tabsBefore.length, 1, "Expected 1 visible tab before browser_fetch");
    assert.ok(tabsBefore[0]!.tabId.startsWith("t"), "Expected stable tabId");
    assert.equal(tabsBefore[0]!.owner, "user");

    const fetched = (
      await callTool<{
        title: string;
        final_url: string;
        status_code: number;
        content: string;
        total_chars: number;
      }>("browser_fetch", { url: `${base}/auth-secret`, format: "text" })
    ).json;
    assert.equal(fetched.status_code, 200);
    assert.ok(fetched.content.includes("SECRET_VALUE_98765"), "browser_fetch should inherit session cookies");

    const tabsAfterFetch = (await callTool<{ tabs: Array<{ url: string }> }>("browser_tabs", { action: "list" })).json.tabs;
    assert.equal(tabsAfterFetch.length, 1, "browser_fetch temp tab must be closed cleanly");
    assert.ok(tabsAfterFetch[0]!.url.includes("/page-a"), "Active tab must remain /page-a");

    // Background agent tab test
    const bgNav = (
      await callTool<{ url: string; tabId: string; snapshotId: number }>("browser_navigate", {
        url: `${base}/nav-end`,
        background: true,
      })
    ).json;
    const tabsWithBg = (await callTool<{ tabs: Array<{ url: string; owner: string; active: boolean; tabId: string }> }>("browser_tabs", { action: "list" })).json.tabs;
    assert.equal(tabsWithBg.length, 2);
    const activeTabNow = tabsWithBg.find((t) => t.active)!;
    const bgTab = tabsWithBg.find((t) => t.tabId === bgNav.tabId)!;
    assert.ok(activeTabNow.url.includes("/page-a"), "Background navigate must not steal active /view focus");
    assert.equal(bgTab.owner, "agent");
    await callTool("browser_tabs", { action: "close", tab: bgTab.tabId });
    console.log("[PASS] 1. Non-disruptive browser_fetch (cookie reuse + temp cleanup) & background agent tab isolation");

    // 2. One-shot browser_fill (§5.2)
    const formNav = (
      await callTool<{
        snapshotId: number;
        elements: Array<{ ref: string; tag: string; role: string; name: string; type?: string; options?: Array<{ value: string; label: string }> }>;
      }>("browser_navigate", { url: `${base}/form` })
    ).json;
    assert.ok(formNav.snapshotId > 0 && formNav.elements.length >= 6, "browser_navigate must auto-snapshot");
    const selectEl = formNav.elements.find((e) => e.tag === "select" && e.type === "select-one");
    assert.ok(selectEl && selectEl.options && selectEl.options.length === 2, "Snapshot should capture <select> options");

    const unameRef = formNav.elements.find((e) => e.tag === "input" && e.type === "text")!.ref;
    const roleRef = formNav.elements.find((e) => e.tag === "select" && e.type === "select-one")!.ref;
    const tagsRef = formNav.elements.find((e) => e.tag === "select" && e.type === "select-multiple")!.ref;
    const agreeRef = formNav.elements.find((e) => e.type === "checkbox")!.ref;
    const proRef = formNav.elements.find((e) => e.type === "radio")!.ref;
    const switchRef = formNav.elements.find((e) => e.role === "switch")!.ref;
    const submitRef = formNav.elements.find((e) => e.tag === "button" && e.name.includes("Submit Form"))!.ref;

    const fillRes = (
      await callTool<{ ok: boolean; snapshotId?: number; url: string }>("browser_fill", {
        fields: [
          { ref: unameRef, value: "alice_admin" },
          { ref: roleRef, value: "Administrator" },
          { ref: tagsRef, value: ["Alpha", "gamma"] },
          { ref: agreeRef, value: true },
          { ref: proRef, value: true },
          { ref: switchRef, value: true },
        ],
        click: submitRef,
      })
    ).json;
    assert.equal(fillRes.ok, true);
    assert.ok(typeof fillRes.snapshotId === "number", "browser_fill must return fresh snapshotId");

    const formRead = (await callTool<{ content: string }>("browser_read", { selector: "#out" })).json;
    assert.ok(
      formRead.content.includes(
        'SUBMITTED:{"username":"alice_admin","role":"admin","tags":["alpha","gamma"],"agree":true,"plan_pro":true,"notifications":true}',
      ),
      `Unexpected form output: ${formRead.content}`,
    );
    console.log("[PASS] 2. One-shot browser_fill across text, select, multi-select, checkbox, radio, ARIA switch + click submit");

    // 3. Three-call browsing flow with zero separate browser_snapshot and zero snapshotId (§5.3)
    const nav1 = (await callTool<{ elements: Array<{ ref: string; name: string }> }>("browser_navigate", { url: `${base}/nav-start` })).json;
    const midLinkRef = nav1.elements.find((e) => e.name.includes("Go To Mid"))!.ref;
    const click1 = (await callTool<{ url: string; elements?: Array<{ ref: string; name: string }> }>("browser_click", { ref: midLinkRef })).json;
    assert.ok(click1.url.includes("/nav-mid"), "Click should navigate to /nav-mid");
    assert.ok(Array.isArray(click1.elements) && click1.elements.length > 0, "browser_click should auto-snapshot on URL change");

    const endLinkRef = click1.elements!.find((e) => e.name.includes("Open End Tab"))!.ref;
    const clickBlank = (
      await callTool<{ new_tab?: { tabId: string; url: string } }>("browser_click", { ref: endLinkRef })
    ).json;
    assert.ok(clickBlank.new_tab && clickBlank.new_tab.url.includes("/nav-end"), "target=_blank should report new_tab");
    const readEnd = (await callTool<{ content: string }>("browser_read", { tab: clickBlank.new_tab!.tabId })).json;
    assert.ok(readEnd.content.includes("End Page Opened"));
    await callTool("browser_tabs", { action: "close", tab: clickBlank.new_tab!.tabId });
    console.log("[PASS] 3. Zero-extra-turn auto-snapshot navigation + target=_blank detection");

    // 4. Scoped & paginated Markdown browser_read (§5.4)
    await callTool("browser_navigate", { url: `${base}/long-article`, include_snapshot: false });
    const page1 = (
      await callTool<{ content: string; total_chars: number; next_offset?: number }>("browser_read", {
        selector: "#article",
        format: "markdown",
        max_chars: 1500,
        offset: 0,
      })
    ).json;
    assert.ok(!page1.content.includes("Ignored Nav"), "selector='#article' must exclude nav");
    assert.ok(page1.content.includes("# Architecture Guide"), "Markdown headings preserved");
    assert.ok(page1.content.includes("| Name | Value |"), "Markdown tables preserved");
    assert.equal(page1.next_offset, 1500);
    assert.ok(page1.total_chars > 50_000, `Expected >50KB article, got ${page1.total_chars}`);

    const page2 = (
      await callTool<{ content: string; next_offset?: number }>("browser_read", {
        selector: "#article",
        format: "markdown",
        max_chars: 1500,
        offset: page1.next_offset!,
      })
    ).json;
    assert.ok(page2.content.length > 0 && page2.content !== page1.content, "Second page should advance cleanly");
    console.log("[PASS] 4. Scoped & paginated Markdown browser_read");

    // 5. Shadow DOM + Iframe + browser_upload (§5.5)
    await callTool("write_file", { path: "uploads/test-doc.txt", content: "hello-upload-payload" });
    const siNav = (
      await callTool<{ elements: Array<{ ref: string; name: string; frame?: string; id?: string }> }>(
        "browser_navigate",
        { url: `${base}/shadow-iframe` },
      )
    ).json;

    const shadowInput = siNav.elements.find((e) => e.name.includes("Shadow Input"));
    const iframeBtn = siNav.elements.find((e) => e.frame && e.name.includes("Click Inside Frame"));
    const directFile = siNav.elements.find((e) => e.type === "file");
    const customUploadBtn = siNav.elements.find((e) => e.name.includes("Upload via Button"));
    assert.ok(shadowInput, "Should capture open Shadow DOM input");
    assert.ok(iframeBtn && iframeBtn.ref.startsWith("f1:"), `Should capture iframe element with f1: prefix, got ${iframeBtn?.ref}`);
    assert.ok(directFile && customUploadBtn, "Should capture file input and custom upload button");

    await callTool("browser_type", { ref: shadowInput.ref, text: "works-in-shadow", clear: true });
    await callTool("browser_click", { ref: iframeBtn.ref });

    const upDirect = (
      await callTool<{ ok: boolean; uploaded: string[] }>("browser_upload", {
        ref: directFile.ref,
        paths: ["uploads/test-doc.txt"],
      })
    ).json;
    assert.equal(upDirect.ok, true);
    const afterDirectText = (await callTool<{ content: string }>("browser_read", { selector: "#upload_status" })).json.content;
    assert.ok(afterDirectText.includes("DIRECT:test-doc.txt"), `Expected direct upload status, got ${afterDirectText}`);

    const upCustom = (
      await callTool<{ ok: boolean; uploaded: string[] }>("browser_upload", {
        ref: customUploadBtn.ref,
        paths: ["uploads/test-doc.txt"],
      })
    ).json;
    assert.equal(upCustom.ok, true);
    const afterCustomText = (await callTool<{ content: string }>("browser_read", { selector: "#upload_status" })).json.content;
    assert.ok(afterCustomText.includes("CUSTOM:test-doc.txt"), `Expected custom filechooser upload status, got ${afterCustomText}`);
    console.log("[PASS] 5. Open Shadow DOM + iframe ref (f1:e...) + workspace browser_upload (direct & filechooser)");

    // 6. Download interception (§5.6)
    const dlNav = (await callTool<{ elements: Array<{ ref: string; name: string }> }>("browser_navigate", { url: `${base}/download-page` })).json;
    const dlRef = dlNav.elements.find((e) => e.name.includes("Download Report"))!.ref;
    const dlClick = (
      await callTool<{ downloaded_file?: string; size_bytes?: number; mime_type?: string }>("browser_click", { ref: dlRef })
    ).json;
    assert.ok(dlClick.downloaded_file?.startsWith("downloads/report"), `Expected downloaded_file, got ${JSON.stringify(dlClick)}`);
    assert.ok((dlClick.size_bytes ?? 0) > 20, "Expected size_bytes > 20");
    assert.ok(dlClick.mime_type?.includes("text/plain"), `Expected text/plain mime, got ${dlClick.mime_type}`);
    const dlRead = (await callTool<{ contents: string }>("read_file", { path: dlClick.downloaded_file! })).json;
    assert.ok(dlRead.contents.includes("OpenBoxy Verification Report"));
    console.log("[PASS] 6. Download interception surfaced in browser_click");

    // 7. Visual zoom screenshot (max_edge / region) + scaled canvas browser_click(x,y) + browser_drag (§5.7)
    await callTool("browser_navigate", { url: `${base}/canvas-page` });
    const ssScaled = await callTool<{ width: number; height: number; scale_factor: number; savedPath?: string }>("screenshot", {
      max_edge: 640,
      save: true,
    });
    assert.ok(ssScaled.rawContent.some((c) => c.type === "image"), "screenshot should return inline image");
    assert.equal(ssScaled.json.width, 640);
    assert.equal(ssScaled.json.scale_factor, 0.5);
    assert.ok(ssScaled.json.savedPath, "save: true default should save PNG");

    // Click at image coordinates (100, 75) which maps to canvas CSS (200, 150) at scale_factor=0.5!
    await callTool("browser_click", { x: 100, y: 75 });
    const coordsText = (await callTool<{ content: string }>("browser_read", { selector: "#coords" })).json.content;
    assert.equal(coordsText.trim(), "200,150", `Expected scaled click at 200,150, got ${coordsText}`);

    // Cropped region screenshot + drag
    const ssRegion = await callTool<{ width: number; height: number; scale_factor: number }>("screenshot", {
      region: { x: 160, y: 110, w: 80, h: 80 },
      save: false,
      return_image: true,
    });
    assert.equal(ssRegion.json.width, 80);
    assert.equal(ssRegion.json.height, 80);

    // Click center of cropped 80x80 region (40, 40) -> CSS (160+40, 110+40) = (200, 150)
    await callTool("browser_click", { x: 40, y: 40 });
    const coordsAfterRegion = (await callTool<{ content: string }>("browser_read", { selector: "#coords" })).json.content;
    assert.equal(coordsAfterRegion.trim(), "200,150");

    // Reset screenshot scale to 1:1 viewport and drag from #drag_src to #drag_dst
    await callTool("screenshot", { max_edge: 0, save: false, return_image: false });
    await callTool("browser_drag", { from_x: 50, from_y: 340, to_x: 250, to_y: 340 });
    const dragRes = (await callTool<{ content: string }>("browser_read", { selector: "#drag_status" })).json.content;
    assert.equal(dragRes.trim(), "MOUSE_UP_ON_DST");
    console.log("[PASS] 7. Visual screenshot (max_edge, region, save/return_image) + scaled canvas click + browser_drag");

    // 8. browser_wait, browser_hover, browser_dialog, browser_eval, browser_storage
    const adNav = (await callTool<{ elements: Array<{ ref: string; name: string }> }>("browser_navigate", { url: `${base}/async-dialog` })).json;
    const waited = (await callTool<{ matched: boolean }>("browser_wait", { text: "LOADED_ASYNC", timeout_s: 5 })).json;
    assert.equal(waited.matched, true);

    const hoverBtnRef = adNav.elements.find((e) => e.name.includes("Hover Me"))!.ref;
    const hovered = (await callTool<{ elements?: Array<{ ref: string; name: string }> }>("browser_hover", { ref: hoverBtnRef })).json;
    assert.ok(hovered.elements?.some((e) => e.name.includes("Revealed Menu Item")), "Hover should reveal & auto-snapshot menu item");

    // Hover updated the snapshot because #menu_item became visible in DOM order; read latest refs from hovered.elements
    const latestEls = hovered.elements!;
    const alertBtnRef = latestEls.find((e) => e.name.includes("Trigger Alert"))!.ref;
    const alertClick = (await callTool<{ dialog?: { type: string; message: string; action_taken: string } }>("browser_click", { ref: alertBtnRef })).json;
    assert.equal(alertClick.dialog?.type, "alert");
    assert.equal(alertClick.dialog?.action_taken, "accept");

    await callTool("browser_dialog", { action: "accept", prompt_text: "my_answer_42" });
    const promptBtnRef = latestEls.find((e) => e.name.includes("Trigger Prompt"))!.ref;
    await callTool("browser_click", { ref: promptBtnRef });
    const dlgOut = (await callTool<{ content: string }>("browser_read", { selector: "#dlg_out" })).json.content;
    assert.equal(dlgOut.trim(), "PROMPT:my_answer_42");

    // browser_eval + 50KB truncation
    const evalSimple = (await callTool<{ result: number }>("browser_eval", { expression: "(arg) => arg.a + arg.b", arg: { a: 19, b: 23 } })).json;
    assert.equal(evalSimple.result, 42);
    const evalBig = (await callTool<{ truncated?: boolean }>("browser_eval", { expression: "'x'.repeat(70000)" })).json;
    assert.equal(evalBig.truncated, true);

    // browser_storage round-trip (JSON + Netscape + 0600 perms)
    const domList = (await callTool<{ domains: Array<{ domain: string; count: number }> }>("browser_storage", { action: "list_domains" })).json;
    assert.ok(domList.domains.some((d) => d.domain === "127.0.0.1"), "Should list 127.0.0.1 cookie domain");

    const expJson = (
      await callTool<{ path: string; count: number }>("browser_storage", {
        action: "export_cookies",
        domain: "127.0.0.1",
        path: "cookies/test-export.json",
      })
    ).json;
    assert.ok(expJson.count >= 1);
    const expNetscape = (
      await callTool<{ path: string; format: string; count: number }>("browser_storage", {
        action: "export_cookies",
        domain: "127.0.0.1",
        path: "cookies/test-export.txt",
        format: "netscape",
      })
    ).json;
    assert.equal(expNetscape.format, "netscape");

    const mode = statSync(path.join(process.env.DATA_DIR || "/data", "users", TEST_USER, "workspace", expJson.path)).mode & 0o777;
    assert.equal(mode, 0o600, `Expected 0600 cookie file perms, got ${mode.toString(8)}`);

    await callTool("browser_storage", { action: "clear_domain", domain: "127.0.0.1" });
    const afterClear = (await callTool<{ domains: Array<{ domain: string }> }>("browser_storage", { action: "list_domains" })).json;
    assert.ok(!afterClear.domains.some((d) => d.domain === "127.0.0.1"), "Cookies should be cleared for domain");

    await callTool("browser_storage", { action: "import_cookies", path: "cookies/test-export.txt" });
    const afterImport = (await callTool<{ domains: Array<{ domain: string }> }>("browser_storage", { action: "list_domains" })).json;
    assert.ok(afterImport.domains.some((d) => d.domain === "127.0.0.1"), "Netscape cookie import should restore cookie");

    // Confirm cookie still works in browser_fetch after Netscape clear+import!
    const secretAfterImport = (await callTool<{ content: string; status_code: number }>("browser_fetch", { url: `${base}/auth-secret` })).json;
    assert.equal(secretAfterImport.status_code, 200);
    assert.ok(secretAfterImport.content.includes("SECRET_VALUE_98765"));

    // Backward compatibility checks: default screenshot({}) + explicit snapshotId + stale snapshotId error
    const legacySnap = (await callTool<{ snapshotId: number; elements: Array<{ ref: string; name: string }> }>("browser_snapshot")).json;
    const legacySs = await callTool<{ width: number; height: number; savedPath?: string }>("screenshot", {});
    assert.ok(legacySs.rawContent.some((c) => c.type === "image"), "Default screenshot({}) should return inline image");
    assert.ok(legacySs.json.savedPath, "Default screenshot({}) should save PNG to workspace");

    const explicitClick = (await callTool<{ url: string }>("browser_click", { ref: alertBtnRef, snapshotId: legacySnap.snapshotId })).json;
    assert.ok(explicitClick.url.includes("/async-dialog"));

    let staleRejected = false;
    try {
      await callTool("browser_click", { ref: alertBtnRef, snapshotId: legacySnap.snapshotId - 1 });
    } catch (err) {
      staleRejected = String(err).includes("Stale snapshotId");
    }
    assert.equal(staleRejected, true, "Stale explicit snapshotId should fail with clear error");

    console.log("[PASS] 8. browser_wait, browser_hover, browser_dialog, browser_eval (50KB cap), browser_storage, and backward compatibility");
    console.log("\nALL VERIFICATION CHECKS PASSED!");
  } finally {
    srv.stop(true);
    const userDir = path.join(process.env.DATA_DIR || "/data", "users", TEST_USER);
    if (existsSync(userDir)) {
      rmSync(userDir, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error("[FAIL]", err);
  process.exit(1);
});
