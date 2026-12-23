import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

const options = ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=10",
  "-oClearAllForwardings=yes", "-oForwardAgent=no", "-oForwardX11=no", "-oServerAliveInterval=15", "-oServerAliveCountMax=2"];
const errors: Record<string, string> = {
  platform: "需要 Linux x64 或 arm64 服务器。",
  tools: "服务器需要 tar、gzip、flock、sha256sum、mktemp 和 getconf。",
  libc: "需要 glibc 2.28 或更高版本。",
  storage: "请检查 ~/.owncoder-server 写权限和剩余空间。",
  busy: "该用户已有工作区或安装任务，请先断开其他连接。",
  checksum: "安装包校验失败，请检查网络和可用空间后重试。",
  extract: "解压失败，请检查磁盘空间和安装包。",
  runtime: "运行时自检失败，请检查 glibc、libstdc++ 和主目录执行权限。",
  version: "服务端版本不匹配，请重新连接。",
};

export function deploymentError(stderr: string, code: number | null) {
  const reason = /OWNCODER_ERROR:([a-z]+)/.exec(stderr)?.[1];
  if (reason && Object.hasOwn(errors, reason)) return new Error(errors[reason]);
  if (code === 75) return new Error(errors.busy);
  if (code === 255) return new Error("SSH 连接失败，请核对主机、known_hosts 和免交互登录。");
  return new Error(`OwnCoder Server 启动或安装失败 (${code})，请检查服务器权限、磁盘和运行环境。`);
}

export function remoteCommand(script: string, ...args: string[]) {
  if (args.some(arg => !/^[a-zA-Z0-9][a-zA-Z0-9.+-]{0,127}$/.test(arg))) throw new Error("Invalid SSH deployment argument");
  return `exec sh -c '${script.replace(/\r\n/g, "\n").replaceAll("'", "'\\''")}' owncoder ${args.join(" ")}`;
}

async function runStep(host: string, command: string, signal: AbortSignal, archive?: string) {
  const child = spawn("ssh", [...options, "--", host, command], { windowsHide: true, signal });
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; child.kill(); }, archive ? 900_000 : 30_000);
  let output = "", diagnostic = "";
  child.stdout.on("data", chunk => { output = (output + chunk).slice(-4096); });
  child.stderr.on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-4096); });
  try {
    const done = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => {
        if (timedOut) reject(new Error("SSH 检测或安装超时，请检查网络和磁盘后重试。"));
        else if (code === 0) resolve();
        else reject(deploymentError(diagnostic, code));
      });
    });
    if (archive) {
      const upload = pipeline(createReadStream(archive), child.stdin, { signal });
      const [exit, sent] = await Promise.allSettled([done, upload]);
      if (exit.status === "rejected") throw exit.reason;
      if (sent.status === "rejected") throw sent.reason;
    } else {
      child.stdin.end();
      await done;
    }
    return output;
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null) child.kill();
  }
}

export async function prepareServer(host: string, version: string, resources: string, signal: AbortSignal,
  progress: (step: string) => void, run = runStep) {
  const script = readFileSync(join(resources, "scripts/owncoder-ssh"), "utf8");
  progress("检测服务器环境和版本…");
  const result = await run(host, remoteCommand(script, "probe", version), signal);
  const match = /^OWNCODER_SERVER:(x64|arm64):(ready|missing)\r?$/m.exec(result);
  if (!match) throw new Error("无法识别 SSH 检测结果，请检查非交互登录环境。");
  const [, arch, state] = match;
  if (state === "missing") {
    progress("校验并上传 OwnCoder Server，首次安装可能需要几分钟…");
    const filename = `owncoder-${version}-linux-${arch}.tar.gz`;
    const archive = join(resources, "server-dist", filename);
    const hash = createHash("sha256");
    try {
      for await (const chunk of createReadStream(archive, { signal })) hash.update(chunk);
    } catch (cause) {
      signal.throwIfAborted();
      throw new Error(`客户端无法读取 ${filename}，请安装包含对应架构服务端的客户端。`, { cause });
    }
    await run(host, remoteCommand(script, "install", version, arch!, hash.digest("hex")), signal, archive);
  }
  signal.throwIfAborted();
  progress("启动服务并加载远程工作区…");
  return [...options, "--", host, remoteCommand(script, "start", version)];
}
