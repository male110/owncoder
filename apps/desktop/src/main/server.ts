import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { version } from "../../package.json";

// Set up the protocol and private profile before loading workspace singletons.
process.umask(0o077);
process.argv.push("--owncoder-ssh-stdio");
console.log = console.info = console.debug = console.error.bind(console);
for (const dir of ["data", "config", "logs"]) mkdirSync(dir, { recursive: true });
process.env.PATH = `${__dirname}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`;
process.env.OWNCODER_LSP_NPM_CLI = join(__dirname, "node_modules/npm/bin/npm-cli.js");
void import("./main-app").then(({ startServer }) => startServer(version)).catch(error => {
  console.error("[SSH] Workspace startup failed", error instanceof Error ? error.name : "unknown error", error?.code ?? "");
  process.exit(1);
});
