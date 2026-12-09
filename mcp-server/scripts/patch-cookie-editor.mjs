import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const extDir = process.argv[2];
if (!extDir) {
  console.error("Usage: bun patch-cookie-editor.mjs <extDir>");
  process.exit(1);
}

// 1. Promote <all_urls> to host_permissions so no hidden Chrome permission popup blocks cookie access
const manifestPath = path.join(extDir, "manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
manifest.host_permissions = ["<all_urls>"];
delete manifest.optional_host_permissions;
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

// 2. Patch cookieHandlerPopup.js to support ?targetUrl=... (and fallback to latest http(s) tab + inline URL bar)
const popupHandlerPath = path.join(extDir, "interface/popup/cookieHandlerPopup.js");
const patchedHandler = `import { GenericCookieHandler } from '../lib/genericCookieHandler.js';

export class CookieHandlerPopup extends GenericCookieHandler {
  constructor(browserDetector) {
    super(browserDetector);
    this.isReady = false;
    this.currentTabId = null;
    this.lockedUrl = new URLSearchParams(window.location.search).get('targetUrl') || '';
    this.resolveInitialTarget();
  }

  resolveInitialTarget = async () => {
    const api = this.browserDetector.getApi();
    let chosen = null;
    try {
      const tabs = await new Promise((resolve) => {
        if (this.browserDetector.supportsPromises()) {
          api.tabs.query({ currentWindow: true }).then(resolve, () => resolve([]));
        } else {
          api.tabs.query({ currentWindow: true }, (t) => resolve(t || []));
        }
      });
      if (this.lockedUrl) {
        const match = (tabs || []).find((t) => t.url === this.lockedUrl);
        chosen = match || { id: -1, url: this.lockedUrl, cookieStoreId: '0' };
      } else {
        const httpTabs = (tabs || []).filter(
          (t) =>
            t &&
            typeof t.url === 'string' &&
            /^https?:\\/\\//i.test(t.url) &&
            !t.url.includes('/bookmarks?user=') &&
            !t.url.endsWith('/bookmarks'),
        );
        chosen = httpTabs.length > 0 ? httpTabs[httpTabs.length - 1] : { id: -1, url: 'https://example.com/', cookieStoreId: '0' };
      }
    } catch {
      chosen = { id: -1, url: this.lockedUrl || 'https://example.com/', cookieStoreId: '0' };
    }
    this.init([chosen]);
    this.mountTargetBar();
  };

  mountTargetBar = () => {
    const inject = () => {
      const pageTitle = document.getElementById('pageTitle');
      if (!pageTitle || document.getElementById('obx-target-bar')) return;
      const bar = document.createElement('form');
      bar.id = 'obx-target-bar';
      bar.innerHTML =
        '<span class="obx-lbl">Site:</span>' +
        '<input id="obx-target-input" type="text" spellcheck="false" placeholder="https://example.com" />' +
        '<button type="submit">Load</button>';
      const input = bar.querySelector('#obx-target-input');
      input.value = (this.currentTab && this.currentTab.url) || '';
      bar.addEventListener('submit', (e) => {
        e.preventDefault();
        let next = (input.value || '').trim();
        if (!next) return;
        if (!/^https?:\\/\\//i.test(next)) next = 'https://' + next;
        input.value = next;
        this.lockedUrl = next;
        this.currentTab = { id: -1, url: next, cookieStoreId: (this.currentTab && this.currentTab.cookieStoreId) || '0' };
        const nextQs = new URLSearchParams(window.location.search);
        nextQs.set('targetUrl', next);
        history.replaceState(null, '', window.location.pathname + '?' + nextQs.toString());
        if (this.isReady) this.emit('cookiesChanged');
      });
      pageTitle.insertAdjacentElement('afterend', bar);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', inject);
    } else {
      inject();
    }
  };

  init = (tabInfo) => {
    const t = (tabInfo && tabInfo[0]) || { id: -1, url: 'https://example.com/', cookieStoreId: '0' };
    this.currentTabId = t.id;
    this.currentTab = { ...t, cookieStoreId: t.cookieStoreId || '0' };
    const api = this.browserDetector.getApi();
    if (!this.browserDetector.isSafari()) {
      api.cookies.onChanged.addListener(this.onCookiesChanged);
    }
    this.emit('ready');
    this.isReady = true;
  };

  onCookiesChanged = (changeInfo) => {
    if (!this.currentTab || !this.currentTab.url) return;
    const rawDomain = changeInfo.cookie.domain || '';
    const domain = rawDomain.startsWith('.') ? rawDomain.substring(1) : rawDomain;
    if (
      this.currentTab.url.indexOf(domain) !== -1 &&
      changeInfo.cookie.storeId === (this.currentTab.cookieStoreId || '0')
    ) {
      this.emit('cookiesChanged', changeInfo);
    }
  };
}
`;
writeFileSync(popupHandlerPath, patchedHandler, "utf8");

// 3. Patch copyText() in cookie-list.js so exported JSON/Header/Netscape cookies sync to Boxy's local clipboard
const cookieListJsPath = path.join(extDir, "interface/popup/cookie-list.js");
let cookieListJs = readFileSync(cookieListJsPath, "utf8");
if (!cookieListJs.includes("__obxExportedText")) {
  cookieListJs = cookieListJs.replace(
    "function copyText(text) {",
    "function copyText(text) {\n    window.__obxExportedText = text;\n    window.__obxExportSeq = (window.__obxExportSeq || 0) + 1;",
  );
  writeFileSync(cookieListJsPath, cookieListJs, "utf8");
}

// 4. Improve layout when Cookie-Editor is rendered inside a full browser tab
const stylePath = path.join(extDir, "interface/popup/style.css");
let styleCss = readFileSync(stylePath, "utf8");
if (!styleCss.includes("#obx-target-bar")) {
  styleCss += `
/* OpenBoxy full-tab enhancements */
html, body {
  height: 100vh !important;
}
body {
  max-width: 820px;
  width: 100%;
  margin: 0 auto !important;
  border-left: 1px solid rgba(128, 128, 128, 0.22);
  border-right: 1px solid rgba(128, 128, 128, 0.22);
}
#ad-container {
  display: none !important;
}
#cookie-container {
  flex: 1 1 auto !important;
  max-height: none !important;
}
#obx-target-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  background: var(--secondary-surface-color, rgba(128,128,128,0.1));
  border-bottom: 1px solid rgba(128, 128, 128, 0.22);
}
#obx-target-bar .obx-lbl {
  font-weight: 600;
  font-size: 12px;
  opacity: 0.8;
}
#obx-target-bar input {
  flex: 1;
  min-width: 0;
  padding: 5px 8px;
  border-radius: 4px;
  border: 1px solid rgba(128, 128, 128, 0.35);
  background: var(--primary-surface-color, #fff);
  color: var(--primary-text-color, #111);
  font-size: 12.5px;
}
#obx-target-bar button {
  padding: 5px 12px;
  border-radius: 4px;
  border: 1px solid rgba(128, 128, 128, 0.35);
  background: var(--primary-link-color, #2563eb);
  color: #fff;
  font-weight: 600;
  font-size: 12px;
  cursor: pointer;
}
`;
  writeFileSync(stylePath, styleCss, "utf8");
}
console.log("[patch-cookie-editor] Patched Cookie-Editor in", extDir);
