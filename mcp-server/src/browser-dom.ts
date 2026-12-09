import type { ElementHandle, Frame, Page } from "patchright";

export type SnapshotOption = {
  value: string;
  label: string;
  selected?: boolean;
};

export type SnapshotElement = {
  ref: string;
  tag: string;
  role: string;
  name: string;
  type?: string;
  value?: string;
  href?: string;
  checked?: boolean;
  selected?: boolean;
  disabled?: boolean;
  frame?: string;
  options?: SnapshotOption[];
};

export type ExtractedContent = {
  content: string;
  total_chars: number;
  next_offset?: number;
};

export type DomFingerprint = {
  url: string;
  interactiveCount: number;
  textLen: number;
  bodyChildren: number;
};

const RETRYABLE_REF_ERROR_RE =
  /detached|not attached|intercepted|Target closed|Execution context was destroyed|Element is not visible/i;

export async function withRefRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!RETRYABLE_REF_ERROR_RE.test(msg)) {
      throw err;
    }
    await new Promise((r) => setTimeout(r, 150));
    return await fn();
  }
}

export async function scrollElementIntoView(handle: ElementHandle<HTMLElement>): Promise<void> {
  await handle.scrollIntoViewIfNeeded().catch(async () => {
    await handle
      .evaluate((el) => {
        el.scrollIntoView({ block: "center", inline: "nearest" });
      })
      .catch(() => {});
  });
}

async function isFrameVisible(frame: Frame): Promise<boolean> {
  if (frame.isDetached()) return false;
  try {
    const frameEl = await frame.frameElement();
    if (!frameEl) return true;
    return await frameEl.evaluate((el) => {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 1 && rect.height > 1;
    });
  } catch {
    return true;
  }
}

