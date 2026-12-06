// Builds the Android apps' interface from the shared web client.
// Usage: node android/web/build.mjs [tv|mobile|all]   (default: all)
// OXA_CLOUD_CONFIG may point to a Cloud.local.json with the public account URL and key.
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile, copyFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
// esbuild comes from the web client's dependencies (npm ci in web/).
const { build } = createRequire(path.join(root, "web/package.json"))("esbuild");

let config = {};
try { config = JSON.parse(await readFile(process.env.OXA_CLOUD_CONFIG || path.join(root, "Config/Cloud.local.json"), "utf8")); } catch {}
const url = process.env.OXA_CLOUD_URL || config.url || "";
const key = process.env.OXA_CLOUD_PUBLIC_KEY || config.publishableKey || "";
if (url && (!url.startsWith("https://") || !key)) throw Error("Use HTTPS and a public client key.");
if (/sb_secret_|service_role/.test(key)) throw Error("Only public client configuration is allowed.");
const gradle = await readFile(path.join(root, "android/app/build.gradle.kts"), "utf8");

// The shared code runs in a web view: swap Node-only modules for their Android versions.
const androidModules = {
  name: "android-modules",
  setup(b) {
    b.onResolve({ filter: /^node:crypto$/ }, (args) =>
      args.importer.endsWith(path.join("desktop", "src", "model.ts")) ? { path: path.join(root, "web/src/crypto-model.ts") } : undefined);
    b.onResolve({ filter: /^\.\/network$/ }, (args) =>
      args.importer.includes(path.join("desktop", "src")) ? { path: path.join(here, "network.ts") } : undefined);
  },
};

const targets = {
  // TV: a fixed 1600-pixel layout that reads well from the sofa, plus remote navigation.
  tv: { entry: "main-tv.ts", viewport: '<meta name="viewport" content="width=1600" />', css: "tv.css" },
  // Phones and tablets: the web client's own responsive layout at the device width.
  mobile: { entry: "main-mobile.ts", viewport: '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />', css: "mobile.css" },
};

async function buildTarget(name) {
  const t = targets[name];
  const out = path.join(root, `android/app/src/${name}/assets/web`);
  const version = gradle.match(new RegExp(`create\\("${name}"\\)[\\s\\S]*?versionName = "([^"]+)"`))?.[1] || "1.0.0";
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  await build({
    entryPoints: [path.join(here, t.entry)],
    bundle: true,
    platform: "browser",
    format: "esm",
    splitting: true,
    outdir: out,
    entryNames: "main",
    chunkNames: "chunks/[name]-[hash]",
    target: ["chrome90"],
    minify: true,
    inject: [path.join(here, "buffer.ts")],
    plugins: [androidModules],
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
    .replace('<html lang="en">', `<html lang="en" data-flavor="${name}">`)
    .replace(/<meta\s+name="viewport"[^>]*>/, t.viewport)
    .replace(/<title>[^<]*<\/title>/, "<title>Oxa’s Library</title>")
    .replaceAll('"/web/', '"./')
    .replace('<link rel="stylesheet" href="./web.css" />', `<link rel="stylesheet" href="./web.css" />\n    <link rel="stylesheet" href="./${t.css}" />`);
  if (!html.includes(`data-flavor="${name}"`) || !html.includes(t.css)) throw Error("The web client page changed; update android/web/build.mjs.");
  await writeFile(path.join(out, "index.html"), html);
  await copyFile(path.join(root, "desktop/src/app.css"), path.join(out, "app.css"));
  await copyFile(path.join(root, "web/src/web.css"), path.join(out, "web.css"));
  await copyFile(path.join(here, t.css), path.join(out, t.css));
  await copyFile(path.join(root, "Resources/Assets.xcassets/AppIcon.appiconset/Icon.png"), path.join(out, "icon.png"));
  // The desktop's dependency notices, plus the web-client packages bundled here: the hash used for
  // stable identities, and on TV the QR code generator for signing in with a phone.
  let notices = await readFile(path.join(root, "desktop/assets/THIRD-PARTY-NOTICES.txt"), "utf8");
  for (const pkg of ["@noble/hashes", ...(name === "tv" ? ["uqr"] : [])]) {
    const dir = path.join(root, "web/node_modules", pkg);
    const { version } = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
    notices += `\n\n${pkg} ${version} — LICENSE\n\n` + (await readFile(path.join(dir, "LICENSE"), "utf8")).replace(/\r\n/g, "\n");
  }
  await writeFile(path.join(out, "THIRD-PARTY-NOTICES.txt"), notices);
  console.log(`Built the ${name} interface ${version}${url ? " with account sync" : " in guest mode"}.`);
}

const wanted = process.argv[2] || "all";
if (wanted !== "all" && !targets[wanted]) throw Error("Choose tv, mobile or all.");
for (const name of wanted === "all" ? Object.keys(targets) : [wanted]) await buildTarget(name);
