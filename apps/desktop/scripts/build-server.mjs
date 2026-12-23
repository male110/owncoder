import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const json = path => JSON.parse(readFileSync(path, "utf8"));
const { version } = json("package.json");
const output = resolve("out/server");
const native = ["better-sqlite3", "node-pty", "sqlite-vec", "onnxruntime-node", "web-tree-sitter", "tree-sitter-wasms", "npm"];
await build({
  entryPoints: ["src/main/server.ts", "src/main/index-worker.ts"],
  tsconfig: "tsconfig.node.json", outdir: output, platform: "node", target: "node24", format: "cjs", bundle: true,
  external: native,
  alias: { electron: resolve("src/main/server-platform.ts") },
  define: { "import.meta.url": "moduleUrl" },
  banner: { js: 'var moduleUrl = require("node:url").pathToFileURL(__filename).href;' },
  plugins: [{ name: "omit-desktop", setup(builder) {
    builder.onResolve({ filter: /^electron-updater$/ }, () => ({ path: "updater", namespace: "desktop" }));
    builder.onLoad({ filter: /.*/, namespace: "desktop" }, () => ({ contents: "export const NsisUpdater = undefined;" }));
  } }],
});
if (process.argv.includes("--bundle-only")) process.exit(0);
if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch) || process.versions.node.split(".")[0] !== "24") {
  throw new Error("Build server archives on Linux x64 or arm64 with standalone Node 24");
}
const stage = mkdtempSync(join(tmpdir(), "owncoder-build-"));
try {
  const dependencies = {};
  for (const name of native) {
    const dir = existsSync(`node_modules/${name}`) ? "node_modules" : "node_modules/@owncoder/index/node_modules";
    dependencies[name] = json(`${dir}/${name}/package.json`).version;
  }
  writeFileSync(join(stage, "package.json"), JSON.stringify({ name: "owncoder-server", version, private: true, dependencies }));
  const run = (command, args) => execFileSync(command, args, { cwd: stage, stdio: "inherit", env: { ...process.env, ONNXRUNTIME_NODE_INSTALL: "skip" } });
  run("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"]);
  for (const name of ["server.js", "index-worker.js"]) copyFileSync(join(output, name), join(stage, name));
  copyFileSync(process.execPath, join(stage, "node"));
  chmodSync(join(stage, "node"), 0o755);
  if (existsSync("assets/embedding-model")) cpSync("assets/embedding-model", join(stage, "embedding-model"), { recursive: true });
  run("./node", ["-e", "require('node-pty');require('onnxruntime-node');const db=require('better-sqlite3')(':memory:');require('sqlite-vec').load(db);db.close()"]);
  mkdirSync("server-dist", { recursive: true });
  const archive = resolve(`server-dist/owncoder-${version}-linux-${process.arch}.tar.gz`);
  run("tar", ["-czf", `${archive}.partial`, "."]);
  execFileSync(process.execPath, ["--test", "scripts/server-install.test.mjs"], {
    stdio: "inherit", env: { ...process.env, OWNCODER_TEST_ARCHIVE: `${archive}.partial` },
  });
  renameSync(`${archive}.partial`, archive);
  console.log(archive);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
