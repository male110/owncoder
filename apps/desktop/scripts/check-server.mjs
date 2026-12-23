import { readFileSync, statSync } from "node:fs";
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
for (const arch of ["x64", "arm64"]) {
  const file = `server-dist/owncoder-${version}-linux-${arch}.tar.gz`;
  if (!statSync(file, { throwIfNoEntry: false })?.size) {
    throw new Error(`Missing ${file}. Run pnpm build:server on Linux ${arch} with Node 24 before packaging.`);
  }
}
