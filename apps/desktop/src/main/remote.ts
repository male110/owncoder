import { execFile } from "node:child_process";
import type { RemoteEntry, RemoteRequest } from "../shared/remote";

const maxBytes = 2 * 1024 * 1024;

// Only this fixed program goes through the remote shell. Paths and source travel over stdin.
export const remoteProgram = String.raw`
import json, os, stat, sys, tempfile
limit = ${maxBytes}

def run(req):
    os.chdir(req["root"])
    parts = req["path"].split("/") if req["path"] else []
    if any(part in ("", ".", "..") for part in parts):
        raise ValueError("Invalid path")
    directories = parts if req["op"] == "list" else parts[:-1]
    for part in directories:
        fd = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fchdir(fd)
        finally:
            os.close(fd)
    if req["op"] == "list":
        entries = []
        with os.scandir() as items:
            for item in items:
                if item.is_symlink() or not (item.is_dir() or item.is_file()):
                    continue
                if len(entries) >= 5000:
                    raise ValueError("Directory exceeds 5000 entries")
                entries.append(dict(name=item.name, directory=item.is_dir()))
        return entries
    name = parts[-1]
    info = os.lstat(name)
    if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
        raise ValueError("Only regular files up to 2 MiB are supported")
    with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
        data = source.read(limit + 1)
    if len(data) > limit or b"\x00" in data:
        raise ValueError("Binary or oversized file")
    text = data.decode("utf-8")
    if req["op"] == "read":
        return text
    if text != req["original"]:
        raise ValueError("Remote file changed. Copy your edits before reloading.")
    if info.st_uid != os.geteuid() or info.st_nlink != 1 or not os.access(name, os.W_OK):
        raise ValueError("Saving requires a writable, owned file without hard links")
    with tempfile.NamedTemporaryFile(dir=".", delete=False) as tmp:
        try:
            tmp.write(req["content"].encode("utf-8"))
            tmp.flush()
            os.fsync(tmp.fileno())
            if os.fstat(tmp.fileno()).st_gid != info.st_gid:
                os.fchown(tmp.fileno(), -1, info.st_gid)
            os.fchmod(tmp.fileno(), info.st_mode & 0o777)
            if os.lstat(name).st_ctime_ns != info.st_ctime_ns:
                raise ValueError("Remote file changed during save")
            os.replace(tmp.name, name)
        except BaseException:
            os.unlink(tmp.name)
            raise
    return None

try:
    print(json.dumps(dict(result=run(json.load(sys.stdin.buffer)))))
except (ValueError, OSError) as error:
    print(json.dumps(dict(error=str(error))))
`;

export function validateRemoteRequest(req: RemoteRequest) {
  if (!req || typeof req.host !== "string" || req.host.length > 255 ||
      !/^(?:[\w.][\w.-]*@)?[a-zA-Z0-9_][\w.-]*$/.test(req.host)) {
    throw new Error("Use an SSH config alias or user@host");
  }
  if (typeof req.root !== "string" || !req.root.startsWith("/") || typeof req.path !== "string" ||
      req.root.length + req.path.length > 4096 || /[\x00-\x1f]/.test(req.root + req.path) ||
      (req.path && req.path.split("/").some(part => !part || part === "." || part === "..")) ||
      (!req.path && req.op !== "list") || !["read", "list", "write"].includes(req.op)) {
    throw new Error("Invalid SSH operation or path; use an absolute project directory");
  }
  if (req.op === "write" && [req.original, req.content].some(value =>
    typeof value !== "string" || value.includes("\0") || Buffer.byteLength(value) > maxBytes)) {
    throw new Error("Only UTF-8 text up to 2 MiB is supported");
  }
}

function parseResponse(op: RemoteRequest["op"], output: string): RemoteEntry[] | string | null {
  let response;
  try { response = JSON.parse(output); }
  catch { throw new Error("Invalid SSH response; check remote shell startup output"); }
  if (typeof response?.error === "string") throw new Error(response.error.slice(0, 512));
  const result = response?.result;
  if (op === "list" && Array.isArray(result) && result.length <= 5000 && result.every(item =>
    typeof item?.directory === "boolean" && typeof item.name === "string" && item.name &&
    !/[\x00-\x1f/]/.test(item.name) && item.name !== "." && item.name !== "..")) return result;
  if (op === "read" && typeof result === "string" && Buffer.byteLength(result) <= maxBytes) return result;
  if (op === "write" && result === null) return null;
  throw new Error("Unexpected SSH response");
}

export async function remoteFile(req: RemoteRequest) {
  validateRemoteRequest(req);
  const args = ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=10",
    "-oClearAllForwardings=yes", "-oForwardAgent=no", "-oForwardX11=no", "--", req.host,
    `python3 -I -c '${remoteProgram}'`];
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile("ssh", args, { timeout: 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        const reason = error.killed ? "timeout" : error.code === "ENOENT" ? "OpenSSH not installed"
          : /host key verification failed/i.test(stderr) ? "check known_hosts"
          : /permission denied/i.test(stderr) ? "check SSH authentication"
          : "check connection and remote Python 3";
        reject(new Error(`SSH ${req.op} failed: ${reason}`));
      });
    child.stdin?.on("error", error => {
      if ((error as NodeJS.ErrnoException).code !== "EPIPE") reject(error);
    });
    child.stdin?.end(JSON.stringify(req));
  });
  return parseResponse(req.op, output);
}
