import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, createReadStream, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const archive = process.env.OWNCODER_TEST_ARCHIVE;
test("offline Linux deployment, damaged transfer, real runtime and EOF", { skip: !archive }, async t => {
  const home = mkdtempSync(join(tmpdir(), "owncoder-install-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  const script = readFileSync("scripts/owncoder-ssh", "utf8").replaceAll("\r\n", "\n");
  const run = (op, args = [], stdin = "ignore") => spawnSync("sh", ["-c", script, "owncoder", op, version, ...args], {
    env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 180000, stdio: [stdin, "pipe", "pipe"],
  });
  const hash = createHash("sha256");
  for await (const data of createReadStream(archive)) hash.update(data);
  const args = [process.arch, hash.digest("hex")];
  assert.ok(run("probe").stdout.includes(":missing"));
  assert.ok(run("install", args).stderr.includes("OWNCODER_ERROR:checksum"));
  assert.ok(run("probe").stdout.includes(":missing"));
  const fd = openSync(archive, "r");
  try {
    assert.equal(run("install", args, fd).status, 0);
  } finally {
    closeSync(fd);
  }
  assert.ok(run("probe").stdout.includes(`:${process.arch}:ready`));
  const started = run("start");
  assert.equal(started.status, 0);
  assert.ok(started.stdout.includes(`@owncoder/1:{"type":"ready","version":"${version}"}`));
});
