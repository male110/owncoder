import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const prefix = "@owncoder/1:";
test("standalone Node starts, restores server projects and closes on EOF", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "owncoder-stdio-"));
  const project = join(cwd, "example");
  mkdirSync(project);
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  for (let attempt = 0; attempt < 2; attempt++) {
    const child = spawn(process.execPath, [resolve("out/server/server.js")], {
      cwd, timeout: 20000, env: { ...process.env, HOME: cwd, USERPROFILE: cwd, DISPLAY: "",
        NODE_PATH: resolve("node_modules/@owncoder/index/node_modules") },
    });
    const closed = once(child, "close");
    child.stderr.on("data", data => {
      for (const match of String(data).matchAll(/Workspace startup failed \w+ \w*|server\.js:\d+:\d+|MODULE_NOT_FOUND|ERR_[A-Z_]+/g)) console.error(match[0]);
    });
    try {
      const lines = createInterface({ input: child.stdout });
      let gotProjects = false;
      for await (const line of lines) {
        if (!line.startsWith(prefix)) continue;
        const packet = JSON.parse(line.slice(prefix.length));
        if (packet.type === "ready") {
          assert.equal(packet.version, version);
          if (!attempt) child.stdin.write(prefix + JSON.stringify({ type: "invoke", channel: "workspace:openPath", args: [project], id: 2 }) + "\n");
          else child.stdin.write(prefix + JSON.stringify({ type: "invoke", channel: "workspace:listProjects", args: [], id: 1 }) + "\n");
        } else if (packet.id === 2) {
          assert.equal(packet.value?.root, project);
          child.stdin.write(prefix + JSON.stringify({ type: "invoke", channel: "workspace:listProjects", args: [], id: 1 }) + "\n");
        } else if (packet.id === 1) {
          assert.ok(packet.value.some(item => item.root === project));
          assert.ok(packet.value.some(item => item.root.startsWith(join(cwd, "data"))));
          gotProjects = true;
          child.stdin.end();
        }
      }
      assert.equal((await closed)[0], 0);
      assert.ok(gotProjects);
    } finally {
      if (child.exitCode === null) child.kill();
      await closed;
    }
  }
});
