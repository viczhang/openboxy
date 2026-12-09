import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, type BrowserContext, type Dialog, type ElementHandle, type FileChooser, type Frame, type Page } from "patchright";
import {
  collectPageSnapshot,
  extractPageContent,
  getDomFingerprint,
  readPngDimensions,
  resolveRefHandle,
  scrollElementIntoView,
  withRefRetry,
  type DomFingerprint,
  type SnapshotElement,
} from "./browser-dom.ts";
import {
  detectCookieFormat,
  matchCookieDomain,
  normalizeJsonCookies,
  parseNetscapeCookies,
  serializeNetscapeCookies,
} from "./browser-storage.ts";
import { computeChromeExtensionId } from "./plugins.ts";
import { extractReadableArticleHtml } from "./readability.ts";

export type { SnapshotElement };

export type SandboxControlHolder = "agent" | "human";

export type RecordedDownload = {
  downloaded_file: string;
  size_bytes: number;
  mime_type: string;
  at: number;
};

export type RecordedDialog = {
  id: number;
  type: string;
  message: string;
  defaultValue?: string;
  action_taken: "accept" | "dismiss";
  prompt_text?: string;
  auto_handled: boolean;
  at: number;
};

type TabScreenshotMeta = {
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  scaleFactor: number;
  regionOffset: { x: number; y: number };
};

type TabMeta = {
  tabId: string;
  owner: "user" | "agent";
  hidden: boolean;
  snapshotId: number;
  frameMap: Map<string, Frame>;
  lastScreenshot?: TabScreenshotMeta;
  armedDialog: { action: "accept" | "dismiss"; promptText?: string } | null;
  lastDialog: RecordedDialog | null;
  recentDownloads: RecordedDownload[];
  activeDownloadPromises: Set<Promise<void>>;
  suppressFileChooserModal: boolean;
};

export type TabListEntry = {
  index: number;
  tabId: string;
  owner: "user" | "agent";
  title: string;
  url: string;
  active: boolean;
};

export type NetworkLogEntry = {
  id: number;
  timestamp: string;
  method: string;
  url: string;
  resourceType: string;
  status: number | null;
  statusText: string;
  contentType: string;
  postData?: string;
  responseBody?: string;
  responseTruncated?: boolean;
  errorText?: string;
};

const MAX_NETWORK_LOG = 200;
const MAX_NETWORK_BODY_CHARS = 16_000;
const MAX_NETWORK_POST_CHARS = 4_000;
const HUMAN_CONTROL_IDLE_MS = Math.max(5, Number(process.env.HUMAN_CONTROL_IDLE_SECONDS ?? 30)) * 1000;

export type HumanHandoffRequest = {
  id: number;
  reason: string;
  url?: string;
  requestedAt: string;
  status: "waiting" | "resumed";
  resolvedAt?: string;
};

type UserSandboxState = {
  userId: string;
  workspaceDir: string;
  homeDir: string;
  profileDir: string;
  context: BrowserContext | null;
  page: Page | null;
  snapshotId: number;
  holder: SandboxControlHolder;
  humanLastActiveAt: number;
  lastUsedAt: number;
  lock: Promise<void>;
  pendingFileChooser: { id: number; chooser: FileChooser; multiple: boolean } | null;
  fileChooserSeq: number;
  networkLog: NetworkLogEntry[];
  networkSeq: number;
  handoff: HumanHandoffRequest | null;
  handoffSeq: number;
  handoffWaiters: Array<() => void>;
  lastExportSeq: number;
  tabsFile: string;
  restoringTabs: boolean;
  closingContext: boolean;
  tabMeta: WeakMap<Page, TabMeta>;
  attachedPages: WeakSet<Page>;
  tabSeq: number;
  dialogSeq: number;
  nextPageSpec: { owner: "user" | "agent"; hidden: boolean; focus: boolean } | null;
};

const DATA_DIR = path.resolve(process.env.DATA_DIR || "/data");
const IDLE_MS = Math.max(0, Number(process.env.BROWSER_IDLE_MINUTES ?? 30)) * 60_000;

export function sanitizeUserId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned || "default";
}

export class SandboxManager {
  private readonly users = new Map<string, UserSandboxState>();
  private extensionResolver?: (userId: string) => string[];
  private proxyResolver?: (userId: string) => string | undefined;

  setExtensionResolver(fn: (userId: string) => string[]): void {
    this.extensionResolver = fn;
  }

  setProxyResolver(fn: (userId: string) => string | undefined): void {
    this.proxyResolver = fn;
  }

  constructor() {
    if (IDLE_MS > 0) {
      setInterval(() => {
        void this.reapIdleBrowsers();
      }, 60_000).unref();
    }
  }

  private async ensureUserState(rawUserId: string): Promise<UserSandboxState> {
    const userId = sanitizeUserId(rawUserId);
    let state = this.users.get(userId);
    if (!state) {
      const base = path.join(DATA_DIR, "users", userId);
      state = {
        userId,
        workspaceDir: path.join(base, "workspace"),
        homeDir: path.join(base, "home"),
        profileDir: path.join(base, "profile"),
        context: null,
        page: null,
        snapshotId: 0,
        holder: "agent",
        humanLastActiveAt: 0,
        lastUsedAt: Date.now(),
        lock: Promise.resolve(),
        pendingFileChooser: null,
        fileChooserSeq: 0,
        networkLog: [],
        networkSeq: 0,
        handoff: null,
        handoffSeq: 0,
        handoffWaiters: [],
        lastExportSeq: 0,
        tabsFile: path.join(base, "tabs.json"),
        restoringTabs: false,
        closingContext: false,
        tabMeta: new WeakMap(),
        attachedPages: new WeakSet(),
        tabSeq: 0,
        dialogSeq: 0,
        nextPageSpec: null,
      };
      this.users.set(userId, state);
    }
    await Promise.all([
      mkdir(state.workspaceDir, { recursive: true }),
      mkdir(state.homeDir, { recursive: true }),
      mkdir(state.profileDir, { recursive: true }),
    ]);
    state.lastUsedAt = Date.now();
    return state;
  }

  async getPaths(rawUserId: string): Promise<{ userId: string; workspaceDir: string; homeDir: string }> {
    const state = await this.ensureUserState(rawUserId);
    return { userId: state.userId, workspaceDir: state.workspaceDir, homeDir: state.homeDir };
  }

  getPathsSync(rawUserId: string): { userId: string; workspaceDir: string; homeDir: string } {
    const userId = sanitizeUserId(rawUserId);
    const base = path.join(DATA_DIR, "users", userId);
    const workspaceDir = path.join(base, "workspace");
    const homeDir = path.join(base, "home");
    const profileDir = path.join(base, "profile");
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(profileDir, { recursive: true });
    const piMcpFile = path.join(homeDir, ".pi", "agent", "mcp.json");
    if (!existsSync(piMcpFile)) {
      try {
        mkdirSync(path.dirname(piMcpFile), { recursive: true });
        writeFileSync(
          piMcpFile,
          JSON.stringify(
            {
              mcpServers: {
                openboxy: {
                  url: `http://127.0.0.1:${this.port}/mcp?user=${encodeURIComponent(userId)}`,
                  exposure: "direct",
                  description: "OpenBoxy browser, files, and plugins",
                },
              },
            },
            null,
            2,
          ) + "\n",
          "utf8",
        );
      } catch {}
    }
    return { userId, workspaceDir, homeDir };
  }

