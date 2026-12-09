import { computeChromeExtensionId, type OpenBoxyPlugin } from "../src/plugins.ts";

const EXT_DIR = process.env.COOKIE_EDITOR_EXTENSION_DIR || "/app/extensions/cookie-editor";
const EXT_ID = computeChromeExtensionId(EXT_DIR);

const plugin: OpenBoxyPlugin = {
  name: "cookie-editor",
  chromeExtensionDir: EXT_DIR,
  homeLink: {
    title: "Cookie-Editor",
    subtitle: "View, import, export & edit site cookies",
    url: `chrome-extension://${EXT_ID}/interface/popup/cookie-list.html`,
    icon: "🍪",
  },
};

export default plugin;
