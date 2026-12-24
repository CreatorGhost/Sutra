// Checks a packaged app (electron-builder output) has everything it loads at runtime, so a packaging
// mistake fails CI instead of a user's first recording:
//   node scripts/check-package.mjs <the app's resources folder> [platform] [arch]
//   e.g. release/win-unpacked/resources · release/mac-arm64/Sutra.app/Contents/Resources · release/linux-unpacked/resources
// app.asar: the bundles and the main-process dependencies Electron requires at runtime. app.asar.unpacked:
// the native addons (they can't load from inside the archive) and the libraries beside them.
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { listPackage } = require("@electron/asar");

const [res, platform = process.platform, arch = process.arch] = process.argv.slice(2);
if (!res) { console.error("usage: node scripts/check-package.mjs <resources dir> [platform] [arch]"); process.exit(2); }
const problems = [];
const need = (ok, what) => { if (!ok) problems.push(what); };

const asar = join(res, "app.asar");
need(existsSync(asar), `${asar} is missing`);
if (existsSync(asar)) {
  const files = new Set(listPackage(asar).map((f) => f.replace(/\\/g, "/").replace(/^\/+/, "")));
  for (const f of ["out/main/main.cjs", "out/main/speechWorker.cjs", "out/preload/preload.cjs", "out/renderer/index.html", "out/relay-worker/worker.js"]) {
    need(files.has(f), `app.asar has no ${f}`);
  }
  for (const m of ["ws", "tar", "unbzip2-stream", "sherpa-onnx-node", "electron-updater", "better-sqlite3-multiple-ciphers"]) {
    need(files.has(`node_modules/${m}/package.json`), `app.asar has no node_modules/${m}`);
  }
}

const unpacked = join(res, "app.asar.unpacked", "node_modules");
need(existsSync(join(unpacked, "better-sqlite3-multiple-ciphers", "build", "Release", "better_sqlite3.node")), "the database engine (better_sqlite3.node) isn't unpacked");
const sherpa = join(unpacked, `sherpa-onnx-${platform === "win32" ? "win" : platform}-${arch}`);
need(existsSync(join(sherpa, "sherpa-onnx.node")), `the speech engine (${sherpa}/sherpa-onnx.node) isn't unpacked`);
const libs = existsSync(sherpa) ? readdirSync(sherpa).filter((f) => (platform === "win32" ? /\.dll$/i : platform === "darwin" ? /\.dylib$/ : /\.so(\.|$)/).test(f)) : [];
need(libs.length > 0, `the speech engine's libraries aren't beside it in ${sherpa}`);

need(existsSync(join(res, "mcp-server", "sutra-mcp.cjs")), "the MCP server (mcp-server/sutra-mcp.cjs) isn't bundled");
if (platform === "win32") {
  need(existsSync(join(res, "tray", "tray.ico")), "the Windows tray icon (tray/tray.ico) isn't bundled");
  need(!existsSync(join(res, "native")), "the macOS mic helper (native/) shouldn't be in a Windows build");
}
if (platform === "darwin") need(existsSync(join(res, "native", "micwatch.swift")), "the macOS mic helper (native/micwatch.swift) isn't bundled");
if (platform === "linux") need(!existsSync(join(res, "native")), "the macOS mic helper (native/) shouldn't be in a Linux build");

if (problems.length) {
  console.error(`Package check failed (${res}):\n  - ${problems.join("\n  - ")}`);
  process.exit(1);
}
console.log(`Package check passed (${res}): speech libraries ${libs.join(", ")}`);