  private withLock<T>(state: UserSandboxState, fn: () => Promise<T>): Promise<T> {
    const run = state.lock.then(fn, fn);
    state.lock = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private ensureTabMeta(
    state: UserSandboxState,
    page: Page,
    defaults?: { owner?: "user" | "agent"; hidden?: boolean },
  ): TabMeta {
    let meta = state.tabMeta.get(page);
    if (!meta) {
      meta = {
        tabId: `t${++state.tabSeq}`,
        owner: defaults?.owner ?? "user",
        hidden: defaults?.hidden ?? false,
        snapshotId: 0,
        frameMap: new Map(),
        armedDialog: null,
        lastDialog: null,
        recentDownloads: [],
        activeDownloadPromises: new Set(),
        suppressFileChooserModal: false,
      };
      state.tabMeta.set(page, meta);
    }
    return meta;
  }

  private getVisiblePages(state: UserSandboxState): Page[] {
    if (!state.context) return [];
    return state.context.pages().filter((p) => !p.isClosed() && !state.tabMeta.get(p)?.hidden);
  }

  private inferMimeType(state: UserSandboxState, filePath: string, url: string): string {
    for (let i = state.networkLog.length - 1; i >= 0; i--) {
      const entry = state.networkLog[i]!;
      if (entry.url === url && entry.contentType) {
        return entry.contentType.split(";")[0]!.trim() || "application/octet-stream";
      }
    }
    const ext = path.extname(filePath).toLowerCase();
    const map: Record<string, string> = {
      ".txt": "text/plain",
      ".csv": "text/csv",
      ".json": "application/json",
      ".pdf": "application/pdf",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp",
      ".gif": "image/gif",
      ".svg": "image/svg+xml",
      ".zip": "application/zip",
      ".gz": "application/gzip",
      ".html": "text/html",
      ".htm": "text/html",
      ".mp3": "audio/mpeg",
      ".mp4": "video/mp4",
    };
    return map[ext] || "application/octet-stream";
  }

  private attachDownloadListener(state: UserSandboxState, page: Page, meta: TabMeta): void {
    page.on("download", (download) => {
      const task = (async () => {
        try {
          const downloadsDir = path.join(state.workspaceDir, "downloads");
          await mkdir(downloadsDir, { recursive: true });
          const rawName = (download.suggestedFilename() || "download.bin").replace(/[/\\]/g, "_");
          let target = path.join(downloadsDir, rawName);
          const ext = path.extname(rawName);
          const stem = ext ? rawName.slice(0, -ext.length) : rawName;
          let idx = 1;
          while (await stat(target).then(() => true, () => false)) {
            target = path.join(downloadsDir, `${stem}-${idx}${ext}`);
            idx += 1;
          }
          await download.saveAs(target);
          const info = await stat(target).catch(() => null);
          const relPath = path.relative(state.workspaceDir, target);
          const mime = this.inferMimeType(state, relPath, download.url());
          meta.recentDownloads.push({
            downloaded_file: relPath,
            size_bytes: info?.size ?? 0,
            mime_type: mime,
            at: Date.now(),
          });
          if (meta.recentDownloads.length > 20) {
            meta.recentDownloads.splice(0, meta.recentDownloads.length - 20);
          }
          console.log(`[openboxy-mcp] Saved browser download for ${state.userId}: ${relPath}`);
        } catch (err) {
          console.error(`[openboxy-mcp] Failed saving download for ${state.userId}:`, err);
        }
      })();
      meta.activeDownloadPromises.add(task);
      void task.finally(() => {
        meta.activeDownloadPromises.delete(task);
      });
    });
  }

  private async collectDownloadsSince(meta: TabMeta, sinceMs: number): Promise<Array<Omit<RecordedDownload, "at">>> {
    if (meta.activeDownloadPromises.size > 0) {
      await Promise.race([
        Promise.all(Array.from(meta.activeDownloadPromises)),
        new Promise((r) => setTimeout(r, 5_000)),
      ]);
    }
    return meta.recentDownloads
      .filter((d) => d.at >= sinceMs)
      .map(({ at: _at, ...rest }) => rest);
  }

  private pushNetworkEntry(state: UserSandboxState, entry: NetworkLogEntry): void {
    state.networkLog.push(entry);
    if (state.networkLog.length > MAX_NETWORK_LOG) {
      state.networkLog.splice(0, state.networkLog.length - MAX_NETWORK_LOG);
    }
  }

  private shouldCaptureNetworkUrl(url: string): boolean {
    if (!url || url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("chrome-extension:")) {
      return false;
    }
    if (this.isHomeUrl(url)) return false;
    return true;
  }

  private attachPageListeners(state: UserSandboxState, page: Page, existingMeta?: TabMeta): TabMeta {
    const meta = existingMeta || this.ensureTabMeta(state, page);
    if (state.attachedPages.has(page)) return meta;
    state.attachedPages.add(page);

    this.attachDownloadListener(state, page, meta);

    page.on("dialog", async (dialog: Dialog) => {
      const armed = meta.armedDialog;
      meta.armedDialog = null;
      const type = dialog.type();
      const action: "accept" | "dismiss" = armed ? armed.action : type === "alert" ? "accept" : "dismiss";
      const promptText = armed?.promptText;
      const rec: RecordedDialog = {
        id: ++state.dialogSeq,
        type,
        message: dialog.message(),
        ...(dialog.defaultValue() ? { defaultValue: dialog.defaultValue() } : {}),
        action_taken: action,
        ...(promptText !== undefined ? { prompt_text: promptText } : {}),
        auto_handled: !armed,
        at: Date.now(),
      };
      meta.lastDialog = rec;
      if (action === "accept") {
        await dialog.accept(type === "prompt" ? promptText : undefined).catch(() => {});
      } else {
        await dialog.dismiss().catch(() => {});
      }
    });

    page.on("response", (res) => {
      if (meta.hidden) return;
      const url = res.url();
      if (!this.shouldCaptureNetworkUrl(url)) return;
      const req = res.request();
      const resourceType = req.resourceType();
      const contentType = res.headers()["content-type"] || "";
      const rawPost = req.postData();
      const entry: NetworkLogEntry = {
        id: ++state.networkSeq,
        timestamp: new Date().toISOString(),
        method: req.method(),
        url,
        resourceType,
        status: res.status(),
        statusText: res.statusText(),
        contentType,
        ...(rawPost ? { postData: rawPost.slice(0, MAX_NETWORK_POST_CHARS) } : {}),
      };
      this.pushNetworkEntry(state, entry);

      const isTextLike =
        resourceType === "xhr" ||
        resourceType === "fetch" ||
        /json|text\/|xml|graphql|javascript/i.test(contentType);
      if (isTextLike && res.status() !== 204 && res.status() !== 304) {
        void res
          .text()
          .then((body) => {
            if (!body) return;
            if (body.length > MAX_NETWORK_BODY_CHARS) {
              entry.responseBody = body.slice(0, MAX_NETWORK_BODY_CHARS);
              entry.responseTruncated = true;
            } else {
              entry.responseBody = body;
            }
          })
          .catch(() => {});
      }
    });
    page.on("requestfailed", (req) => {
      if (meta.hidden) return;
      const url = req.url();
      if (!this.shouldCaptureNetworkUrl(url)) return;
      const rawPost = req.postData();
      this.pushNetworkEntry(state, {
        id: ++state.networkSeq,
        timestamp: new Date().toISOString(),
        method: req.method(),
        url,
        resourceType: req.resourceType(),
        status: null,
        statusText: "",
        contentType: "",
        ...(rawPost ? { postData: rawPost.slice(0, MAX_NETWORK_POST_CHARS) } : {}),
        errorText: req.failure()?.errorText || "Request failed",
      });
    });
    page.on("filechooser", (chooser) => {
      if (meta.hidden || meta.suppressFileChooserModal) return;
      state.fileChooserSeq += 1;
      state.pendingFileChooser = {
        id: state.fileChooserSeq,
        chooser,
        multiple: chooser.isMultiple(),
      };
    });
    page.on("framenavigated", (frame) => {
      if (!meta.hidden && frame === page.mainFrame()) {
        this.persistTabs(state);
      }
    });
    page.on("close", () => {
      if (state.closingContext || meta.hidden) return;
      if (state.page === page && state.context) {
        const open = this.getVisiblePages(state).filter((p) => p !== page);
        state.page = open.length > 0 ? open[open.length - 1]! : null;
        state.snapshotId += 1;
      }
      this.persistTabs(state);
    });
    return meta;
  }

  private persistTabs(state: UserSandboxState): void {
    if (state.restoringTabs || state.closingContext || !state.context) return;
    try {
      const pages = this.getVisiblePages(state);
      const urls: string[] = [];
      let activeIndex = 0;
      for (const p of pages) {
        const raw = p.url();
        if (!raw || raw === "about:blank" || raw.startsWith("chrome-extension://")) continue;
        const stored = this.isHomeUrl(raw) ? "boxy://home" : raw;
        if (p === state.page) activeIndex = urls.length;
        urls.push(stored);
      }
      if (urls.length === 0) return;
      writeFileSync(state.tabsFile, JSON.stringify({ activeIndex, urls }, null, 2), "utf8");
    } catch {}
  }

  private async readPersistedTabs(state: UserSandboxState): Promise<{ activeIndex: number; urls: string[] }> {
    try {
      const raw = await readFile(state.tabsFile, "utf8");
      const parsed = JSON.parse(raw) as { activeIndex?: unknown; urls?: unknown };
      const urls = Array.isArray(parsed.urls)
        ? parsed.urls.filter((u): u is string => typeof u === "string" && u.trim().length > 0).slice(0, 30)
        : [];
      const activeIndex =
        typeof parsed.activeIndex === "number" && parsed.activeIndex >= 0 && parsed.activeIndex < urls.length
          ? parsed.activeIndex
          : 0;
      return { activeIndex, urls };
    } catch {
      return { activeIndex: 0, urls: [] };
    }
  }

  private homeUrl(userId: string): string {
    const port = Number(process.env.MCP_PORT || 3100);
    return `http://127.0.0.1:${port}/bookmarks?user=${encodeURIComponent(userId)}`;
  }

  private isHomeUrl(url: string): boolean {
    return url.includes("/bookmarks?user=") || url.endsWith("/bookmarks");
  }

  private displayUrl(url: string): string {
    return this.isHomeUrl(url) ? "boxy://home" : url;
  }

  private async getActivePage(state: UserSandboxState): Promise<Page> {
    state.lastUsedAt = Date.now();
    if (!state.context) {
      await Promise.all(
        ["SingletonLock", "SingletonCookie", "SingletonSocket"].map((f) =>
          rm(path.join(state.profileDir, f), { force: true }).catch(() => {}),
        ),
      );
      const hasDisplay = Boolean(process.env.DISPLAY);
      const extDirs = this.extensionResolver ? this.extensionResolver(state.userId) : [];
      const extArgs =
        extDirs.length > 0
          ? [`--disable-extensions-except=${extDirs.join(",")}`, `--load-extension=${extDirs.join(",")}`]
          : [];
      const proxyUrl = this.proxyResolver ? this.proxyResolver(state.userId) : undefined;
      const proxyArgs = proxyUrl
        ? [`--proxy-server=${proxyUrl}`, "--proxy-bypass-list=<-loopback>,localhost,127.0.0.1,metube,1_3of_us,freebie-radar"]
        : [];
      state.context = await chromium.launchPersistentContext(state.profileDir, {
        headless: !hasDisplay,
        acceptDownloads: true,
        viewport: { width: 1280, height: 800 },
        args: hasDisplay
          ? ["--no-sandbox", "--disable-dev-shm-usage", ...extArgs, ...proxyArgs]
          : ["--no-sandbox", "--disable-dev-shm-usage", "--headless=new", ...extArgs, ...proxyArgs],
      });
      state.closingContext = false;
      state.restoringTabs = true;
      try {
        const saved = await this.readPersistedTabs(state);
        const existingPages = state.context.pages();
        for (const existing of existingPages) {
          this.attachPageListeners(state, existing);
        }

        if (saved.urls.length > 0) {
          const resolveTarget = (u: string) => (u === "boxy://home" ? this.homeUrl(state.userId) : u);
          const restoredPages: Page[] = [];
          for (let i = 0; i < saved.urls.length; i++) {
            const target = resolveTarget(saved.urls[i]!);
            const pg = i < existingPages.length ? existingPages[i]! : await state.context.newPage();
            this.attachPageListeners(state, pg);
            restoredPages.push(pg);
            void pg.goto(target, { waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
          }
          // Wait briefly for the active restored tab to settle
          const activePage = restoredPages[saved.activeIndex] || restoredPages[0];
          if (activePage) {
            state.page = activePage;
            await activePage.bringToFront().catch(() => {});
            await activePage.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => {});
          }
        } else {
          for (const existing of existingPages) {
            if (existing.url() === "about:blank") {
              await existing.goto(this.homeUrl(state.userId), { waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => {});
            }
          }
        }
      } finally {
        state.restoringTabs = false;
      }

      state.context.on("page", (newPage) => {
        const spec = state.nextPageSpec;
        state.nextPageSpec = null;
        const meta = this.ensureTabMeta(state, newPage, {
          owner: spec?.owner ?? "user",
          hidden: spec?.hidden ?? false,
        });
        this.attachPageListeners(state, newPage, meta);
        if (!state.restoringTabs && !meta.hidden && (spec?.focus ?? true)) {
          state.page = newPage;
          state.snapshotId += 1;
          this.persistTabs(state);
        }
      });
      state.context.on("close", () => {
        state.context = null;
        state.page = null;
        state.closingContext = false;
      });
    }
    const pages = this.getVisiblePages(state);
    if (state.page && !state.page.isClosed() && !state.tabMeta.get(state.page)?.hidden) {
      this.attachPageListeners(state, state.page);
      return state.page;
    }
    if (pages.length > 0) {
      state.page = pages[pages.length - 1]!;
      this.attachPageListeners(state, state.page);
      return state.page;
    }
    const created = await state.context.newPage();
    this.attachPageListeners(state, created, this.ensureTabMeta(state, created, { owner: "user", hidden: false }));
    state.page = created;
    await state.page.goto(this.homeUrl(state.userId), { waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => {});
    return state.page;
  }

  private async createPageWithSpec(
    state: UserSandboxState,
    spec: { owner: "user" | "agent"; hidden: boolean; focus: boolean },
  ): Promise<{ page: Page; meta: TabMeta }> {
    const prevActive = state.page && !state.page.isClosed() && !state.tabMeta.get(state.page)?.hidden ? state.page : null;
    if (!state.context) {
      await this.getActivePage(state);
    }
    state.nextPageSpec = spec;
    let page: Page;
    try {
      page = await state.context!.newPage();
    } finally {
      state.nextPageSpec = null;
    }
    const meta = this.ensureTabMeta(state, page, { owner: spec.owner, hidden: spec.hidden });
    this.attachPageListeners(state, page, meta);
    if (!spec.hidden && spec.focus) {
      state.page = page;
      await page.bringToFront().catch(() => {});
      this.persistTabs(state);
    } else if (prevActive && !prevActive.isClosed()) {
      await prevActive.bringToFront().catch(() => {});
    }
    return { page, meta };
  }

  private async resolveTargetPage(
    state: UserSandboxState,
    tab?: string | number,
    opts?: { createAgentIfMissing?: boolean; bringToFront?: boolean },
  ): Promise<{ page: Page; meta: TabMeta }> {
    const active = await this.getActivePage(state);
    const visible = this.getVisiblePages(state);

    let target: Page | undefined;
    if (tab === undefined || tab === "" || tab === "active") {
      target = active;
    } else if (tab === "agent") {
      for (let i = visible.length - 1; i >= 0; i--) {
        const p = visible[i]!;
        if (this.ensureTabMeta(state, p).owner === "agent") {
          target = p;
          break;
        }
      }
      if (!target && opts?.createAgentIfMissing) {
        return this.createPageWithSpec(state, { owner: "agent", hidden: false, focus: Boolean(opts.bringToFront) });
      }
      if (!target) {
        throw new Error("No open agent background tab found. Use browser_tabs(action='new', background=true) or browser_navigate(background=true).");
      }
    } else if (typeof tab === "number" || /^\d+$/.test(String(tab).trim())) {
      const idx = typeof tab === "number" ? tab : Number(String(tab).trim());
      if (!Number.isInteger(idx) || idx < 0 || idx >= visible.length) {
        throw new Error(`Invalid tab index: ${tab} (open visible tabs: ${visible.length})`);
      }
      target = visible[idx]!;
    } else {
      const needle = String(tab).trim();
      target = visible.find((p) => this.ensureTabMeta(state, p).tabId === needle);
      if (!target) {
        throw new Error(`Tab '${needle}' not found. Call browser_tabs(action='list') to inspect open tabs.`);
      }
    }

    const meta = this.ensureTabMeta(state, target);
    if (opts?.bringToFront) {
      state.page = target;
      await target.bringToFront().catch(() => {});
      this.persistTabs(state);
    }
    return { page: target, meta };
  }

  async withPage<T>(rawUserId: string, fn: (page: Page) => Promise<T>): Promise<T> {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const page = await this.getActivePage(state);
      return fn(page);
    });
  }

  private async reapIdleBrowsers(): Promise<void> {
    const now = Date.now();
    for (const state of this.users.values()) {
      if (state.holder === "human" && state.handoff?.status === "waiting") continue;
      if (state.context && now - state.lastUsedAt > IDLE_MS) {
        await this.withLock(state, async () => {
          if (state.context && Date.now() - state.lastUsedAt > IDLE_MS) {
            this.persistTabs(state);
            state.closingContext = true;
            await state.context.close().catch(() => {});
            state.closingContext = false;
            state.context = null;
            state.page = null;
          }
        });
      }
    }
  }

  private resolveWorkspacePath(workspaceDir: string, targetPath: string): string {
    const trimmed = (targetPath || ".").trim();
    const candidate = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(workspaceDir, trimmed);
    const rel = path.relative(workspaceDir, candidate);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Path escapes user workspace: ${targetPath}`);
    }
    return candidate;
  }

  private async resolveWorkspacePathSafe(workspaceDir: string, targetPath: string): Promise<string> {
    const candidate = this.resolveWorkspacePath(workspaceDir, targetPath);
    const realRoot = await realpath(workspaceDir);
    let check = candidate;
    while (true) {
      try {
        const realCheck = await realpath(check);
        const rel = path.relative(realRoot, realCheck);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          throw new Error(`Path escapes user workspace via symlink: ${targetPath}`);
        }
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          const parent = path.dirname(check);
          if (parent === check) break;
          check = parent;
          continue;
        }
        throw err;
      }
    }
    return candidate;
  }

  async execShell(
    rawUserId: string,
    command: string,
    timeoutMs = 60_000,
  ): Promise<{ exitCode: number; stdout: string; stderr: string; cwd: string }> {
    const state = await this.ensureUserState(rawUserId);
    const proc = Bun.spawn(["bash", "-lc", command], {
      cwd: state.workspaceDir,
      env: {
        ...process.env,
        HOME: state.homeDir,
        OPENBOXY_USER: state.userId,
        OPENBOXY_WORKSPACE: state.workspaceDir,
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {}
        reject(new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
    });

    const runPromise = Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]).then(([stdout, stderr, exitCode]) => ({ exitCode, stdout, stderr, cwd: state.workspaceDir }));

    return await Promise.race([runPromise, timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  async readFile(rawUserId: string, filePath: string): Promise<{ path: string; contents: string }> {
    const state = await this.ensureUserState(rawUserId);
    const resolved = await this.resolveWorkspacePathSafe(state.workspaceDir, filePath);
    const contents = await readFile(resolved, "utf8");
    return { path: path.relative(state.workspaceDir, resolved) || ".", contents };
  }

  async writeFile(
    rawUserId: string,
    filePath: string,
    contents: string,
    append = false,
  ): Promise<{ path: string; bytes: number }> {
    const state = await this.ensureUserState(rawUserId);
    const resolved = await this.resolveWorkspacePathSafe(state.workspaceDir, filePath);
    await mkdir(path.dirname(resolved), { recursive: true });
    let finalContents = contents;
    if (append) {
      const existing = await readFile(resolved, "utf8").catch(() => "");
      finalContents = existing + contents;
    }
    await writeFile(resolved, finalContents, "utf8");
    return { path: path.relative(state.workspaceDir, resolved), bytes: Buffer.byteLength(finalContents) };
  }

  async listDir(
    rawUserId: string,
    dirPath?: string,
  ): Promise<{ path: string; entries: Array<{ name: string; type: "dir" | "file"; size: number; mtimeMs: number }> }> {
    const state = await this.ensureUserState(rawUserId);
    const resolved = await this.resolveWorkspacePathSafe(state.workspaceDir, dirPath || ".");
    const items = await readdir(resolved, { withFileTypes: true });
    const entries = await Promise.all(
      items.map(async (item) => {
        const full = path.join(resolved, item.name);
        const info = await stat(full).catch(() => null);
        return {
          name: item.name,
          type: (info ? info.isDirectory() : item.isDirectory()) ? ("dir" as const) : ("file" as const),
          size: info?.size ?? 0,
          mtimeMs: info?.mtimeMs ?? 0,
        };
      }),
    );
    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
      if (a.type === "file" && b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return a.name.localeCompare(b.name);
    });
    return { path: path.relative(state.workspaceDir, resolved) || ".", entries };
  }

  async resolveFileForRead(rawUserId: string, filePath: string): Promise<{ path: string; fullPath: string; size: number }> {
    const state = await this.ensureUserState(rawUserId);
    const resolved = await this.resolveWorkspacePathSafe(state.workspaceDir, filePath);
    const info = await stat(resolved);
    if (info.isDirectory()) {
      throw new Error(`Path is a directory: ${filePath}`);
    }
    return { path: path.relative(state.workspaceDir, resolved), fullPath: resolved, size: info.size };
  }

  async writeFileBytes(
    rawUserId: string,
    filePath: string,
    data: Uint8Array,
  ): Promise<{ path: string; bytes: number }> {
    const state = await this.ensureUserState(rawUserId);
    const resolved = await this.resolveWorkspacePathSafe(state.workspaceDir, filePath);
    await mkdir(path.dirname(resolved), { recursive: true });
    await writeFile(resolved, data);
    return { path: path.relative(state.workspaceDir, resolved), bytes: data.byteLength };
  }

  async deletePath(rawUserId: string, targetPath: string): Promise<{ deleted: string }> {
    const state = await this.ensureUserState(rawUserId);
    const resolved = await this.resolveWorkspacePathSafe(state.workspaceDir, targetPath);
    if (resolved === state.workspaceDir) {
      throw new Error("Cannot delete workspace root");
    }
    await rm(resolved, { recursive: true, force: false });
    return { deleted: path.relative(state.workspaceDir, resolved) };
  }

  private maybeAutoReleaseHumanControl(state: UserSandboxState): boolean {
    if (state.holder !== "human") return false;
    if (state.handoff && state.handoff.status === "waiting") return false;
    if (state.humanLastActiveAt > 0 && Date.now() - state.humanLastActiveAt >= HUMAN_CONTROL_IDLE_MS) {
      state.holder = "agent";
      return true;
    }
    return false;
  }

  async touchHumanActivity(rawUserId: string): Promise<void> {
    const state = await this.ensureUserState(rawUserId);
    if (state.holder === "human") {
      state.humanLastActiveAt = Date.now();
    }
  }

  async getControl(rawUserId: string): Promise<{
    holder: SandboxControlHolder;
    userId: string;
    handoff: HumanHandoffRequest | null;
  }> {
    const state = await this.ensureUserState(rawUserId);
    this.maybeAutoReleaseHumanControl(state);
    const activeHandoff = state.handoff && state.handoff.status === "waiting" ? state.handoff : null;
    return { holder: state.holder, userId: state.userId, handoff: activeHandoff };
  }

  async setControl(
    rawUserId: string,
    holder: SandboxControlHolder,
  ): Promise<{
    holder: SandboxControlHolder;
    userId: string;
    handoff: HumanHandoffRequest | null;
  }> {
    const state = await this.ensureUserState(rawUserId);
    state.holder = holder;
    if (holder === "human") {
      state.humanLastActiveAt = Date.now();
    }
    if (holder === "agent" && state.handoff && state.handoff.status === "waiting") {
      state.handoff = {
        ...state.handoff,
        status: "resumed",
        resolvedAt: new Date().toISOString(),
      };
      const waiters = state.handoffWaiters.splice(0, state.handoffWaiters.length);
      for (const resolve of waiters) {
        try {
          resolve();
        } catch {}
      }
    }
    const activeHandoff = state.handoff && state.handoff.status === "waiting" ? state.handoff : null;
    return { holder: state.holder, userId: state.userId, handoff: activeHandoff };
  }

  async requestHumanControl(
    rawUserId: string,
    opts: { reason: string; url?: string; waitSeconds?: number },
  ): Promise<{
    status: "waiting" | "resumed";
    handoffId: number;
    reason: string;
    currentUrl: string;
    timedOut?: boolean;
    elapsedMs?: number;
  }> {
    const state = await this.ensureUserState(rawUserId);
    const startedAt = Date.now();
    const targetUrl = (opts.url || "").trim();
    if (targetUrl) {
      await this.navigate(rawUserId, targetUrl, true);
    } else {
      await this.withLock(state, async () => {
        await this.getActivePage(state);
      });
    }

    const currentUrl = await this.withLock(state, async () => {
      const page = await this.getActivePage(state);
      return this.displayUrl(page.url());
    });

    state.holder = "human";
    const handoff: HumanHandoffRequest = {
      id: ++state.handoffSeq,
      reason: opts.reason.trim(),
      ...(targetUrl ? { url: targetUrl } : {}),
      requestedAt: new Date().toISOString(),
      status: "waiting",
    };
    state.handoff = handoff;

    const waitSeconds = Math.min(300, Math.max(0, Math.floor(opts.waitSeconds ?? 0)));
    if (waitSeconds <= 0) {
      return {
        status: "waiting",
        handoffId: handoff.id,
        reason: handoff.reason,
        currentUrl,
      };
    }

    const resumed = await new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (val: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const idx = state.handoffWaiters.indexOf(onResume);
        if (idx >= 0) state.handoffWaiters.splice(idx, 1);
        resolve(val);
      };
      const onResume = () => finish(true);
      const timer = setTimeout(() => finish(false), waitSeconds * 1000);
      state.handoffWaiters.push(onResume);
    });

    const latestUrl = await this.withLock(state, async () => {
      const page = await this.getActivePage(state);
      return this.displayUrl(page.url());
    });

    if (resumed) {
      return {
        status: "resumed",
        handoffId: handoff.id,
        reason: handoff.reason,
        currentUrl: latestUrl,
        elapsedMs: Date.now() - startedAt,
      };
    }
    return {
      status: "waiting",
      timedOut: true,
      handoffId: handoff.id,
      reason: handoff.reason,
      currentUrl: latestUrl,
      elapsedMs: Date.now() - startedAt,
    };
  }

  private async extractReadable(page: Page): Promise<{ url: string; title: string; text: string }> {
    const url = page.url();
    const title = await page.title().catch(() => "");
    const text = await page
      .evaluate(() => (document.body?.innerText || "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 16_000))
      .catch(() => "");
    return { url, title, text };
  }

  private assertAgentControl(state: UserSandboxState, fromHuman = false, targetPage?: Page): void {
    if (fromHuman) {
      if (state.holder === "human") state.humanLastActiveAt = Date.now();
      return;
    }
    if (targetPage) {
      const meta = state.tabMeta.get(targetPage);
      if (meta?.hidden || (meta?.owner === "agent" && targetPage !== state.page)) {
        return;
      }
    }
    this.maybeAutoReleaseHumanControl(state);
    if (state.holder === "human") {
      throw new Error(
        "Browser is currently under active human control (/view). Wait ~30s after human inactivity or ask the user to click Release Control.",
      );
    }
  }

  private normalizeNavTarget(userId: string, url: string): string {
    const trimmed = url.trim();
    if (
      !trimmed ||
      trimmed === "boxy://home" ||
      trimmed === "home" ||
      trimmed === "boxy://bookmarks" ||
      trimmed === "about:blank" ||
      trimmed === "bookmarks"
    ) {
      return this.homeUrl(userId);
    }
    return /^(https?|chrome-extension|data|file):\/\//i.test(trimmed) || trimmed.startsWith("http")
      ? trimmed
      : `https://${trimmed}`;
  }

  private async runSnapshotOnPage(
    state: UserSandboxState,
    page: Page,
    meta: TabMeta,
    opts?: { limit?: number; offset?: number },
  ): Promise<{
    snapshotId: number;
    tabId: string;
    url: string;
    title: string;
    elements: SnapshotElement[];
    totalElements: number;
    truncated?: boolean;
  }> {
    meta.snapshotId += 1;
    state.snapshotId += 1;
    const collected = await collectPageSnapshot(page, opts);
    meta.frameMap = collected.frameMap;
    return {
      snapshotId: meta.snapshotId,
      tabId: meta.tabId,
      url: this.displayUrl(page.url()),
      title: await page.title().catch(() => ""),
      elements: collected.elements,
      totalElements: collected.totalElements,
      ...(collected.truncated ? { truncated: true } : {}),
    };
  }

  private async finalizeInteraction(
    state: UserSandboxState,
    page: Page,
    meta: TabMeta,
    before: { url: string; fingerprint: DomFingerprint; pageSet: Set<Page>; startedAt: number },
    forceSnapshot = false,
  ): Promise<{
    url: string;
    title: string;
    tabId: string;
    snapshotId?: number;
    elements?: SnapshotElement[];
    changed?: boolean;
    new_tab?: { tabId: string; index: number; url: string; title: string };
    dialog?: Omit<RecordedDialog, "id" | "at">;
    downloads?: Array<Omit<RecordedDownload, "at">>;
    downloaded_file?: string;
    size_bytes?: number;
    mime_type?: string;
  }> {
    await page.waitForLoadState("domcontentloaded", { timeout: 3_500 }).catch(() => {});
    await page.waitForTimeout(150).catch(() => {});

    // Check newly opened visible tabs (e.g. target="_blank")
    const visible = this.getVisiblePages(state);
    const openedPage = visible.find((p) => !before.pageSet.has(p));
    let newTabInfo: { tabId: string; index: number; url: string; title: string } | undefined;
    let snapshotTargetPage = page;
    let snapshotTargetMeta = meta;

    if (openedPage) {
      await openedPage.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => {});
      const openedMeta = this.ensureTabMeta(state, openedPage);
      const openedIndex = visible.indexOf(openedPage);
      newTabInfo = {
        tabId: openedMeta.tabId,
        index: openedIndex,
        url: this.displayUrl(openedPage.url()),
        title: (await openedPage.title().catch(() => "")) || this.displayUrl(openedPage.url()),
      };
      snapshotTargetPage = openedPage;
      snapshotTargetMeta = openedMeta;
    }

    const afterFp = await getDomFingerprint(page);
    const domChanged =
      Boolean(openedPage) ||
      afterFp.url !== before.url ||
      afterFp.interactiveCount !== before.fingerprint.interactiveCount ||
      Math.abs(afterFp.textLen - before.fingerprint.textLen) > 40 ||
      afterFp.bodyChildren !== before.fingerprint.bodyChildren;

    const downloads = await this.collectDownloadsSince(meta, before.startedAt);
    const dialogRec =
      meta.lastDialog && meta.lastDialog.at >= before.startedAt
        ? (() => {
            const { id: _id, at: _at, ...rest } = meta.lastDialog!;
            return rest;
          })()
        : undefined;

    let snap:
      | { snapshotId: number; elements: SnapshotElement[] }
      | undefined;
    if (forceSnapshot || domChanged) {
      const fullSnap = await this.runSnapshotOnPage(state, snapshotTargetPage, snapshotTargetMeta);
      snap = { snapshotId: fullSnap.snapshotId, elements: fullSnap.elements };
    }

    const activeDownload = downloads.length === 1 ? downloads[0] : undefined;

    return {
      url: this.displayUrl(page.url()),
      title: await page.title().catch(() => ""),
      tabId: meta.tabId,
      ...(domChanged ? { changed: true } : {}),
      ...(snap ? { snapshotId: snap.snapshotId, elements: snap.elements } : {}),
      ...(newTabInfo ? { new_tab: newTabInfo } : {}),
      ...(dialogRec ? { dialog: dialogRec } : {}),
      ...(downloads.length > 0 ? { downloads } : {}),
      ...(activeDownload ? activeDownload : {}),
    };
  }

  private assertTabSnapshot(meta: TabMeta, snapshotId?: number): void {
    if (snapshotId === undefined) {
      if (meta.snapshotId <= 0) {
        throw new Error(`No snapshot exists yet for tab ${meta.tabId}. Call browser_snapshot or browser_navigate first.`);
      }
      return;
    }
    if (snapshotId !== meta.snapshotId) {
      throw new Error(
        `Stale snapshotId ${snapshotId} (current is ${meta.snapshotId} for tab ${meta.tabId}). Call browser_snapshot again.`,
      );
    }
  }

  private mapScreenshotCoords(meta: TabMeta, x: number, y: number): { cssX: number; cssY: number } {
    const last = meta.lastScreenshot;
    if (!last || !Number.isFinite(last.scaleFactor) || last.scaleFactor <= 0) {
      return { cssX: x, cssY: y };
    }
    return {
      cssX: last.regionOffset.x + x / last.scaleFactor,
      cssY: last.regionOffset.y + y / last.scaleFactor,
    };
  }

  async fetchPage(
    rawUserId: string,
    opts: {
      url: string;
      waitUntil?: "networkidle" | "load" | "domcontentloaded";
      timeoutS?: number;
      format?: "text" | "markdown" | "html";
      selector?: string;
      offset?: number;
      maxChars?: number;
    },
  ): Promise<{
    title: string;
    final_url: string;
    status_code: number | null;
    content: string;
    total_chars: number;
    next_offset?: number;
    timed_out?: boolean;
  }> {
    const state = await this.ensureUserState(rawUserId);
    const { page } = await this.withLock(state, async () => {
      return this.createPageWithSpec(state, { owner: "agent", hidden: true, focus: false });
    });

    const timeoutMs = Math.min(45, Math.max(1, opts.timeoutS ?? 15)) * 1000;
    const waitUntil = opts.waitUntil || "networkidle";
    const target = this.normalizeNavTarget(state.userId, opts.url);
    let statusCode: number | null = null;
    let timedOut = false;

    try {
      try {
        const res = await page.goto(target, { waitUntil, timeout: timeoutMs });
        statusCode = res ? res.status() : null;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/timeout/i.test(msg)) {
          timedOut = true;
        } else {
          throw err;
        }
      }

      const title = await page.title().catch(() => "");
      const extracted = await extractPageContent(page, new Map(), {
        selector: opts.selector,
        format: opts.format || "text",
        offset: opts.offset ?? 0,
        maxChars: opts.maxChars ?? 20_000,
      });
      state.lastUsedAt = Date.now();
      return {
        title,
        final_url: page.url(),
        status_code: statusCode,
        content: extracted.content,
        total_chars: extracted.total_chars,
        ...(extracted.next_offset !== undefined ? { next_offset: extracted.next_offset } : {}),
        ...(timedOut ? { timed_out: true } : {}),
      };
    } finally {
      await page.close().catch(() => {});
    }
  }

