// Builds the TV app's interface into app/src/main/assets/web from the shared web client.
// Usage: node android-tv/web/build.mjs   (OXA_CLOUD_CONFIG may point to a Cloud.local.json)
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile, copyFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const out = path.join(root, "android-tv/app/src/main/assets/web");
// esbuild comes from the web client's dependencies (npm ci in web/).
const { build } = createRequire(path.join(root, "web/package.json"))("esbuild");

let config = {};
try { config = JSON.parse(await readFile(process.env.OXA_CLOUD_CONFIG || path.join(root, "Config/Cloud.local.json"), "utf8")); } catch {}
const url = process.env.OXA_CLOUD_URL || config.url || "";
const key = process.env.OXA_CLOUD_PUBLIC_KEY || config.publishableKey || "";
if (url && (!url.startsWith("https://") || !key)) throw Error("Use HTTPS and a public client key.");
if (/sb_secret_|service_role/.test(key)) throw Error("Only public client configuration is allowed.");
const version = (await readFile(path.join(root, "android-tv/app/build.gradle.kts"), "utf8")).match(/versionName = "([^"]+)"/)?.[1] || "1.0.0";

// The shared code runs in the web view: swap Node-only modules for their TV versions.
const tvModules = {
  name: "tv-modules",
  setup(b) {
    b.onResolve({ filter: /^node:crypto$/ }, (args) =>
      args.importer.endsWith(path.join("desktop", "src", "model.ts")) ? { path: path.join(root, "web/src/crypto-model.ts") } : undefined);
    b.onResolve({ filter: /^\.\/network$/ }, (args) =>
      args.importer.includes(path.join("desktop", "src")) ? { path: path.join(here, "network.ts") } : undefined);
  },
};

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await build({
  entryPoints: [path.join(here, "main.ts")],
  bundle: true,
  platform: "browser",
  format: "esm",
  splitting: true,
  outdir: out,
  chunkNames: "chunks/[name]-[hash]",
  target: ["chrome90"],
  minify: true,
  inject: [path.join(here, "buffer.ts")],
  plugins: [tvModules],
  nodePaths: [path.join(root, "web/node_modules"), path.join(root, "desktop/node_modules")],
  define: {
    __OXA_CLOUD_URL__: JSON.stringify(url),
    __OXA_CLOUD_PUBLIC_KEY__: JSON.stringify(key),
    __OXA_VERSION__: JSON.stringify(version),
  },
  logLevel: "warning",
});
let html = await readFile(path.join(root, "web/src/index.html"), "utf8");
html = html
  .replace(/<meta\s+name="viewport"[^>]*>/, '<meta name="viewport" content="width=1600" />')
  .replace(/<title>[^<]*<\/title>/, "<title>Oxa’s Library</title>")
  .replaceAll('"/web/', '"./')
  .replace('<link rel="stylesheet" href="./web.css" />', '<link rel="stylesheet" href="./web.css" />\n    <link rel="stylesheet" href="./tv.css" />');
await writeFile(path.join(out, "index.html"), html);
await copyFile(path.join(root, "desktop/src/app.css"), path.join(out, "app.css"));
await copyFile(path.join(root, "web/src/web.css"), path.join(out, "web.css"));
await copyFile(path.join(here, "tv.css"), path.join(out, "tv.css"));
await copyFile(path.join(root, "Resources/Assets.xcassets/AppIcon.appiconset/Icon.png"), path.join(out, "icon.png"));
await copyFile(path.join(root, "desktop/assets/THIRD-PARTY-NOTICES.txt"), path.join(out, "THIRD-PARTY-NOTICES.txt"));
console.log(`Built the TV interface ${version}${url ? " with account sync" : " in guest mode"}.`);