export async function collectPageSnapshot(
  page: Page,
  opts?: { limit?: number; offset?: number },
): Promise<{
  elements: SnapshotElement[];
  frameMap: Map<string, Frame>;
  totalElements: number;
  truncated: boolean;
}> {
  const frameMap = new Map<string, Frame>();
  const mainFrame = page.mainFrame();
  frameMap.set("", mainFrame);

  const orderedFrames: Array<{ key: string; frame: Frame }> = [{ key: "", frame: mainFrame }];
  let frameSeq = 0;
  for (const frame of page.frames()) {
    if (frame === mainFrame || frame.isDetached()) continue;
    const url = frame.url();
    if (url.startsWith("chrome-extension://") || url.startsWith("devtools://")) continue;
    if (!(await isFrameVisible(frame))) continue;
    frameSeq += 1;
    const key = `f${frameSeq}`;
    frameMap.set(key, frame);
    orderedFrames.push({ key, frame });
  }

  const allElements: SnapshotElement[] = [];

  for (const { key, frame } of orderedFrames) {
    const prefix = key ? `${key}:` : "";
    const frameElements = await frame
      .evaluate(
        ({ framePrefix, frameKey }) => {
          const INTERACTIVE_SELECTOR = [
            "a[href]",
            "button",
            "input",
            "textarea",
            "select",
            "summary",
            '[role="button"]',
            '[role="link"]',
            '[role="textbox"]',
            '[role="checkbox"]',
            '[role="radio"]',
            '[role="tab"]',
            '[role="menuitem"]',
            '[role="combobox"]',
            '[role="switch"]',
            '[role="option"]',
            '[role="listbox"]',
            '[role="slider"]',
            '[contenteditable="true"]',
            "[tabindex]",
          ].join(", ");

          const NATIVE_ROLES = new Set(["a", "button", "input", "textarea", "select", "summary"]);
          const EXPLICIT_ROLES = new Set([
            "button",
            "link",
            "textbox",
            "checkbox",
            "radio",
            "tab",
            "menuitem",
            "combobox",
            "switch",
            "option",
            "listbox",
            "slider",
          ]);

          const clearRefs = (root: Document | ShadowRoot) => {
            for (const el of root.querySelectorAll("[data-ob-ref]")) {
              el.removeAttribute("data-ob-ref");
            }
            for (const el of root.querySelectorAll("*")) {
              if (el.shadowRoot) {
                clearRefs(el.shadowRoot);
              }
            }
          };

          const resolveLabel = (el: HTMLElement, root: Document | ShadowRoot): string => {
            const ariaLabel = el.getAttribute("aria-label")?.trim();
            if (ariaLabel) return ariaLabel;

            const labelledBy = el.getAttribute("aria-labelledby")?.trim();
            if (labelledBy) {
              const parts: string[] = [];
              for (const id of labelledBy.split(/\s+/)) {
                const target =
                  (root instanceof Document ? root.getElementById(id) : root.querySelector(`#${CSS.escape(id)}`)) ||
                  document.getElementById(id);
                const txt = target?.textContent?.replace(/\s+/g, " ").trim();
                if (txt) parts.push(txt);
              }
              if (parts.length > 0) return parts.join(" ");
            }

            if (el.id) {
              try {
                const esc = CSS.escape(el.id);
                const lbl = root.querySelector(`label[for="${esc}"]`) || document.querySelector(`label[for="${esc}"]`);
                const txt = lbl?.textContent?.replace(/\s+/g, " ").trim();
                if (txt) return txt;
              } catch {}
            }

            const parentLabel = el.closest("label");
            if (parentLabel) {
              const clone = parentLabel.cloneNode(true) as HTMLElement;
              for (const inner of clone.querySelectorAll("input, select, textarea")) {
                inner.remove();
              }
              const txt = clone.textContent?.replace(/\s+/g, " ").trim();
              if (txt) return txt;
            }

            const title = el.getAttribute("title")?.trim();
            if (title) return title;

            if (el instanceof HTMLInputElement && ["submit", "button", "reset"].includes(el.type) && el.value?.trim()) {
              return el.value.trim();
            }

            if (!(el instanceof HTMLSelectElement)) {
              const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
              if (text) return text;
            }

            return (
              el.getAttribute("placeholder")?.trim() ||
              el.getAttribute("name")?.trim() ||
              el.getAttribute("alt")?.trim() ||
              ""
            );
          };

          clearRefs(document);

          const candidates: Array<{ el: HTMLElement; root: Document | ShadowRoot }> = [];
          const seen = new Set<HTMLElement>();
          const maxVisited = 20_000;
          let visited = 0;

          const walk = (node: ParentNode, currentRoot: Document | ShadowRoot) => {
            if (visited >= maxVisited) return;
            const children = (node as Element).children;
            if (!children) return;
            for (let i = 0; i < children.length; i++) {
              const child = children[i];
              if (!(child instanceof HTMLElement)) continue;
              visited += 1;
              if (visited >= maxVisited) break;
              if (!seen.has(child) && child.matches(INTERACTIVE_SELECTOR)) {
                seen.add(child);
                candidates.push({ el: child, root: currentRoot });
              }
              if (child.shadowRoot) {
                walk(child.shadowRoot, child.shadowRoot);
              }
              if (child.children.length > 0) {
                walk(child, currentRoot);
              }
            }
          };

          if (document.documentElement) {
            walk(document, document);
          }

          const results: SnapshotElement[] = [];
          let idx = 0;

          for (const { el, root } of candidates) {
            if (results.length >= 500) break;
            if (el instanceof HTMLInputElement && el.type === "hidden") continue;

            const style = window.getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            const isHiddenStyle = style.visibility === "hidden" || style.display === "none";
            const isZeroRect = rect.width === 0 && rect.height === 0;
            // Allow hidden file inputs only if explicitly sized or styled with opacity:0, otherwise skip invisible elements
            if (isHiddenStyle || isZeroRect) continue;

            const tag = el.tagName.toLowerCase();
            const explicitRole = (el.getAttribute("role") || "").toLowerCase();
            const role = explicitRole || tag;
            const rawName = resolveLabel(el, root);
            const name = rawName.slice(0, 120);

            const isGenericTabindex =
              !NATIVE_ROLES.has(tag) && !EXPLICIT_ROLES.has(explicitRole) && el.getAttribute("contenteditable") !== "true";
            if (isGenericTabindex) {
              const tabAttr = el.getAttribute("tabindex");
              if (tabAttr === "-1" || !name) continue;
            }

            idx += 1;
            const ref = `${framePrefix}e${idx}`;
            el.setAttribute("data-ob-ref", ref);

            const item: SnapshotElement = {
              ref,
              tag,
              role,
              name,
              ...(frameKey ? { frame: frameKey } : {}),
            };

            const isDisabled =
              ("disabled" in el && Boolean((el as HTMLButtonElement).disabled)) ||
              el.getAttribute("aria-disabled") === "true";
            if (isDisabled) item.disabled = true;

            const ariaSelected = el.getAttribute("aria-selected");
            if (ariaSelected === "true" || ariaSelected === "false") {
              item.selected = ariaSelected === "true";
            }

            const ariaChecked = el.getAttribute("aria-checked");
            if (ariaChecked === "true" || ariaChecked === "false") {
              item.checked = ariaChecked === "true";
            }

            if (el instanceof HTMLInputElement) {
              item.type = el.type;
              if (el.type === "checkbox" || el.type === "radio") {
                item.checked = el.checked;
              }
              if (el.type !== "password" && el.value) {
                item.value = el.value.slice(0, 80);
              }
            } else if (el instanceof HTMLTextAreaElement) {
              if (el.value) item.value = el.value.slice(0, 80);
            } else if (el instanceof HTMLSelectElement) {
              item.type = el.multiple ? "select-multiple" : "select-one";
              if (el.value) item.value = el.value.slice(0, 80);
              const options: Array<{ value: string; label: string; selected?: boolean }> = [];
              for (let oi = 0; oi < el.options.length && oi < 30; oi++) {
                const opt = el.options[oi]!;
                options.push({
                  value: opt.value.slice(0, 80),
                  label: (opt.label || opt.textContent || "").trim().slice(0, 80),
                  ...(opt.selected ? { selected: true } : {}),
                });
              }
              item.options = options;
            } else if (explicitRole === "combobox") {
              const val =
                el.getAttribute("aria-valuetext") ||
                (el as HTMLInputElement).value ||
                (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
              if (val) item.value = val.slice(0, 80);
            } else if (el.getAttribute("contenteditable") === "true") {
              const txt = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
              if (txt) item.value = txt.slice(0, 80);
            }

            if (el instanceof HTMLAnchorElement && el.href) {
              item.href = el.href.slice(0, 200);
            }

            results.push(item);
          }

          return results;
        },
        { framePrefix: prefix, frameKey: key },
      )
      .catch(() => [] as SnapshotElement[]);

    allElements.push(...frameElements);
  }

  const offset = Math.max(0, Math.floor(opts?.offset ?? 0));
  const limit = Math.min(500, Math.max(1, Math.floor(opts?.limit ?? 200)));
  const sliced = allElements.slice(offset, offset + limit);

  return {
    elements: sliced,
    frameMap,
    totalElements: allElements.length,
    truncated: offset + sliced.length < allElements.length,
  };
}

export async function resolveRefHandle(
  page: Page,
  frameMap: Map<string, Frame>,
  rawRef: string,
): Promise<{ handle: ElementHandle<HTMLElement>; frame: Frame }> {
  const ref = String(rawRef || "").trim();
  if (!ref) {
    throw new Error("ref must be a non-empty string");
  }
  const match = ref.match(/^(f\d+):(.+)$/);
  let frame: Frame;
  if (match) {
    const frameKey = match[1]!;
    const resolved = frameMap.get(frameKey);
    if (!resolved || resolved.isDetached()) {
      throw new Error(`Frame "${frameKey}" for ref "${ref}" is no longer available. Call browser_snapshot again.`);
    }
    frame = resolved;
  } else {
    frame = page.mainFrame();
  }

  const jsHandle = await frame.evaluateHandle((targetRef) => {
    const findInRoot = (root: Document | ShadowRoot): HTMLElement | null => {
      const direct = root.querySelector(`[data-ob-ref="${CSS.escape(targetRef)}"]`);
      if (direct instanceof HTMLElement) return direct;
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) {
          const found = findInRoot(el.shadowRoot);
          if (found) return found;
        }
      }
      return null;
    };
    return findInRoot(document);
  }, ref);

  const elHandle = jsHandle.asElement() as ElementHandle<HTMLElement> | null;
  if (!elHandle) {
    await jsHandle.dispose().catch(() => {});
    throw new Error(`Element ref "${ref}" not found in current DOM. Call browser_snapshot again.`);
  }
  return { handle: elHandle, frame };
}