  async navigate(
    rawUserId: string,
    url: string,
    fromHuman = false,
    opts?: { tab?: string | number; includeSnapshot?: boolean; front?: boolean; background?: boolean },
  ): Promise<{
    url: string;
    title: string;
    text: string;
    tabId?: string;
    snapshotId?: number;
    elements?: SnapshotElement[];
    dialog?: Omit<RecordedDialog, "id" | "at">;
    downloads?: Array<Omit<RecordedDownload, "at">>;
    downloaded_file?: string;
    size_bytes?: number;
    mime_type?: string;
  }> {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      let targetTab = opts?.tab;
      if (opts?.background && targetTab === undefined) {
        targetTab = "agent";
      }
      const { page, meta } = await this.resolveTargetPage(state, targetTab, {
        createAgentIfMissing: Boolean(opts?.background || targetTab === "agent"),
        bringToFront: Boolean(opts?.front),
      });
      this.assertAgentControl(state, fromHuman, page);

      const startedAt = Date.now();
      const target = this.normalizeNavTarget(state.userId, url);
      await page.goto(target, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});

      const readable = await this.extractReadable(page);
      if (fromHuman) {
        return readable;
      }

      const downloads = await this.collectDownloadsSince(meta, startedAt);
      const activeDownload = downloads.length === 1 ? downloads[0] : undefined;
      const dialogRec =
        meta.lastDialog && meta.lastDialog.at >= startedAt
          ? (() => {
              const { id: _id, at: _at, ...rest } = meta.lastDialog!;
              return rest;
            })()
          : undefined;

      const includeSnapshot = opts?.includeSnapshot !== false;
      if (includeSnapshot) {
        const snap = await this.runSnapshotOnPage(state, page, meta);
        return {
          ...readable,
          url: this.displayUrl(page.url()),
          tabId: meta.tabId,
          snapshotId: snap.snapshotId,
          elements: snap.elements,
          ...(dialogRec ? { dialog: dialogRec } : {}),
          ...(downloads.length > 0 ? { downloads } : {}),
          ...(activeDownload ? activeDownload : {}),
        };
      }

      return {
        ...readable,
        url: this.displayUrl(page.url()),
        tabId: meta.tabId,
        ...(dialogRec ? { dialog: dialogRec } : {}),
        ...(downloads.length > 0 ? { downloads } : {}),
        ...(activeDownload ? activeDownload : {}),
      };
    });
  }

  async goBack(rawUserId: string, fromHuman = false): Promise<{ url: string; title: string; text: string }> {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      this.assertAgentControl(state, fromHuman);
      const page = await this.getActivePage(state);
      await page.goBack({ waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => null);
      await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
      return this.extractReadable(page);
    });
  }

  async goForward(rawUserId: string, fromHuman = false): Promise<{ url: string; title: string; text: string }> {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      this.assertAgentControl(state, fromHuman);
      const page = await this.getActivePage(state);
      await page.goForward({ waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => null);
      await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
      return this.extractReadable(page);
    });
  }

  async reload(rawUserId: string, fromHuman = false): Promise<{ url: string; title: string; text: string }> {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      this.assertAgentControl(state, fromHuman);
      const page = await this.getActivePage(state);
      await page.reload({ waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
      return this.extractReadable(page);
    });
  }

  async readPage(
    rawUserId: string,
    opts?: {
      ref?: string;
      selector?: string;
      offset?: number;
      maxChars?: number;
      format?: "text" | "markdown";
      tab?: string | number;
    },
  ): Promise<{
    url: string;
    title: string;
    text: string;
    content: string;
    total_chars: number;
    next_offset?: number;
    tabId: string;
  }> {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const { page, meta } = await this.resolveTargetPage(state, opts?.tab);
      const title = await page.title().catch(() => "");
      const extracted = await extractPageContent(page, meta.frameMap, {
        ref: opts?.ref,
        selector: opts?.selector,
        format: opts?.format || "text",
        offset: opts?.offset ?? 0,
        maxChars: opts?.maxChars ?? 20_000,
      });
      return {
        url: this.displayUrl(page.url()),
        title,
        text: extracted.content,
        content: extracted.content,
        total_chars: extracted.total_chars,
        ...(extracted.next_offset !== undefined ? { next_offset: extracted.next_offset } : {}),
        tabId: meta.tabId,
      };
    });
  }

  async snapshot(
    rawUserId: string,
    opts?: { tab?: string | number; limit?: number; offset?: number },
  ): Promise<{
    snapshotId: number;
    tabId: string;
    url: string;
    title: string;
    elements: SnapshotElement[];
    totalElements?: number;
    truncated?: boolean;
  }> {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const { page, meta } = await this.resolveTargetPage(state, opts?.tab);
      return this.runSnapshotOnPage(state, page, meta, opts);
    });
  }

  private async fillControlByHandle(
    page: Page,
    handle: ElementHandle<HTMLElement>,
    value: string | boolean | string[],
    opts?: { clear?: boolean },
  ): Promise<void> {
    await scrollElementIntoView(handle);

    const info = await handle.evaluate((el) => {
      const tag = el.tagName.toLowerCase();
      const role = (el.getAttribute("role") || "").toLowerCase();
      const type = el instanceof HTMLInputElement ? el.type.toLowerCase() : "";
      const disabled =
        ("disabled" in el && Boolean((el as HTMLButtonElement).disabled)) || el.getAttribute("aria-disabled") === "true";
      const checked =
        el instanceof HTMLInputElement
          ? el.checked
          : el.getAttribute("aria-checked") === "true";
      const isContentEditable = el.getAttribute("contenteditable") === "true" || (el as HTMLElement).isContentEditable;
      return { tag, role, type, disabled, checked, isContentEditable };
    });

    if (info.disabled) {
      throw new Error("Target element is disabled");
    }

    // 1. Checkbox / Radio / Switch
    if (
      typeof value === "boolean" ||
      info.type === "checkbox" ||
      info.type === "radio" ||
      info.role === "checkbox" ||
      info.role === "switch" ||
      info.role === "radio"
    ) {
      const want = typeof value === "boolean" ? value : String(value).toLowerCase() !== "false";
      if (info.type === "radio" || info.role === "radio") {
        if (want && !info.checked) {
          await handle.click({ timeout: 5_000 });
        }
        return;
      }
      if (info.checked !== want) {
        await handle.click({ timeout: 5_000 });
      }
      return;
    }

    // 2. Native <select>
    if (info.tag === "select") {
      const targets = Array.isArray(value) ? value.map(String) : [String(value)];
      const matchedValues = await handle.evaluate((el, desired) => {
        const sel = el as HTMLSelectElement;
        const chosen: string[] = [];
        for (const d of desired) {
          const norm = d.trim();
          const normLower = norm.toLowerCase();
          let found = Array.from(sel.options).find((o) => o.value === norm || (o.label || o.textContent || "").trim() === norm);
          if (!found) {
            found = Array.from(sel.options).find(
              (o) =>
                o.value.toLowerCase() === normLower ||
                (o.label || o.textContent || "").trim().toLowerCase() === normLower,
            );
          }
          if (found) chosen.push(found.value);
        }
        return chosen;
      }, targets);

      if (matchedValues.length === 0) {
        throw new Error(`No matching <option> found for value: ${JSON.stringify(value)}`);
      }
      await handle.selectOption(matchedValues.length === 1 && !Array.isArray(value) ? matchedValues[0]! : matchedValues);
      return;
    }

    const strVal = Array.isArray(value) ? value.join(", ") : String(value);

    // 3. ARIA combobox
    if (info.role === "combobox") {
      await handle.click({ timeout: 5_000 });
      await page.waitForTimeout(100).catch(() => {});
      const clickedOption = await page
        .evaluate((target) => {
          const normLower = target.trim().toLowerCase();
          const optsList = Array.from(document.querySelectorAll<HTMLElement>('[role="option"], [role="listbox"] li'));
          const visible = optsList.filter((o) => {
            const st = window.getComputedStyle(o);
            const r = o.getBoundingClientRect();
            return st.display !== "none" && st.visibility !== "hidden" && r.width > 0 && r.height > 0;
          });
          const match =
            visible.find((o) => (o.innerText || o.textContent || "").trim().toLowerCase() === normLower) ||
            visible.find((o) => (o.getAttribute("data-value") || "").trim().toLowerCase() === normLower);
          if (match) {
            match.click();
            return true;
          }
          return false;
        }, strVal)
        .catch(() => false);
      if (clickedOption) return;

      if (info.tag === "input" || info.isContentEditable) {
        if (opts?.clear) {
          await page.keyboard.press("ControlOrMeta+a").catch(() => {});
          await page.keyboard.press("Backspace").catch(() => {});
        }
        await page.keyboard.type(strVal);
        await page.waitForTimeout(120).catch(() => {});
        const afterOption = await page
          .evaluate((target) => {
            const normLower = target.trim().toLowerCase();
            const optsList = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
            const match = optsList.find((o) => (o.innerText || o.textContent || "").trim().toLowerCase() === normLower);
            if (match) {
              match.click();
              return true;
            }
            return false;
          }, strVal)
          .catch(() => false);
        if (!afterOption) {
          await page.keyboard.press("Enter").catch(() => {});
        }
      }
      return;
    }

    // 4. Text input / textarea / contenteditable
    await handle.click({ timeout: 5_000 });
    if (opts?.clear) {
      if (info.tag === "input" || info.tag === "textarea") {
        await handle.fill(strVal, { timeout: 5_000 }).catch(async () => {
          await page.keyboard.press("ControlOrMeta+a").catch(() => {});
          await page.keyboard.press("Backspace").catch(() => {});
          await page.keyboard.type(strVal);
        });
      } else {
        await page.keyboard.press("ControlOrMeta+a").catch(() => {});
        await page.keyboard.press("Backspace").catch(() => {});
        await page.keyboard.type(strVal);
      }
      return;
    }

    // clear === false: append / type onto existing content
    if (info.tag === "input" || info.tag === "textarea") {
      await handle.evaluate((el) => {
        const input = el as HTMLInputElement | HTMLTextAreaElement;
        const len = input.value?.length ?? 0;
        input.focus();
        try {
          input.setSelectionRange(len, len);
        } catch {}
      });
    }
    await page.keyboard.type(strVal);
  }

  async clickRef(
    rawUserId: string,
    opts: {
      ref?: string;
      snapshotId?: number;
      x?: number;
      y?: number;
      button?: "left" | "right" | "middle";
      doubleClick?: boolean;
      modifiers?: Array<"Alt" | "Control" | "Meta" | "Shift">;
      tab?: string | number;
    },
  ) {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const { page, meta } = await this.resolveTargetPage(state, opts.tab);
      this.assertAgentControl(state, false, page);

      const before = {
        url: page.url(),
        fingerprint: await getDomFingerprint(page),
        pageSet: new Set(this.getVisiblePages(state)),
        startedAt: Date.now(),
      };
      const button = opts.button || "left";
      const clickCount = opts.doubleClick ? 2 : 1;
      const modifiers = opts.modifiers || [];

      for (const m of modifiers) {
        await page.keyboard.down(m);
      }
      try {
        if (opts.ref) {
          this.assertTabSnapshot(meta, opts.snapshotId);
          await withRefRetry(async () => {
            const { handle } = await resolveRefHandle(page, meta.frameMap, opts.ref!);
            try {
              await scrollElementIntoView(handle);
              await handle.click({ button, clickCount, timeout: 10_000 });
            } finally {
              await handle.dispose().catch(() => {});
            }
          });
        } else if (typeof opts.x === "number" && typeof opts.y === "number") {
          const { cssX, cssY } = this.mapScreenshotCoords(meta, opts.x, opts.y);
          await page.mouse.click(cssX, cssY, { button, clickCount });
        } else {
          throw new Error("Either 'ref' or both 'x' and 'y' coordinates must be provided");
        }
      } finally {
        for (const m of modifiers.slice().reverse()) {
          await page.keyboard.up(m).catch(() => {});
        }
      }

      return this.finalizeInteraction(state, page, meta, before);
    });
  }

  async typeRef(
    rawUserId: string,
    opts: {
      ref: string;
      snapshotId?: number;
      text: string;
      submit?: boolean;
      clear?: boolean;
      tab?: string | number;
    },
  ) {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const { page, meta } = await this.resolveTargetPage(state, opts.tab);
      this.assertAgentControl(state, false, page);
      this.assertTabSnapshot(meta, opts.snapshotId);

      const before = {
        url: page.url(),
        fingerprint: await getDomFingerprint(page),
        pageSet: new Set(this.getVisiblePages(state)),
        startedAt: Date.now(),
      };

      await withRefRetry(async () => {
        const { handle } = await resolveRefHandle(page, meta.frameMap, opts.ref);
        try {
          await this.fillControlByHandle(page, handle, opts.text, { clear: opts.clear === true });
        } finally {
          await handle.dispose().catch(() => {});
        }
      });

      if (opts.submit) {
        await page.keyboard.press("Enter");
        return this.finalizeInteraction(state, page, meta, before, true);
      }

      return {
        url: this.displayUrl(page.url()),
        title: await page.title().catch(() => ""),
        tabId: meta.tabId,
      };
    });
  }

  async fillForm(
    rawUserId: string,
    opts: {
      fields: Array<{ ref: string; value: string | boolean | string[]; clear?: boolean }>;
      click?: string;
      submit?: boolean;
      snapshotId?: number;
      tab?: string | number;
    },
  ) {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const { page, meta } = await this.resolveTargetPage(state, opts.tab);
      this.assertAgentControl(state, false, page);
      this.assertTabSnapshot(meta, opts.snapshotId);

      const before = {
        url: page.url(),
        fingerprint: await getDomFingerprint(page),
        pageSet: new Set(this.getVisiblePages(state)),
        startedAt: Date.now(),
      };

      const filled: Array<{ ref: string; value: string | boolean | string[] }> = [];
      for (const field of opts.fields) {
        try {
          await withRefRetry(async () => {
            const { handle } = await resolveRefHandle(page, meta.frameMap, field.ref);
            try {
              await this.fillControlByHandle(page, handle, field.value, { clear: field.clear !== false });
            } finally {
              await handle.dispose().catch(() => {});
            }
          });
          filled.push({ ref: field.ref, value: field.value });
        } catch (err) {
          return {
            ok: false,
            filled,
            failed: {
              ref: field.ref,
              error: err instanceof Error ? err.message : String(err),
            },
            url: this.displayUrl(page.url()),
            title: await page.title().catch(() => ""),
            tabId: meta.tabId,
          };
        }
      }

      if (opts.click) {
        try {
          await withRefRetry(async () => {
            const { handle } = await resolveRefHandle(page, meta.frameMap, opts.click!);
            try {
              await scrollElementIntoView(handle);
              await handle.click({ timeout: 10_000 });
            } finally {
              await handle.dispose().catch(() => {});
            }
          });
        } catch (err) {
          return {
            ok: false,
            filled,
            failed: {
              ref: opts.click,
              error: err instanceof Error ? err.message : String(err),
            },
            url: this.displayUrl(page.url()),
            title: await page.title().catch(() => ""),
            tabId: meta.tabId,
          };
        }
      } else if (opts.submit) {
        await page.keyboard.press("Enter");
      }

      const finalState = await this.finalizeInteraction(state, page, meta, before, true);
      return {
        ok: true,
        filled,
        ...finalState,
      };
    });
  }

  async pressKey(
    rawUserId: string,
    key: string,
    ref?: string,
    snapshotId?: number,
    fromHuman = false,
    tab?: string | number,
  ) {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const { page, meta } = await this.resolveTargetPage(state, tab);
      this.assertAgentControl(state, fromHuman, page);

      const before = {
        url: page.url(),
        fingerprint: await getDomFingerprint(page),
        pageSet: new Set(this.getVisiblePages(state)),
        startedAt: Date.now(),
      };

      if (ref !== undefined) {
        this.assertTabSnapshot(meta, snapshotId);
        await withRefRetry(async () => {
          const { handle } = await resolveRefHandle(page, meta.frameMap, ref);
          try {
            await scrollElementIntoView(handle);
            await handle.focus();
          } finally {
            await handle.dispose().catch(() => {});
          }
        });
      }

      await page.keyboard.press(key);
      if (fromHuman) {
        await page.waitForLoadState("domcontentloaded", { timeout: 3_000 }).catch(() => {});
        return { url: page.url(), title: await page.title().catch(() => "") };
      }

      return this.finalizeInteraction(state, page, meta, before);
    });
  }

  async scroll(
    rawUserId: string,
    deltaY: number,
    scrollToY?: number,
    fromHuman = false,
    tab?: string | number,
  ): Promise<{ url: string; scrollY: number; tabId?: string }> {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const { page, meta } = await this.resolveTargetPage(state, tab);
      this.assertAgentControl(state, fromHuman, page);
      if (typeof scrollToY === "number") {
        await page.evaluate((y) => window.scrollTo(0, y), scrollToY);
      } else {
        await page.mouse.wheel(0, deltaY);
      }
      const scrollY = await page.evaluate(() => window.scrollY).catch(() => 0);
      return { url: this.displayUrl(page.url()), scrollY, ...(fromHuman ? {} : { tabId: meta.tabId }) };
    });
  }

  async hoverTarget(
    rawUserId: string,
    opts: { ref?: string; x?: number; y?: number; snapshotId?: number; tab?: string | number },
  ) {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const { page, meta } = await this.resolveTargetPage(state, opts.tab);
      this.assertAgentControl(state, false, page);

      const before = {
        url: page.url(),
        fingerprint: await getDomFingerprint(page),
        pageSet: new Set(this.getVisiblePages(state)),
        startedAt: Date.now(),
      };

      if (opts.ref) {
        this.assertTabSnapshot(meta, opts.snapshotId);
        await withRefRetry(async () => {
          const { handle } = await resolveRefHandle(page, meta.frameMap, opts.ref!);
          try {
            await scrollElementIntoView(handle);
            await handle.hover({ timeout: 10_000 });
          } finally {
            await handle.dispose().catch(() => {});
          }
        });
      } else if (typeof opts.x === "number" && typeof opts.y === "number") {
        const { cssX, cssY } = this.mapScreenshotCoords(meta, opts.x, opts.y);
        await page.mouse.move(cssX, cssY);
      } else {
        throw new Error("Either 'ref' or both 'x' and 'y' must be provided for browser_hover");
      }

      return this.finalizeInteraction(state, page, meta, before);
    });
  }

  async dragTarget(
    rawUserId: string,
    opts: {
      fromRef?: string;
      fromX?: number;
      fromY?: number;
      toRef?: string;
      toX?: number;
      toY?: number;
      steps?: number;
      snapshotId?: number;
      tab?: string | number;
    },
  ) {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const { page, meta } = await this.resolveTargetPage(state, opts.tab);
      this.assertAgentControl(state, false, page);

      const before = {
        url: page.url(),
        fingerprint: await getDomFingerprint(page),
        pageSet: new Set(this.getVisiblePages(state)),
        startedAt: Date.now(),
      };

      const resolvePoint = async (
        ref?: string,
        x?: number,
        y?: number,
        label = "source",
      ): Promise<{ x: number; y: number }> => {
        if (ref) {
          this.assertTabSnapshot(meta, opts.snapshotId);
          const { handle } = await resolveRefHandle(page, meta.frameMap, ref);
          try {
            await scrollElementIntoView(handle);
            const box = await handle.boundingBox();
            if (!box) throw new Error(`Element '${ref}' (${label}) has no bounding box`);
            return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
          } finally {
            await handle.dispose().catch(() => {});
          }
        }
        if (typeof x === "number" && typeof y === "number") {
          const mapped = this.mapScreenshotCoords(meta, x, y);
          return { x: mapped.cssX, y: mapped.cssY };
        }
        throw new Error(`Missing ${label} ref or coordinates for browser_drag`);
      };

      const fromPt = await resolvePoint(opts.fromRef, opts.fromX, opts.fromY, "source");
      const toPt = await resolvePoint(opts.toRef, opts.toX, opts.toY, "destination");
      const steps = Math.min(50, Math.max(2, Math.floor(opts.steps ?? 12)));

      await page.mouse.move(fromPt.x, fromPt.y);
      await page.mouse.down();
      await page.mouse.move(toPt.x, toPt.y, { steps });
      await page.mouse.up();

      return this.finalizeInteraction(state, page, meta, before);
    });
  }

  async waitForCondition(
    rawUserId: string,
    opts: {
      selector?: string;
      text?: string;
      textGone?: string;
      urlIncludes?: string;
      state?: "visible" | "hidden" | "attached" | "enabled";
      networkIdle?: boolean;
      timeoutS?: number;
      includeSnapshot?: boolean;
      tab?: string | number;
    },
  ) {
    if (!opts.selector && !opts.text && !opts.textGone && !opts.urlIncludes && !opts.networkIdle) {
      throw new Error("Provide at least one condition: selector, text, text_gone, url_includes, or network_idle");
    }
    const sandboxState = await this.ensureUserState(rawUserId);
    return this.withLock(sandboxState, async () => {
      const { page, meta } = await this.resolveTargetPage(sandboxState, opts.tab);
      const startedAt = Date.now();
      const totalTimeoutMs = Math.min(60, Math.max(1, opts.timeoutS ?? 15)) * 1000;
      const deadline = startedAt + totalTimeoutMs;
      const remaining = () => Math.max(50, deadline - Date.now());

      try {
        if (opts.urlIncludes) {
          const needle = opts.urlIncludes;
          await page.waitForURL((u) => u.toString().includes(needle), { timeout: remaining() });
        }
        if (opts.selector) {
          const desiredState = opts.state || "visible";
          if (desiredState === "enabled") {
            await page.waitForFunction(
              (sel) => {
                const el = document.querySelector(sel) as HTMLButtonElement | null;
                return Boolean(el && !el.disabled && el.getAttribute("aria-disabled") !== "true");
              },
              opts.selector,
              { timeout: remaining() },
            );
          } else {
            await page.locator(opts.selector).first().waitFor({ state: desiredState, timeout: remaining() });
          }
        }
        if (opts.text) {
          await page.waitForFunction(
            (needle) => (document.body?.innerText || "").includes(needle),
            opts.text,
            { timeout: remaining() },
          );
        }
        if (opts.textGone) {
          await page.waitForFunction(
            (needle) => !(document.body?.innerText || "").includes(needle),
            opts.textGone,
            { timeout: remaining() },
          );
        }
        if (opts.networkIdle) {
          await page.waitForLoadState("networkidle", { timeout: remaining() });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`browser_wait timed out/failed at ${this.displayUrl(page.url())}: ${msg}`);
      }

      const elapsed_ms = Date.now() - startedAt;
      const snap = opts.includeSnapshot ? await this.runSnapshotOnPage(sandboxState, page, meta) : null;
      return {
        matched: true,
        elapsed_ms,
        url: this.displayUrl(page.url()),
        title: await page.title().catch(() => ""),
        tabId: meta.tabId,
        ...(snap ? { snapshotId: snap.snapshotId, elements: snap.elements } : {}),
      };
    });
  }

  async uploadFiles(
    rawUserId: string,
    opts: { ref: string; paths: string[]; snapshotId?: number; tab?: string | number },
  ) {
    if (!opts.paths || opts.paths.length === 0) {
      throw new Error("paths must contain at least one workspace file path");
    }
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const { page, meta } = await this.resolveTargetPage(state, opts.tab);
      this.assertAgentControl(state, false, page);
      this.assertTabSnapshot(meta, opts.snapshotId);

      const fullPaths: string[] = [];
      const relPaths: string[] = [];
      for (const p of opts.paths) {
        const resolved = await this.resolveWorkspacePathSafe(state.workspaceDir, p);
        const info = await stat(resolved);
        if (!info.isFile()) {
          throw new Error(`Not a file: ${p}`);
        }
        fullPaths.push(resolved);
        relPaths.push(path.relative(state.workspaceDir, resolved));
      }

      const before = {
        url: page.url(),
        fingerprint: await getDomFingerprint(page),
        pageSet: new Set(this.getVisiblePages(state)),
        startedAt: Date.now(),
      };

      const { handle } = await resolveRefHandle(page, meta.frameMap, opts.ref);
      try {
        await scrollElementIntoView(handle);
        const isFileInput = await handle.evaluate(
          (el) => el instanceof HTMLInputElement && el.type.toLowerCase() === "file",
        );
        if (isFileInput) {
          await handle.setInputFiles(fullPaths);
        } else {
          meta.suppressFileChooserModal = true;
          try {
            const chooserPromise = page.waitForEvent("filechooser", { timeout: 6_000 });
            await handle.click({ timeout: 5_000 });
            const chooser = await chooserPromise;
            if (!chooser.isMultiple() && fullPaths.length > 1) {
              throw new Error("This file input only accepts a single file");
            }
            await chooser.setFiles(fullPaths);
          } finally {
            meta.suppressFileChooserModal = false;
          }
        }
      } finally {
        await handle.dispose().catch(() => {});
      }

      const final = await this.finalizeInteraction(state, page, meta, before);
      return {
        ok: true,
        uploaded: relPaths,
        ...final,
      };
    });
  }

  async handleDialog(
    rawUserId: string,
    opts: { action: "accept" | "dismiss"; promptText?: string; tab?: string | number },
  ) {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const { meta } = await this.resolveTargetPage(state, opts.tab);
      meta.armedDialog = {
        action: opts.action,
        ...(opts.promptText !== undefined ? { promptText: opts.promptText } : {}),
      };
      return {
        armed: true,
        action: opts.action,
        ...(opts.promptText !== undefined ? { prompt_text: opts.promptText } : {}),
        tabId: meta.tabId,
        note: "Next alert/confirm/prompt dialog on this tab will use this action automatically.",
        ...(meta.lastDialog ? { last_dialog: meta.lastDialog } : {}),
      };
    });
  }

  async evalInPage(
    rawUserId: string,
    opts: { expression: string; arg?: unknown; tab?: string | number; timeoutS?: number },
  ): Promise<{ result: unknown; truncated?: boolean; tabId: string; url: string }> {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const { page, meta } = await this.resolveTargetPage(state, opts.tab);
      const timeoutMs = Math.min(30, Math.max(1, opts.timeoutS ?? 10)) * 1000;
      const trimmed = opts.expression.trim();
      if (!trimmed) throw new Error("expression must not be empty");

      let timer: ReturnType<typeof setTimeout> | undefined;
      const argJson = opts.arg === undefined ? "undefined" : JSON.stringify(opts.arg);
      const cdp = await state.context!.newCDPSession(page);

      const runCdpEval = async (): Promise<unknown> => {
        const exprScript = `(async (arg) => { const __r = (${trimmed}); return typeof __r === "function" ? await __r(arg) : await __r; })(${argJson})`;
        let res = (await cdp.send("Runtime.evaluate", {
          expression: exprScript,
          awaitPromise: true,
          returnByValue: true,
        })) as {
          result?: { type?: string; value?: unknown; description?: string };
          exceptionDetails?: { text?: string; exception?: { className?: string; description?: string } };
        };

        if (res.exceptionDetails?.exception?.className === "SyntaxError") {
          const stmtScript = `(async (arg) => {\n${trimmed}\n})(${argJson})`;
          res = (await cdp.send("Runtime.evaluate", {
            expression: stmtScript,
            awaitPromise: true,
            returnByValue: true,
          })) as typeof res;
        }

        if (res.exceptionDetails) {
          const desc =
            res.exceptionDetails.exception?.description ||
            res.exceptionDetails.text ||
            "Evaluation error";
          throw new Error(desc);
        }
        return res.result?.value;
      };

      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`browser_eval timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
      });

      const rawResult = await Promise.race([runCdpEval(), timeoutPromise]).finally(() => {
        if (timer) clearTimeout(timer);
        void cdp.detach().catch(() => {});
      });

      const MAX_BYTES = 50_000;
      let serialized = "";
      try {
        serialized = JSON.stringify(rawResult === undefined ? null : rawResult);
      } catch {
        serialized = JSON.stringify(String(rawResult));
      }
      if (serialized && Buffer.byteLength(serialized, "utf8") > MAX_BYTES) {
        return {
          result: serialized.slice(0, MAX_BYTES),
          truncated: true,
          tabId: meta.tabId,
          url: this.displayUrl(page.url()),
        };
      }

      return {
        result: rawResult === undefined ? null : rawResult,
        tabId: meta.tabId,
        url: this.displayUrl(page.url()),
      };
    });
  }

  async manageStorage(
    rawUserId: string,
    opts: {
      action: "export_cookies" | "import_cookies" | "list_domains" | "clear_domain";
      domain?: string;
      path?: string;
      format?: "json" | "netscape";
    },
  ) {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      await this.getActivePage(state);
      const ctx = state.context!;

      if (opts.action === "list_domains") {
        const cookies = await ctx.cookies();
        const counts = new Map<string, number>();
        for (const c of cookies) {
          const dom = (c.domain || "").replace(/^\.+/, "").toLowerCase() || "(unknown)";
          counts.set(dom, (counts.get(dom) || 0) + 1);
        }
        const domains = Array.from(counts.entries())
          .map(([domain, count]) => ({ domain, count }))
          .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));
        return { action: "list_domains", total_cookies: cookies.length, domains };
      }

      if (opts.action === "clear_domain") {
        const domain = (opts.domain || "").trim();
        if (!domain) {
          throw new Error("domain is required when action is 'clear_domain'");
        }
        const before = await ctx.cookies();
        const matching = before.filter((c) => matchCookieDomain(c.domain || "", domain));
        const bare = domain.replace(/^\.+/, "");
        await ctx.clearCookies({ domain: bare }).catch(() => {});
        await ctx.clearCookies({ domain: `.${bare}` }).catch(() => {});
        const after = await ctx.cookies();
        for (const rem of after) {
          if (matchCookieDomain(rem.domain || "", bare)) {
            await ctx.clearCookies({ domain: rem.domain, name: rem.name }).catch(() => {});
          }
        }
        const finalCount = (await ctx.cookies()).filter((c) => matchCookieDomain(c.domain || "", bare)).length;
        return {
          action: "clear_domain",
          domain: bare,
          cleared: Math.max(0, matching.length - finalCount),
        };
      }

      if (opts.action === "export_cookies") {
        const cookies = await ctx.cookies();
        const filtered = opts.domain
          ? cookies.filter((c) => matchCookieDomain(c.domain || "", opts.domain!))
          : cookies;
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const domSlug = opts.domain
          ? opts.domain.replace(/[^a-zA-Z0-9.-]/g, "_").replace(/^\.+/, "")
          : "all";
        const defaultExt = opts.format === "netscape" ? "txt" : "json";
        const relTarget = (opts.path || "").trim() || `cookies/cookies-${domSlug}-${stamp}.${defaultExt}`;
        const fmt = detectCookieFormat(relTarget, opts.format);
        const resolved = await this.resolveWorkspacePathSafe(state.workspaceDir, relTarget);
        await mkdir(path.dirname(resolved), { recursive: true });
        const body =
          fmt === "netscape" ? serializeNetscapeCookies(filtered) : JSON.stringify(filtered, null, 2) + "\n";
        await writeFile(resolved, body, { encoding: "utf8", mode: 0o600 });
        await chmod(resolved, 0o600).catch(() => {});
        const domains = Array.from(new Set(filtered.map((c) => c.domain.replace(/^\.+/, "")))).sort();
        return {
          action: "export_cookies",
          path: path.relative(state.workspaceDir, resolved),
          format: fmt,
          count: filtered.length,
          domains,
        };
      }

      if (opts.action === "import_cookies") {
        const relTarget = (opts.path || "").trim();
        if (!relTarget) {
          throw new Error("path is required when action is 'import_cookies'");
        }
        const resolved = await this.resolveWorkspacePathSafe(state.workspaceDir, relTarget);
        const raw = await readFile(resolved, "utf8");
        const fmt = detectCookieFormat(resolved, opts.format);
        const cookies = fmt === "netscape" ? parseNetscapeCookies(raw) : normalizeJsonCookies(raw);
        if (cookies.length > 0) {
          await ctx.addCookies(cookies);
        }
        const domains = Array.from(
          new Set(cookies.map((c) => (c.domain || "").replace(/^\.+/, "")).filter(Boolean)),
        ).sort();
        return {
          action: "import_cookies",
          path: path.relative(state.workspaceDir, resolved),
          format: fmt,
          imported: cookies.length,
          domains,
        };
      }

      throw new Error(`Unsupported browser_storage action: ${opts.action}`);
    });
  }

  private async getTabList(state: UserSandboxState): Promise<TabListEntry[]> {
    if (!state.context) return [];
    const pages = this.getVisiblePages(state);
    return Promise.all(
      pages.map(async (p, index) => {
        const meta = this.ensureTabMeta(state, p);
        const rawUrl = p.url();
        const isHome = this.isHomeUrl(rawUrl);
        return {
          index,
          tabId: meta.tabId,
          owner: meta.owner,
          title: isHome ? "Home" : (await p.title().catch(() => "")) || rawUrl || "New Tab",
          url: this.displayUrl(rawUrl),
          active: p === state.page,
        };
      }),
    );
  }

  async listTabs(rawUserId: string) {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      await this.getActivePage(state);
      return { tabs: await this.getTabList(state) };
    });
  }

  async newTab(rawUserId: string, url?: string, opts?: { background?: boolean }) {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      await this.getActivePage(state);
      const isBg = opts?.background === true;
      const { page, meta } = await this.createPageWithSpec(state, {
        owner: isBg ? "agent" : "user",
        hidden: false,
        focus: !isBg,
      });
      if (!isBg) {
        state.snapshotId += 1;
      }
      const target = this.normalizeNavTarget(state.userId, url || "");
      await page.goto(target, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
      this.persistTabs(state);
      return { tabId: meta.tabId, owner: meta.owner, tabs: await this.getTabList(state) };
    });
  }

  async selectTab(rawUserId: string, indexOrTab: number | string) {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const { page } = await this.resolveTargetPage(state, indexOrTab, { bringToFront: true });
      if (state.page !== page) state.snapshotId += 1;
      state.page = page;
      return { tabs: await this.getTabList(state) };
    });
  }

  async closeTab(rawUserId: string, indexOrTab: number | string) {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      await this.getActivePage(state);
      const pages = this.getVisiblePages(state);
      const { page: target } = await this.resolveTargetPage(state, indexOrTab);
      const index = pages.indexOf(target);
      if (pages.length <= 1) {
        await target.goto(this.homeUrl(state.userId), { waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => {});
        state.page = target;
        state.snapshotId += 1;
      } else {
        await target.close().catch(() => {});
        const remaining = this.getVisiblePages(state);
        if (!state.page || state.page.isClosed()) {
          state.page = remaining[Math.max(0, Math.min(index, remaining.length - 1))] || null;
          state.snapshotId += 1;
        }
      }
      this.persistTabs(state);
      return { tabs: await this.getTabList(state) };
    });
  }

  private async resizePngInBrowser(page: Page, buf: Buffer, targetW: number, targetH: number): Promise<Buffer> {
    const b64 = buf.toString("base64");
    const resizedB64 = await page
      .evaluate(
        async ({ srcB64, w, h }) => {
          const bin = atob(srcB64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const blob = new Blob([bytes], { type: "image/png" });
          const bmp = await createImageBitmap(blob);
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(w));
          canvas.height = Math.max(1, Math.round(h));
          const ctx = canvas.getContext("2d");
          if (!ctx) return srcB64;
          ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
          bmp.close();
          const dataUrl = canvas.toDataURL("image/png");
          return dataUrl.split(",")[1] || srcB64;
        },
        { srcB64: b64, w: targetW, h: targetH },
      )
      .catch(() => b64);
    return Buffer.from(resizedB64, "base64");
  }

  async captureScreenshot(
    rawUserId: string,
    opts?: {
      savePath?: string;
      returnImage?: boolean;
      save?: boolean;
      maxEdge?: number;
      region?: { x: number; y: number; w: number; h: number };
      ref?: string;
      fullPage?: boolean;
      snapshotId?: number;
      tab?: string | number;
    },
  ): Promise<{
    base64?: string;
    width: number;
    height: number;
    scale_factor: number;
    url: string;
    tabId: string;
    capturedAt: string;
    savedPath?: string;
  }> {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const { page, meta } = await this.resolveTargetPage(state, opts?.tab);
      const vp = page.viewportSize() || { width: 1280, height: 800 };
      const maxEdge = opts?.maxEdge === undefined ? 1280 : Math.max(0, Math.floor(opts.maxEdge));
      let buf: Buffer;
      let sourceW = vp.width;
      let regionOffset = { x: 0, y: 0 };

      if (opts?.ref) {
        this.assertTabSnapshot(meta, opts.snapshotId);
        const { handle } = await resolveRefHandle(page, meta.frameMap, opts.ref);
        try {
          await scrollElementIntoView(handle);
          const box = await handle.boundingBox();
          if (box) regionOffset = { x: box.x, y: box.y };
          buf = await handle.screenshot({ type: "png" });
          const rawDims = readPngDimensions(buf);
          sourceW = rawDims.width || box?.width || vp.width;
          if (maxEdge > 0 && rawDims.width > 0 && rawDims.height > 0) {
            const maxDim = Math.max(rawDims.width, rawDims.height);
            if (maxDim > maxEdge) {
              const s = maxEdge / maxDim;
              buf = await this.resizePngInBrowser(page, buf, rawDims.width * s, rawDims.height * s);
            }
          }
        } finally {
          await handle.dispose().catch(() => {});
        }
      } else if (opts?.region) {
        const rx = Math.max(0, Math.floor(opts.region.x));
        const ry = Math.max(0, Math.floor(opts.region.y));
        const rw = Math.max(1, Math.floor(opts.region.w));
        const rh = Math.max(1, Math.floor(opts.region.h));
        regionOffset = { x: rx, y: ry };
        sourceW = rw;
        const targetScale = maxEdge > 0 && Math.max(rw, rh) > maxEdge ? maxEdge / Math.max(rw, rh) : 1;
        let captured: Buffer | null = null;
        const cdp = await state.context!.newCDPSession(page).catch(() => null);
        if (cdp) {
          try {
            const res = (await cdp.send("Page.captureScreenshot", {
              format: "png",
              clip: { x: rx, y: ry, width: rw, height: rh, scale: targetScale },
            })) as { data: string };
            captured = Buffer.from(res.data, "base64");
          } catch {
            captured = null;
          } finally {
            await cdp.detach().catch(() => {});
          }
        }
        if (!captured) {
          captured = await page.screenshot({ type: "png", clip: { x: rx, y: ry, width: rw, height: rh } });
          const rawDims = readPngDimensions(captured);
          if (targetScale < 1 && rawDims.width > 0 && rawDims.height > 0) {
            captured = await this.resizePngInBrowser(page, captured, rawDims.width * targetScale, rawDims.height * targetScale);
          }
        }
        buf = captured;
      } else if (opts?.fullPage) {
        buf = await page.screenshot({ type: "png", fullPage: true });
        const rawDims = readPngDimensions(buf);
        sourceW = rawDims.width || vp.width;
        if (maxEdge > 0 && rawDims.width > 0 && rawDims.height > 0) {
          const maxDim = Math.max(rawDims.width, rawDims.height);
          if (maxDim > maxEdge) {
            const s = maxEdge / maxDim;
            buf = await this.resizePngInBrowser(page, buf, rawDims.width * s, rawDims.height * s);
          }
        }
      } else {
        sourceW = vp.width;
        const targetScale =
          maxEdge > 0 && Math.max(vp.width, vp.height) > maxEdge ? maxEdge / Math.max(vp.width, vp.height) : 1;
        if (targetScale < 1) {
          let captured: Buffer | null = null;
          const cdp = await state.context!.newCDPSession(page).catch(() => null);
          if (cdp) {
            try {
              const res = (await cdp.send("Page.captureScreenshot", {
                format: "png",
                clip: { x: 0, y: 0, width: vp.width, height: vp.height, scale: targetScale },
              })) as { data: string };
              captured = Buffer.from(res.data, "base64");
            } catch {
              captured = null;
            } finally {
              await cdp.detach().catch(() => {});
            }
          }
          if (!captured) {
            captured = await page.screenshot({ type: "png" });
            captured = await this.resizePngInBrowser(page, captured, vp.width * targetScale, vp.height * targetScale);
          }
          buf = captured;
        } else {
          buf = await page.screenshot({ type: "png" });
        }
      }

      const finalDims = readPngDimensions(buf);
      const finalWidth = finalDims.width || sourceW;
      const finalHeight = finalDims.height || vp.height;
      const actualScale = sourceW > 0 ? finalWidth / sourceW : 1;

      meta.lastScreenshot = {
        width: finalWidth,
        height: finalHeight,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
        scaleFactor: actualScale,
        regionOffset,
      };

      const shouldSave = opts?.save !== false;
      let savedPath: string | undefined;
      if (shouldSave) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const targetPath = opts?.savePath?.trim() ? opts.savePath.trim() : `screenshots/screenshot-${stamp}.png`;
        const resolved = await this.resolveWorkspacePathSafe(state.workspaceDir, targetPath);
        await mkdir(path.dirname(resolved), { recursive: true });
        await writeFile(resolved, buf);
        savedPath = path.relative(state.workspaceDir, resolved);
      }

      const shouldReturnImage = opts?.returnImage !== false;
      return {
        ...(shouldReturnImage ? { base64: buf.toString("base64") } : {}),
        width: finalWidth,
        height: finalHeight,
        scale_factor: Number(actualScale.toFixed(4)),
        url: this.displayUrl(page.url()),
        tabId: meta.tabId,
        capturedAt: new Date().toISOString(),
        ...(savedPath ? { savedPath } : {}),
      };
    });
  }

  async screenshot(
    rawUserId: string,
    savePath?: string,
  ): Promise<{
    base64: string;
    width: number;
    height: number;
    scrollY: number;
    scrollHeight: number;
    clientHeight: number;
    url: string;
    capturedAt: string;
    tabs: TabListEntry[];
    fileChooser: { id: number; multiple: boolean } | null;
    savedPath?: string;
    exportedClipboard?: string;
  }> {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const page = await this.getActivePage(state);
      const buf = await page.screenshot({ type: "png" });
      const vp = page.viewportSize() || { width: 1280, height: 800 };
      const metrics = await page
        .evaluate(() => ({
          scrollY: window.scrollY || 0,
          scrollHeight: document.documentElement?.scrollHeight || window.innerHeight || 0,
          clientHeight: window.innerHeight || 0,
          exportSeq: Number((window as unknown as { __obxExportSeq?: number }).__obxExportSeq || 0),
          exportedText: String((window as unknown as { __obxExportedText?: string }).__obxExportedText || ""),
        }))
        .catch(() => ({ scrollY: 0, scrollHeight: vp.height, clientHeight: vp.height, exportSeq: 0, exportedText: "" }));
      let exportedClipboard: string | undefined;
      if (metrics.exportSeq > 0 && metrics.exportSeq !== state.lastExportSeq && metrics.exportedText) {
        state.lastExportSeq = metrics.exportSeq;
        exportedClipboard = metrics.exportedText;
      }
      let savedPath: string | undefined;
      if (savePath && savePath.trim()) {
        const resolved = await this.resolveWorkspacePathSafe(state.workspaceDir, savePath.trim());
        await mkdir(path.dirname(resolved), { recursive: true });
        await writeFile(resolved, buf);
        savedPath = path.relative(state.workspaceDir, resolved);
      }
      return {
        base64: buf.toString("base64"),
        width: vp.width,
        height: vp.height,
        scrollY: metrics.scrollY,
        scrollHeight: metrics.scrollHeight,
        clientHeight: metrics.clientHeight,
        url: this.displayUrl(page.url()),
        capturedAt: new Date().toISOString(),
        tabs: await this.getTabList(state),
        fileChooser: state.pendingFileChooser
          ? { id: state.pendingFileChooser.id, multiple: state.pendingFileChooser.multiple }
          : null,
        ...(savedPath ? { savedPath } : {}),
        ...(exportedClipboard ? { exportedClipboard } : {}),
      };
    });
  }

  async clickAt(
    rawUserId: string,
    x: number,
    y: number,
    button: "left" | "right" | "middle" = "left",
  ): Promise<{ ok: true }> {
    const state = await this.ensureUserState(rawUserId);
    if (state.holder === "human") state.humanLastActiveAt = Date.now();
    return this.withLock(state, async () => {
      const page = await this.getActivePage(state);
      await page.mouse.click(x, y, { button });
      await page.waitForLoadState("domcontentloaded", { timeout: 2_000 }).catch(() => {});
      return { ok: true };
    });
  }

  async dragAt(rawUserId: string, fromX: number, fromY: number, toX: number, toY: number): Promise<{ ok: true }> {
    const state = await this.ensureUserState(rawUserId);
    if (state.holder === "human") state.humanLastActiveAt = Date.now();
    return this.withLock(state, async () => {
      const page = await this.getActivePage(state);
      await page.mouse.move(fromX, fromY);
      await page.mouse.down();
      await page.mouse.move(toX, toY, { steps: 12 });
      await page.mouse.up();
      return { ok: true };
    });
  }

  async getSelectionText(rawUserId: string): Promise<{ text: string }> {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const page = await this.getActivePage(state);
      const text = await page.evaluate(() => {
        const ae = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
        if (
          ae &&
          (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA") &&
          typeof ae.selectionStart === "number" &&
          typeof ae.selectionEnd === "number" &&
          ae.selectionEnd > ae.selectionStart
        ) {
          return ae.value.slice(ae.selectionStart, ae.selectionEnd);
        }
        const sel = window.getSelection()?.toString() || "";
        if (sel) return sel;
        return String((window as unknown as { __obxExportedText?: string }).__obxExportedText || "");
      });
      return { text };
    });
  }

  async toggleCookieEditor(rawUserId: string): Promise<{
    opened: boolean;
    targetUrl: string;
    tabs: TabListEntry[];
    control: { holder: SandboxControlHolder; userId: string; handoff: HumanHandoffRequest | null };
  }> {
    const state = await this.ensureUserState(rawUserId);
    const extDir = process.env.COOKIE_EDITOR_EXTENSION_DIR || "/app/extensions/cookie-editor";
    const extId = computeChromeExtensionId(extDir);
    const basePopupUrl = `chrome-extension://${extId}/interface/popup/cookie-list.html`;

    const res = await this.withLock(state, async () => {
      const active = await this.getActivePage(state);
      const pages = this.getVisiblePages(state);

      // Toggle closed if currently viewing Cookie-Editor
      if (active.url().startsWith(basePopupUrl)) {
        if (pages.length > 1) {
          const idx = pages.indexOf(active);
          await active.close().catch(() => {});
          const remaining = this.getVisiblePages(state);
          state.page = remaining[Math.max(0, Math.min(idx - 1, remaining.length - 1))] || remaining[0] || null;
          if (state.page) await state.page.bringToFront().catch(() => {});
          state.snapshotId += 1;
        } else {
          await active.goto(this.homeUrl(state.userId), { waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => {});
          state.snapshotId += 1;
        }
        return { opened: false, targetUrl: state.page ? this.displayUrl(state.page.url()) : "", tabs: await this.getTabList(state) };
      }

      // Determine target site URL
      let targetUrl = "";
      const activeRaw = active.url();
      if (/^https?:\/\//i.test(activeRaw) && !this.isHomeUrl(activeRaw)) {
        targetUrl = activeRaw;
      } else {
        for (let i = pages.length - 1; i >= 0; i--) {
          const u = pages[i]!.url();
          if (/^https?:\/\//i.test(u) && !this.isHomeUrl(u)) {
            targetUrl = u;
            break;
          }
        }
      }

      const editorUrl = targetUrl
        ? `${basePopupUrl}?targetUrl=${encodeURIComponent(targetUrl)}`
        : basePopupUrl;

      // Reuse an existing Cookie-Editor tab if one is already open, else open a new tab
      const existingEditor = pages.find((p) => p.url().startsWith(basePopupUrl));
      if (existingEditor) {
        state.page = existingEditor;
        state.snapshotId += 1;
        await existingEditor.bringToFront().catch(() => {});
        await existingEditor.goto(editorUrl, { waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      } else {
        const page = await state.context!.newPage();
        state.page = page;
        state.snapshotId += 1;
        await page.goto(editorUrl, { waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
      }

      state.holder = "human";
      state.humanLastActiveAt = Date.now();
      return { opened: true, targetUrl, tabs: await this.getTabList(state) };
    });

    const control = await this.getControl(rawUserId);
    return { ...res, control };
  }

  async inspectContextAt(
    rawUserId: string,
    x: number,
    y: number,
  ): Promise<{ selection: string; linkUrl: string | null; isEditable: boolean; elementText: string }> {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const page = await this.getActivePage(state);
      return page.evaluate(
        ({ px, py }) => {
          let selection = "";
          const ae = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
          if (
            ae &&
            (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA") &&
            typeof ae.selectionStart === "number" &&
            typeof ae.selectionEnd === "number" &&
            ae.selectionEnd > ae.selectionStart
          ) {
            selection = ae.value.slice(ae.selectionStart, ae.selectionEnd);
          } else {
            selection = window.getSelection()?.toString() || "";
          }
          const el = document.elementFromPoint(px, py) as HTMLElement | null;
          const anchor = el?.closest("a") as HTMLAnchorElement | null;
          const linkUrl = anchor?.href || null;
          const isEditable = Boolean(
            el &&
              (el.tagName === "INPUT" ||
                el.tagName === "TEXTAREA" ||
                el.isContentEditable ||
                el.closest("[contenteditable='true']")),
          );
          const elementText = (el?.innerText || el?.textContent || "").trim().slice(0, 500);
          return { selection, linkUrl, isEditable, elementText };
        },
        { px: x, py: y },
      );
    });
  }

  async fulfillFileChooser(
    rawUserId: string,
    files: Array<{ name: string; mimeType: string; buffer: Buffer }>,
  ): Promise<{ ok: true; count: number }> {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const pending = state.pendingFileChooser;
      if (!pending) {
        throw new Error("No pending browser file upload dialog");
      }
      state.pendingFileChooser = null;
      await pending.chooser.setFiles(files);
      const page = await this.getActivePage(state);
      await page.waitForTimeout(300).catch(() => {});
      return { ok: true, count: files.length };
    });
  }

  async fulfillFileChooserFromWorkspace(
    rawUserId: string,
    relPaths: string[],
  ): Promise<{ ok: true; count: number; paths: string[] }> {
    const state = await this.ensureUserState(rawUserId);
    const cleaned = relPaths.map((p) => String(p || "").trim()).filter(Boolean);
    if (cleaned.length === 0) {
      throw new Error("No workspace file selected");
    }
    return this.withLock(state, async () => {
      const pending = state.pendingFileChooser;
      if (!pending) {
        throw new Error("No pending browser file upload dialog");
      }
      if (!pending.multiple && cleaned.length > 1) {
        throw new Error("This file input only accepts a single file");
      }
      const fullPaths: string[] = [];
      const relOut: string[] = [];
      for (const rel of cleaned) {
        const resolved = await this.resolveWorkspacePathSafe(state.workspaceDir, rel);
        const info = await stat(resolved);
        if (!info.isFile()) {
          throw new Error(`Not a file: ${rel}`);
        }
        fullPaths.push(resolved);
        relOut.push(path.relative(state.workspaceDir, resolved));
      }
      state.pendingFileChooser = null;
      await pending.chooser.setFiles(fullPaths);
      const page = await this.getActivePage(state);
      await page.waitForTimeout(300).catch(() => {});
      return { ok: true, count: fullPaths.length, paths: relOut };
    });
  }

  async cancelFileChooser(rawUserId: string): Promise<{ ok: true }> {
    const state = await this.ensureUserState(rawUserId);
    state.pendingFileChooser = null;
    return { ok: true };
  }

  async typeText(rawUserId: string, text: string): Promise<{ ok: true }> {
    const state = await this.ensureUserState(rawUserId);
    if (state.holder === "human") state.humanLastActiveAt = Date.now();
    return this.withLock(state, async () => {
      const page = await this.getActivePage(state);
      await page.keyboard.insertText(text);
      return { ok: true };
    });
  }

  async saveCurrentPage(
    rawUserId: string,
  ): Promise<{ path: string; bytes: number; title: string; imagesEmbedded: number }> {
    const state = await this.ensureUserState(rawUserId);
    const extracted = await this.withLock(state, async () => {
      const page = await this.getActivePage(state);
      const currentUrl = page.url();
      if (!currentUrl || currentUrl === "about:blank" || this.isHomeUrl(currentUrl)) {
        throw new Error("Navigate to a webpage before saving");
      }
      return extractReadableArticleHtml(page);
    });

    const slug =
      extracted.title
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 72) || "webpage";
    const saved = await this.writeFile(rawUserId, `articles/${slug}.html`, extracted.singleHtml, false);
    return {
      path: saved.path,
      bytes: saved.bytes,
      title: extracted.title,
      imagesEmbedded: extracted.imagesEmbedded,
    };
  }

  async getNetworkLog(
    rawUserId: string,
    opts?: {
      filterUrl?: string;
      resourceTypes?: string[];
      onlyApi?: boolean;
      method?: string;
      statusMin?: number;
      statusMax?: number;
      includeBodies?: boolean;
      entryId?: number;
      limit?: number;
      clear?: boolean;
    },
  ): Promise<{
    totalBuffered: number;
    returned?: number;
    cleared?: number;
    entry?: NetworkLogEntry | null;
    entries?: NetworkLogEntry[];
  }> {
    const state = await this.ensureUserState(rawUserId);
    if (opts?.clear) {
      const cleared = state.networkLog.length;
      state.networkLog = [];
      return { totalBuffered: 0, cleared };
    }
    if (typeof opts?.entryId === "number") {
      const found = state.networkLog.find((e) => e.id === opts.entryId) || null;
      return { totalBuffered: state.networkLog.length, entry: found };
    }
    let items = state.networkLog.slice();
    if (opts?.onlyApi) {
      items = items.filter(
        (e) =>
          e.resourceType === "xhr" ||
          e.resourceType === "fetch" ||
          /json|graphql/i.test(e.contentType),
      );
    }
    if (opts?.resourceTypes && opts.resourceTypes.length > 0) {
      const allowed = new Set(opts.resourceTypes.map((t) => t.toLowerCase()));
      items = items.filter((e) => allowed.has(e.resourceType.toLowerCase()));
    }
    if (opts?.filterUrl) {
      const needle = opts.filterUrl.toLowerCase();
      items = items.filter((e) => e.url.toLowerCase().includes(needle));
    }
    if (opts?.method) {
      const m = opts.method.toUpperCase();
      items = items.filter((e) => e.method.toUpperCase() === m);
    }
    if (typeof opts?.statusMin === "number") {
      items = items.filter((e) => e.status !== null && e.status >= opts.statusMin!);
    }
    if (typeof opts?.statusMax === "number") {
      items = items.filter((e) => e.status !== null && e.status <= opts.statusMax!);
    }
    const limit = Math.min(Math.max(1, opts?.limit ?? 30), 100);
    const sliced = items.slice(-limit).reverse();
    const entries = opts?.includeBodies
      ? sliced
      : sliced.map(({ postData: _p, responseBody: _b, ...rest }) => ({
          ...rest,
          ...(rest.contentType && _b ? { responseBodyChars: _b.length } : {}),
        }));
    return {
      totalBuffered: state.networkLog.length,
      returned: entries.length,
      entries,
    };
  }

  async savePdf(
    rawUserId: string,
    opts?: {
      savePath?: string;
      format?: "Letter" | "A4" | "Legal";
      landscape?: boolean;
      printBackground?: boolean;
      scale?: number;
      tab?: string | number;
    },
  ): Promise<{ path: string; bytes: number; url: string; title: string }> {
    const state = await this.ensureUserState(rawUserId);
    return this.withLock(state, async () => {
      const { page } = await this.resolveTargetPage(state, opts?.tab);
      const currentUrl = page.url();
      if (!currentUrl || currentUrl === "about:blank" || this.isHomeUrl(currentUrl)) {
        throw new Error("Navigate to a webpage before exporting PDF");
      }
      const title = (await page.title().catch(() => "")) || "webpage";
      const paperDims: Record<"Letter" | "A4" | "Legal", { paperWidth: number; paperHeight: number }> = {
        Letter: { paperWidth: 8.5, paperHeight: 11 },
        A4: { paperWidth: 8.27, paperHeight: 11.69 },
        Legal: { paperWidth: 8.5, paperHeight: 14 },
      };
      const dims = paperDims[opts?.format || "Letter"];
      const scale = Math.min(2, Math.max(0.1, opts?.scale ?? 1));
      const cdp = await state.context!.newCDPSession(page);
      let pdfBuf: Buffer;
      try {
        const res = (await cdp.send("Page.printToPDF", {
          landscape: opts?.landscape === true,
          printBackground: opts?.printBackground !== false,
          paperWidth: dims.paperWidth,
          paperHeight: dims.paperHeight,
          scale,
          preferCSSPageSize: false,
        })) as { data: string };
        pdfBuf = Buffer.from(res.data, "base64");
      } finally {
        await cdp.detach().catch(() => {});
      }

      let targetRel = (opts?.savePath || "").trim();
      if (!targetRel) {
        const slug =
          title
            .toLowerCase()
            .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 60) || "webpage";
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        targetRel = `pdfs/${slug}-${stamp}.pdf`;
      } else if (!targetRel.toLowerCase().endsWith(".pdf")) {
        targetRel += ".pdf";
      }

      const resolved = await this.resolveWorkspacePathSafe(state.workspaceDir, targetRel);
      await mkdir(path.dirname(resolved), { recursive: true });
      await writeFile(resolved, pdfBuf);
      return {
        path: path.relative(state.workspaceDir, resolved) || targetRel,
        bytes: pdfBuf.length,
        url: this.displayUrl(currentUrl),
        title,
      };
    });
  }

  async getBrowserHistory(
    rawUserId: string,
    opts?: { query?: string; limit?: number; offset?: number },
  ): Promise<{
    total: number;
    items: Array<{
      id: number;
      url: string;
      title: string;
      visitCount: number;
      lastVisitMs: number;
      lastVisitAt: string;
    }>;
  }> {
    const state = await this.ensureUserState(rawUserId);
    const historySrc = path.join(state.profileDir, "Default", "History");
    if (!existsSync(historySrc)) {
      return { total: 0, items: [] };
    }
    const tmpBase = `/tmp/obx-hist-${state.userId}-${randomBytes(6).toString("hex")}.db`;
    const limit = Math.min(Math.max(1, Math.floor(opts?.limit ?? 50)), 200);
    const offset = Math.max(0, Math.floor(opts?.offset ?? 0));
    const q = (opts?.query || "").trim();

    try {
      copyFileSync(historySrc, tmpBase);
      for (const suffix of ["-wal", "-shm"]) {
        if (existsSync(historySrc + suffix)) {
          try {
            copyFileSync(historySrc + suffix, tmpBase + suffix);
          } catch {}
        }
      }
      const db = new Database(tmpBase, { readonly: true });
      try {
        const whereBase =
          "url NOT LIKE 'chrome-extension://%' AND url NOT LIKE 'about:%' AND url NOT LIKE 'chrome://%' AND url NOT LIKE '%/bookmarks?user=%' AND url NOT LIKE '%/bookmarks'";
        const whereClause = q
          ? `${whereBase} AND (url LIKE ?1 COLLATE NOCASE OR title LIKE ?1 COLLATE NOCASE)`
          : whereBase;
        const likeArg = `%${q}%`;
        const countRow = (
          q
            ? db.query(`SELECT COUNT(*) AS cnt FROM urls WHERE ${whereClause}`).get(likeArg)
            : db.query(`SELECT COUNT(*) AS cnt FROM urls WHERE ${whereClause}`).get()
        ) as { cnt?: number } | null;
        const rows = (
          q
            ? db
                .query(
                  `SELECT id, url, title, visit_count, last_visit_time FROM urls WHERE ${whereClause} ORDER BY last_visit_time DESC LIMIT ?2 OFFSET ?3`,
                )
                .all(likeArg, limit, offset)
            : db
                .query(
                  `SELECT id, url, title, visit_count, last_visit_time FROM urls WHERE ${whereClause} ORDER BY last_visit_time DESC LIMIT ?1 OFFSET ?2`,
                )
                .all(limit, offset)
        ) as Array<{
          id: number;
          url: string;
          title: string;
          visit_count: number;
          last_visit_time: number;
        }>;

        const CHROME_EPOCH_OFFSET_MS = 11644473600000;
        const items = rows.map((r) => {
          const ms = Math.max(0, Math.floor(Number(r.last_visit_time || 0) / 1000) - CHROME_EPOCH_OFFSET_MS);
          return {
            id: Number(r.id),
            url: String(r.url || ""),
            title: String(r.title || "") || String(r.url || ""),
            visitCount: Number(r.visit_count || 0),
            lastVisitMs: ms,
            lastVisitAt: ms > 0 ? new Date(ms).toISOString() : "",
          };
        });
        return { total: Number(countRow?.cnt || 0), items };
      } finally {
        db.close();
      }
    } catch (err) {
      console.error(`[openboxy-mcp] Failed reading browser history for ${state.userId}:`, err);
      return { total: 0, items: [] };
    } finally {
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          unlinkSync(tmpBase + suffix);
        } catch {}
      }
    }
  }
}