export async function extractPageContent(
  page: Page,
  frameMap: Map<string, Frame>,
  opts?: {
    ref?: string;
    selector?: string;
    format?: "text" | "markdown" | "html";
    offset?: number;
    maxChars?: number;
  },
): Promise<ExtractedContent> {
  const format = opts?.format || "text";
  const offset = Math.max(0, Math.floor(opts?.offset ?? 0));
  const maxChars = Math.min(50_000, Math.max(100, Math.floor(opts?.maxChars ?? 20_000)));

  let fullContent = "";

  const evaluateExtraction = (el: HTMLElement, fmt: "text" | "markdown" | "html"): string => {
    if (fmt === "html") {
      return el === document.body && document.documentElement ? document.documentElement.outerHTML : el.outerHTML;
    }
    if (fmt === "text") {
      return (el.innerText || el.textContent || "").replace(/\n{3,}/g, "\n\n").trim();
    }

    // Markdown extraction
    const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "SVG", "TEMPLATE"]);
    const isVisible = (node: Element): boolean => {
      if (SKIP_TAGS.has(node.tagName)) return false;
      if (node instanceof HTMLElement) {
        const st = window.getComputedStyle(node);
        if (st.display === "none" || st.visibility === "hidden") return false;
      }
      return true;
    };

    const serializeInline = (node: Node): string => {
      if (node.nodeType === Node.TEXT_NODE) {
        return (node.textContent || "").replace(/\s+/g, " ");
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return "";
      const elNode = node as Element;
      if (!isVisible(elNode)) return "";
      const tag = elNode.tagName;
      if (tag === "BR") return "\n";
      const inner = Array.from(elNode.childNodes).map(serializeInline).join("");
      if (!inner.trim() && tag !== "IMG") return "";
      if (tag === "STRONG" || tag === "B") return `**${inner.trim()}**`;
      if (tag === "EM" || tag === "I") return `*${inner.trim()}*`;
      if (tag === "CODE" && elNode.parentElement?.tagName !== "PRE") return `\`${inner.trim()}\``;
      if (tag === "A") {
        const href = (elNode as HTMLAnchorElement).href || elNode.getAttribute("href") || "";
        const label = inner.trim() || href;
        return href ? `[${label}](${href})` : label;
      }
      if (tag === "IMG") {
        const alt = elNode.getAttribute("alt")?.trim() || "";
        return alt ? `![${alt}]` : "";
      }
      return inner;
    };

    const serializeTable = (table: HTMLTableElement): string => {
      const rows = Array.from(table.querySelectorAll("tr"));
      if (rows.length === 0) return "";
      const lines: string[] = [];
      rows.forEach((row, idx) => {
        const cells = Array.from(row.querySelectorAll("th, td")).map((c) =>
          (c.textContent || "").replace(/\s+/g, " ").replace(/\|/g, "\\|").trim(),
        );
        if (cells.length === 0) return;
        lines.push(`| ${cells.join(" | ")} |`);
        if (idx === 0) {
          lines.push(`| ${cells.map(() => "---").join(" | ")} |`);
        }
      });
      return lines.length > 0 ? `\n\n${lines.join("\n")}\n\n` : "";
    };

    const walkMd = (node: Node, listDepth = 0): string => {
      if (node.nodeType === Node.TEXT_NODE) {
        return (node.textContent || "").replace(/\s+/g, " ");
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return "";
      const elNode = node as Element;
      if (!isVisible(elNode)) return "";
      const tag = elNode.tagName;

      if (/^H[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const txt = Array.from(elNode.childNodes).map(serializeInline).join("").trim();
        return txt ? `\n\n${"#".repeat(level)} ${txt}\n\n` : "";
      }
      if (tag === "HR") return "\n\n---\n\n";
      if (tag === "BR") return "\n";
      if (tag === "PRE") {
        const code = (elNode.textContent || "").replace(/\n+$/, "");
        return code ? `\n\n\`\`\`\n${code}\n\`\`\`\n\n` : "";
      }
      if (tag === "BLOCKQUOTE") {
        const inner = Array.from(elNode.childNodes)
          .map((c) => walkMd(c, listDepth))
          .join("")
          .trim();
        if (!inner) return "";
        return (
          "\n\n" +
          inner
            .split("\n")
            .map((l) => `> ${l}`)
            .join("\n") +
          "\n\n"
        );
      }
      if (tag === "TABLE") {
        return serializeTable(elNode as HTMLTableElement);
      }
      if (tag === "UL" || tag === "OL") {
        const items = Array.from(elNode.children).filter((c) => c.tagName === "LI");
        const lines = items
          .map((li, i) => {
            const prefix = tag === "OL" ? `${i + 1}. ` : "- ";
            const indent = "  ".repeat(listDepth);
            const body = Array.from(li.childNodes)
              .map((c) => walkMd(c, listDepth + 1))
              .join("")
              .trim()
              .replace(/\n{2,}/g, "\n" + indent + "  ");
            return body ? `${indent}${prefix}${body}` : "";
          })
          .filter(Boolean);
        return lines.length > 0 ? `\n\n${lines.join("\n")}\n\n` : "";
      }
      if (tag === "P" || tag === "DIV" || tag === "SECTION" || tag === "ARTICLE" || tag === "MAIN" || tag === "HEADER" || tag === "FOOTER") {
        const hasBlockChild = Array.from(elNode.children).some((c) =>
          ["P", "DIV", "SECTION", "ARTICLE", "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "PRE", "BLOCKQUOTE", "TABLE"].includes(
            c.tagName,
          ),
        );
        const raw = hasBlockChild
          ? Array.from(elNode.childNodes)
              .map((c) => walkMd(c, listDepth))
              .join("")
          : Array.from(elNode.childNodes).map(serializeInline).join("");
        const trimmed = raw.trim();
        return trimmed ? `\n\n${trimmed}\n\n` : "";
      }
      return serializeInline(elNode);
    };

    return walkMd(el)
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  };

  if (opts?.ref) {
    const { handle } = await resolveRefHandle(page, frameMap, opts.ref);
    try {
      fullContent = await handle.evaluate(evaluateExtraction, format);
    } finally {
      await handle.dispose().catch(() => {});
    }
  } else if (opts?.selector) {
    const sel = opts.selector.trim();
    const loc = page.locator(sel).first();
    const handle = (await loc.elementHandle({ timeout: 5_000 }).catch(() => null)) as ElementHandle<HTMLElement> | null;
    if (!handle) {
      throw new Error(`Selector "${sel}" matched no element on the page`);
    }
    try {
      fullContent = await handle.evaluate(evaluateExtraction, format);
    } finally {
      await handle.dispose().catch(() => {});
    }
  } else {
    const rootJs = await page.evaluateHandle(() => (document.body || document.documentElement) as HTMLElement | null);
    const rootEl = rootJs.asElement() as ElementHandle<HTMLElement> | null;
    if (rootEl) {
      try {
        fullContent = await rootEl.evaluate(evaluateExtraction, format);
      } catch {
        fullContent = "";
      } finally {
        await rootEl.dispose().catch(() => {});
      }
    } else {
      await rootJs.dispose().catch(() => {});
    }
  }

  const total_chars = fullContent.length;
  const content = fullContent.slice(offset, offset + maxChars);
  const next_offset = offset + content.length < total_chars ? offset + content.length : undefined;

  return {
    content,
    total_chars,
    ...(next_offset !== undefined ? { next_offset } : {}),
  };
}

export async function getDomFingerprint(page: Page): Promise<DomFingerprint> {
  return page
    .evaluate(() => {
      const nodes = document.querySelectorAll<HTMLElement>(
        "a[href], button, input, textarea, select, [role='button'], [role='link'], [role='textbox'], [role='combobox'], [role='switch'], [role='menuitem'], [contenteditable='true']",
      );
      let visibleInteractive = 0;
      for (const el of nodes) {
        const st = window.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden") continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        visibleInteractive += 1;
      }
      return {
        url: window.location.href,
        interactiveCount: visibleInteractive,
        textLen: (document.body?.innerText || "").length,
        bodyChildren: document.body?.children.length || 0,
      };
    })
    .catch(() => ({ url: page.url(), interactiveCount: 0, textLen: 0, bodyChildren: 0 }));
}

export function readPngDimensions(buf: Buffer): { width: number; height: number } {
  // PNG header: 8-byte signature + 4-byte chunk length + 'IHDR' + 4-byte width + 4-byte height
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.subarray(12, 16).toString("ascii") === "IHDR") {
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  }
  return { width: 0, height: 0 };
}
