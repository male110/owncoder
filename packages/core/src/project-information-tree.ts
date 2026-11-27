import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isSkipDirName } from "./harness/tools/fs-shared.ts";
import { type ProjectInformationSnapshot } from "./project-information.ts";

/**
 * 工作区总档第 3 章的确定性探测：目录树、包职责与依赖方向全部来自 readdir 与 package.json，
 * 不由模型提供，也不写死任何具体仓库的路径。输出仍是单行条目文本，由调用方加 `- ` 前缀。
 */

/**
 * 目录树体积边界：一律不限量，真实目录与条目全部列出，不做行数阶梯降级、不做字符级截断。
 * maxLines <= 0 时仍只列根目录一层（由调用方显式指定，非预算降级）。
 */
export const PROJECT_INFORMATION_TREE_LIMITS = Object.freeze({
  maxLines: Number.POSITIVE_INFINITY,
  rootEntries: Number.POSITIVE_INFINITY,
  groupEntries: Number.POSITIVE_INFINITY,
  packageEntries: Number.POSITIVE_INFINITY,
  /** 包内 src/ 再展开一层的「仅目录」子项配额；不限量。 */
  srcSubdirectories: Number.POSITIVE_INFINITY,
});

/** 常见构建产物目录：在通用扫描名单之外额外忽略，避免目录树被打包输出占满。 */
export const TREE_EXTRA_SKIP_DIRS = Object.freeze(new Set(["release", "releases"]));

/** 常见构建产物文件后缀：增量编译信息与日志不进入目录树。 */
export const TREE_SKIP_FILE_SUFFIXES = Object.freeze([".tsbuildinfo", ".log"]);

function skipTreeEntry(name: string, isDirectory: boolean): boolean {
  if (isSkipDirName(name)) return true;
  const lower = name.toLowerCase();
  return isDirectory ? TREE_EXTRA_SKIP_DIRS.has(lower) : TREE_SKIP_FILE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

const limits = PROJECT_INFORMATION_TREE_LIMITS;
const unsafeNote = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]|-----BEGIN /u;
/** 占位文案不得进入正文：注释必须是已核实的说明。 */
const placeholderNote = /待核实|拟议：|冲突待确认：/u;
const treeHeader = "目录树（仅列源码相关目录）：";
const workspaceGroupNote = "pnpm workspace 分组";
const sourceRootDirectories = new Set([
  "app", "apps", "bin", "client", "config", "configs", "examples", "infra", "lib", "libs",
  "migrations", "modules", "packages", "public", "resources", "scripts", "server", "source", "src",
  "spec", "specs", "test", "tests", "tools", "web", "website",
]);
const auxiliaryRootDirectories = new Set(["images", "logs"]);

export interface WorkspaceManifest {
  name?: string;
  description?: string;
  /** 包目录 README.md 的首段摘要；description 缺失时作为职责说明的可核实来源。 */
  summary?: string;
  packageManager?: string;
  engines?: string;
  /** 合并 dependencies 与 devDependencies 后的版本表。 */
  dependencies: Record<string, string>;
}

export interface WorkspacePackage extends WorkspaceManifest {
  /** 工作区相对目录，使用 `/` 分隔。 */
  directory: string;
}

export interface WorkspacePackages {
  root?: WorkspaceManifest;
  packages: WorkspacePackage[];
}

/** Maven 模块的确定性探测结果：全部字段来自根 pom.xml 的 <modules> 与模块自身 pom.xml，不猜测业务职责。 */
export interface MavenModule {
  /** 工作区相对目录，使用 `/` 分隔。 */
  directory: string;
  artifactId?: string;
  name?: string;
  packaging?: string;
  description?: string;
  /** 模块下存在 src/main/java 目录时为 true。 */
  hasJavaSource: boolean;
  /** src/main/java 下的包根相对路径（如 com/example/paper），由逐级单子目录链得出；未探测到时为空。 */
  sourcePackagePath?: string;
  /** 模块 pom 的 <dependencies> 中引用的兄弟模块 artifactId（仅保留本工作区其它模块）。 */
  internalDependencies: string[];
  /** src/main/java 包根下的分层目录（controller/service/mapper 等），按固定顺序去重；未识别到分层时为空。 */
  layers: string[];
  /** 按业务模块分包时，包根下含分层目录的业务模块目录名（至多 6 个）。 */
  features: string[];
  /** 模块目录 README.md 的首段摘要。 */
  readme?: string;
  /** pom 引用了 spring-boot-starter*、spring-boot-starter-parent 或 spring-boot-maven-plugin。 */
  springBoot: boolean;
  /** pom 引用了 spring-boot-starter-web/webflux 或 spring-webmvc。 */
  web: boolean;
}

export interface MavenModules {
  /** 根 pom.xml 的 artifactId/name/description（packaging 通常为 pom）。 */
  root?: { artifactId?: string; name?: string; description?: string };
  modules: MavenModule[];
}

/** 注释清洗：调用方可注入更严格的敏感内容过滤；默认只拒绝不安全字符。 */
export type NoteSanitizer = (value: string) => string | undefined;

function defaultSanitize(value: string): string | undefined {
  const text = value.trim();
  return text && !unsafeNote.test(text) ? text : undefined;
}

function noteText(value: unknown, sanitize: NoteSanitizer): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = sanitize(value);
  if (!text || placeholderNote.test(text)) return undefined;
  return text;
}

/** 模型提供的目录注释：path 为相对工作区根的 POSIX 路径，note 为一句话职责说明。 */
export interface DirectoryNote {
  path: string;
  note: string;
}

/** 归一注释路径：反斜杠转正斜杠、去掉 `./` 前缀与尾部 `/`；越界或绝对路径由调用处丢弃。 */
function noteKey(path: string): string {
  return path.replace(/\\/gu, "/").trim().replace(/^\.\//u, "").replace(/\/+$/u, "");
}

function noteMap(notes: readonly DirectoryNote[], sanitize: NoteSanitizer): Map<string, string> {
  // 键为归一后的相对目录路径，值为清洗后的注释；同路径只保留首条。
  const result = new Map<string, string>();
  for (const item of notes) {
    if (!item || typeof item.path !== "string" || typeof item.note !== "string") continue;
    const key = noteKey(item.path);
    if (!key || key.startsWith("/") || key.split("/").includes("..")) continue;
    const value = noteText(item.note, sanitize);
    if (value && !result.has(key)) result.set(key, value);
  }
  return result;
}

/**
 * 读取根 pnpm-workspace.yaml 的 packages globs，返回被覆盖的顶层分组目录名；
 * 文件缺失或不可解析时返回空数组，分组注释随之省略（不写死任何仓库的目录名）。
 */
export async function probeWorkspaceGroupNames(workspaceRoot: string, signal?: AbortSignal): Promise<string[]> {
  try {
    signal?.throwIfAborted();
    const raw = await readFile(join(workspaceRoot, "pnpm-workspace.yaml"), "utf8");
    const names = new Set<string>();
    let inPackages = false;
    for (const line of raw.split(/\r?\n/u)) {
      if (/^\S/u.test(line)) {
        inPackages = /^packages\s*:/u.test(line);
        continue;
      }
      if (!inPackages) continue;
      const item = /^\s*-\s*(.+?)\s*$/u.exec(line);
      if (!item) continue;
      const [first] = item[1].replace(/^["']|["']$/gu, "").split("/");
      if (first && !first.includes("*") && !first.startsWith("!")) names.add(first);
    }
    return [...names];
  } catch {
    return [];
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function versions(value: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return result;
  for (const [name, version] of Object.entries(value as Record<string, unknown>)) {
    if (typeof version === "string") result[name] = version;
  }
  return result;
}

async function readManifest(directory: string): Promise<WorkspaceManifest | undefined> {
  try {
    const raw: unknown = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const manifest = raw as Record<string, unknown>;
    const engines = manifest.engines && typeof manifest.engines === "object" && !Array.isArray(manifest.engines)
      ? manifest.engines as Record<string, unknown> : undefined;
    return {
      name: text(manifest.name), description: text(manifest.description), summary: await readmeSummary(directory),
      packageManager: text(manifest.packageManager),
      engines: text(engines?.node),
      dependencies: { ...versions(manifest.dependencies), ...versions(manifest.devDependencies) },
    };
  } catch {
    return undefined;
  }
}

/**
 * README 首段摘要：跳过标题、徽章、HTML 与分隔线，取第一行非空正文（只读文件开头一段，正文本身不截断）；
 * 没有 README 或没有正文时返回 undefined。
 */
async function readmeSummary(directory: string): Promise<string | undefined> {
  try {
    const raw = (await readFile(join(directory, "README.md"), "utf8")).slice(0, 4096);
    for (const line of raw.split(/\r?\n/u)) {
      const value = line.trim();
      if (!value || /^#{1,6}\s/u.test(value) || /^(?:-{3,}|\*{3,}|_{3,})$/u.test(value)
        || /^!?\[/u.test(value) || /^</u.test(value)) continue;
      return value;
    }
  } catch { /* 没有 README 时没有摘要。 */ }
  return undefined;
}

interface TreeEntry { name: string; isDirectory: boolean }

/** 目录在前、文件在后，各按名称排序，保证同一仓库每次探测结果一致；符号链接与产物目录不进入结果。 */
async function listEntries(directory: string, signal?: AbortSignal): Promise<TreeEntry[]> {
  signal?.throwIfAborted();
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((entry) => (entry.isDirectory() || entry.isFile()) && !skipTreeEntry(entry.name, entry.isDirectory()))
    .map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }))
    .sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name, "en"));
}

/**
 * 遍历根清单与「根 → 组目录 → 包」两级：自身含 package.json 的根级目录是包，
 * 否则其直接子目录中含 package.json 的才视为包（组目录启发式，非 Node 工作区自然降级）。
 */
export async function probeWorkspacePackages(workspaceRoot: string, signal?: AbortSignal): Promise<WorkspacePackages> {
  try {
    signal?.throwIfAborted();
    const root = await readManifest(workspaceRoot);
    if (!root) return { packages: [] };
    const packages: WorkspacePackage[] = [];
    for (const entry of await listEntries(workspaceRoot, signal)) {
      if (!entry.isDirectory) continue;
      const directory = join(workspaceRoot, entry.name);
      const own = await readManifest(directory);
      if (own) {
        packages.push({ ...own, directory: entry.name });
        continue;
      }
      for (const child of await listEntries(directory, signal)) {
        if (!child.isDirectory) continue;
        const manifest = await readManifest(join(directory, child.name));
        if (manifest) packages.push({ ...manifest, directory: `${entry.name}/${child.name}` });
      }
    }
    return { root, packages };
  } catch {
    return { packages: [] };
  }
}

/** 去掉 XML 注释，避免注释里的标签干扰简单解析。 */
function stripXmlComments(raw: string): string {
  return raw.replace(/<!--[\s\S]*?-->/gu, "");
}

/** 取顶层（非嵌套）某标签的首个文本值；用于 artifactId/name/packaging/description。 */
function xmlTag(raw: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>\\s*([^<]*?)\\s*</${tag}>`, "u").exec(raw);
  const value = match?.[1]?.trim();
  return value || undefined;
}

/** 读取 pom.xml 文本；缺失或不可读时返回 undefined。 */
async function readPom(directory: string): Promise<string | undefined> {
  try {
    return stripXmlComments(await readFile(join(directory, "pom.xml"), "utf8"));
  } catch {
    return undefined;
  }
}

/** 解析根 pom 的 <modules> 列表（仅取直接 <module> 文本，忽略 profile 内嵌套）。 */
function mavenModuleNames(raw: string): string[] {
  const block = /<modules>([\s\S]*?)<\/modules>/u.exec(raw)?.[1];
  if (!block) return [];
  const names: string[] = [];
  for (const match of block.matchAll(/<module>\s*([^<]*?)\s*<\/module>/gu)) {
    const name = match[1]?.trim();
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

/** 模块 pom 的 <dependencies>（不含 dependencyManagement）中引用的 artifactId 集合。 */
function mavenDependencyIds(raw: string): string[] {
  const withoutManagement = raw.replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/gu, "");
  const block = /<dependencies>([\s\S]*?)<\/dependencies>/u.exec(withoutManagement)?.[1];
  if (!block) return [];
  const ids: string[] = [];
  for (const match of block.matchAll(/<dependency>([\s\S]*?)<\/dependency>/gu)) {
    const id = xmlTag(match[1] ?? "", "artifactId");
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** 源码分层目录名 → 该层在 Java 项目中的通用职责（目录名即证据，不推断业务内容）。 */
const javaLayers: ReadonlyArray<readonly [string, string]> = [
  ["controller", "接收 HTTP 请求、参数校验并调用 service"], ["web", "接收 HTTP 请求、参数校验并调用 service"],
  ["api", "跨模块接口定义"], ["facade", "对外服务门面"],
  ["service", "业务逻辑、事务控制与多表编排"], ["manager", "通用业务编排"],
  ["mapper", "数据库读写（Mapper 接口）"], ["dao", "数据库读写"], ["repository", "数据存取"],
  ["entity", "与数据库表对应的持久化对象"], ["po", "与数据库表对应的持久化对象"], ["domain", "领域模型"], ["model", "领域模型"],
  ["dto", "请求入参对象"], ["vo", "返回给前端的视图对象"],
  ["convert", "对象转换"], ["converter", "对象转换"], ["mapstruct", "对象转换"],
  ["config", "配置类与 Bean 装配"], ["common", "全局公共能力"], ["utils", "通用工具类"], ["util", "通用工具类"],
  ["exception", "全局异常与业务异常"], ["enums", "枚举"], ["enum", "枚举"], ["constant", "常量"],
  ["job", "定时任务"], ["task", "定时任务"], ["scheduler", "定时任务"],
  ["listener", "事件监听"], ["handler", "请求与消息处理"], ["interceptor", "拦截器"], ["filter", "过滤器"],
  ["aspect", "切面"], ["security", "认证与鉴权"], ["validator", "参数校验"], ["annotation", "自定义注解"],
  ["client", "外部服务客户端"], ["sdk", "外部服务 SDK 封装"], ["plugin", "插件扩展"],
];
const layerIndex = new Map(javaLayers.map(([name], index) => [name, index]));

/**
 * 源码包结构探测：src/main/java 下逐级进入只有一个子目录的包路径（记录为 packagePath），在其下识别
 * 「按层分包」（controller/service/mapper… 直接位于包根）与「按业务模块分包」（业务目录内再分层）。
 */
async function javaStructure(sourceRoot: string): Promise<{ packagePath: string; layers: string[]; features: string[] }> {
  let current = sourceRoot;
  const segments: string[] = [];
  try {
    for (let depth = 0; depth < 12; depth++) {
      const entries = await listEntries(current);
      if (entries.length !== 1 || !entries[0]!.isDirectory) break;
      segments.push(entries[0]!.name);
      current = join(current, entries[0]!.name);
    }
  } catch {
    return { packagePath: "", layers: [], features: [] };
  }
  const isLayer = (name: string) => layerIndex.has(name.toLowerCase());
  const found: Array<{ name: string; order: number }> = [];
  const features: string[] = [];
  for (const entry of await listEntries(current)) {
    if (isLayer(entry.name)) found.push({ name: entry.name, order: layerIndex.get(entry.name.toLowerCase())! });
    else if (entry.isDirectory && features.length < 6) {
      // 业务模块目录：其直接子目录中出现任一分层目录才算，普通工具包或资源目录不计入。
      if ((await listEntries(join(current, entry.name))).some((child) => child.isDirectory && isLayer(child.name))) features.push(entry.name);
    }
  }
  let foundLayers = found;
  if (!found.length) {
    // 包根下按业务模块分包：各业务模块内分层目录的并集即该模块的分层。
    const inner = new Set<string>();
    for (const feature of features) {
      for (const child of await listEntries(join(current, feature))) {
        if (child.isDirectory && isLayer(child.name)) inner.add(child.name.toLowerCase());
      }
    }
    foundLayers = [...inner].map((name) => ({ name, order: layerIndex.get(name)! }));
  }
  // 相近目录名（如 controller/web）只保留一个，按固定层序输出实际目录名。
  const seenOrders = new Set<number>();
  const layers = foundLayers.sort((a, b) => a.order - b.order)
    .filter(({ order }) => !seenOrders.has(order) && !!seenOrders.add(order)).map(({ name }) => name);
  return { packagePath: segments.join("/"), layers, features };
}

/** 目录树里 Maven 模块的短注释：pom description → README 摘要 → 分层结构一句话（完整分层职责见包职责条目）。 */
function mavenTreeNote(module: MavenModule, sanitize: NoteSanitizer): string | undefined {
  return noteText(module.description ?? module.readme
    ?? (module.features.length ? `按业务模块分包（${module.features.join("、")}）`
      : module.layers.length ? `按层分包（${module.layers.join("/")}）` : undefined), sanitize);
}

/** 分层职责文案：按固定顺序列出各层及其通用职责，不做长度裁剪；没有识别到分层目录时返回 undefined。 */
function mavenLayerText(module: MavenModule): string | undefined {
  if (!module.layers.length) return undefined;
  const flow = module.layers.map((name) => {
    const duty = javaLayers.find(([layer]) => layer === name.toLowerCase())?.[1];
    return duty ? `${name}（${duty}）` : name;
  }).join(" → ");
  const prefix = module.features.length ? `按业务模块分包（${module.features.join("、")}），各模块内 ` : "分层：";
  return `${prefix}${flow}`;
}

/**
 * 归一 <module> 路径为工作区相对目录；越界、绝对路径或空路径返回 undefined。
 */
function mavenModuleDirectory(name: string): string | undefined {
  const directory = name.replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (!directory || directory.startsWith("/") || directory.split("/").includes("..")) return undefined;
  return directory;
}

/** 读取单个 Maven 模块（目录已归一且含 pom.xml）：字段全部来自其 pom.xml、源码目录与 README，不猜测业务职责。 */
async function readMavenModule(workspaceRoot: string, directory: string, modulePom: string | undefined,
  signal?: AbortSignal): Promise<MavenModule> {
  signal?.throwIfAborted();
  const sourceRoot = join(workspaceRoot, directory, "src/main/java");
  const structure = await javaStructure(sourceRoot);
  return {
    directory,
    artifactId: modulePom ? xmlTag(modulePom, "artifactId") : undefined,
    name: modulePom ? xmlTag(modulePom, "name") : undefined,
    packaging: modulePom ? xmlTag(modulePom, "packaging") : undefined,
    description: modulePom ? xmlTag(modulePom, "description") : undefined,
    hasJavaSource: await isDirectory(sourceRoot),
    // 兄弟模块依赖：只保留本工作区其它模块引用的 artifactId（同一模块解析后再次比对）。
    internalDependencies: modulePom ? mavenDependencyIds(modulePom) : [],
    layers: structure.layers,
    features: structure.features,
    sourcePackagePath: structure.packagePath || undefined,
    readme: await readmeSummary(join(workspaceRoot, directory)),
    springBoot: !!modulePom && /spring-boot-starter|spring-boot-maven-plugin/u.test(modulePom),
    web: !!modulePom && /spring-boot-starter-web|spring-webmvc/u.test(modulePom),
  };
}

/**
 * 探测工作区内单个目录的 Maven 模块（不要求它被根 pom 的 <modules> 列出，覆盖嵌套聚合的子模块）：
 * 目录无 pom.xml、越界或为绝对路径时返回 undefined。siblings 为已知模块，用于把依赖收敛为兄弟模块依赖。
 */
export async function probeMavenModuleAt(workspaceRoot: string, directory: string, siblings: readonly MavenModule[] = [],
  signal?: AbortSignal): Promise<MavenModule | undefined> {
  const normalized = mavenModuleDirectory(directory);
  if (!normalized) return undefined;
  try {
    const modulePom = await readPom(join(workspaceRoot, normalized));
    if (!modulePom) return undefined;
    const module = await readMavenModule(workspaceRoot, normalized, modulePom, signal);
    const ids = new Set(siblings.map((item) => item.artifactId));
    module.internalDependencies = module.internalDependencies.filter((id) => ids.has(id) && id !== module.artifactId);
    return module;
  } catch {
    return undefined;
  }
}

/**
 * Maven 多模块探测：读根 pom.xml 的 <modules>，逐模块读其 pom.xml 的 artifactId/name/packaging/description，
 * 检测 src/main/java 是否存在，并从 <dependencies> 推出兄弟模块依赖。无根 pom 或无 <modules> 时返回空。
 * 只做字符串解析，不引入 XML 依赖；所有字段均为可核实证据，不猜测业务职责。
 */
export async function probeMavenModules(workspaceRoot: string, signal?: AbortSignal): Promise<MavenModules> {
  try {
    signal?.throwIfAborted();
    const rootPom = await readPom(workspaceRoot);
    if (!rootPom) return { modules: [] };
    const names = mavenModuleNames(rootPom);
    if (!names.length) return { modules: [] };
    const root = { artifactId: xmlTag(rootPom, "artifactId"), name: xmlTag(rootPom, "name"), description: xmlTag(rootPom, "description") };
    const modules: MavenModule[] = [];
    const seen = new Set<string>();
    for (const name of names) {
      signal?.throwIfAborted();
      // 模块路径必须是工作区内的相对目录，拒绝越界与绝对路径。
      const directory = mavenModuleDirectory(name);
      if (!directory || seen.has(directory)) continue;
      seen.add(directory);
      modules.push(await readMavenModule(workspaceRoot, directory, await readPom(join(workspaceRoot, directory)), signal));
    }
    const ids = new Set(modules.map((item) => item.artifactId));
    for (const item of modules) item.internalDependencies = item.internalDependencies.filter((id) => ids.has(id) && id !== item.artifactId);
    return { root, modules };
  } catch {
    return { modules: [] };
  }
}

/**
 * Maven 模块职责文案，来源优先级：pom description → 源码分层目录（controller/service/mapper… 的分层职责）
 * → README 首段摘要；都没有时返回 undefined，不写「Maven 模块（artifactId）／含 Java 源码」类占位。
 */
export function mavenModuleDescription(module: MavenModule, sanitizeNote: NoteSanitizer = defaultSanitize): string | undefined {
  const text = module.description ?? mavenLayerText(module) ?? (module.springBoot && !module.web ? "Spring Boot 应用启动模块（含自动化配置与依赖装配）" : undefined) ?? module.readme;
  return noteText(text, sanitizeNote);
}

/**
 * Maven 模块的包职责与依赖方向。包职责按「目录：职责；依赖：…」输出，职责取 pom description、
 * 源码分层目录或 README 首段摘要（见 mavenModuleDescription）；没有任何职责来源的模块不输出包职责条目，依赖方向照常输出。
 */
export function mavenSummaryEntries(maven: MavenModules, sanitizeNote: NoteSanitizer = defaultSanitize): string[] {
  if (!maven.modules.length) return [];
  // 键为 artifactId，值为该模块；同名只保留首个，避免依赖指向歧义。
  const byId = new Map<string, MavenModule>();
  for (const item of maven.modules) if (item.artifactId && !byId.has(item.artifactId)) byId.set(item.artifactId, item);
  const entries: string[] = [];
  const edges: Array<readonly [string, string]> = [];
  for (const item of maven.modules) {
    const internal = item.internalDependencies.filter((id) => byId.has(id) && byId.get(id) !== item)
      .sort((a, b) => a.localeCompare(b, "en"));
    for (const id of internal) edges.push([item.directory, byId.get(id)!.directory]);
    const description = mavenModuleDescription(item, sanitizeNote);
    if (description) entries.push(`包职责：${item.directory}：${description}${internal.length ? `；依赖：${internal.join("、")}` : ""}`);
  }
  if (edges.length) entries.push(`依赖方向：${edges.map(([from, to]) => `${from} → ${to}`).join("；")}`);
  return entries;
}

interface TreeContext {
  lines: string[];
  /** 已发现但未列出的条目数；配额不限量后仅在调用方显式传入 maxLines 约束时才会累加。 */
  omitted: number;
  budget: number;
  rootOnly: boolean;
  packages: Map<string, WorkspacePackage>;
  /** 键为相对目录路径，值为 Maven 模块的 pom description（无则不入表）。 */
  maven: Map<string, string>;
  /** 键为相对目录路径，值为模型提供且已清洗的注释。 */
  notes: Map<string, string>;
  /** pnpm-workspace.yaml 覆盖的顶层分组目录名。 */
  groups: ReadonlySet<string>;
  /** 树根自身是包（子项目文档以包目录为根）时为 true：根下 src/ 按包规则展开一层。 */
  rootIsPackage: boolean;
  /** 树根自身是 Maven 模块时的探测结果：根下 src/ 按 Java 源码结构展开。 */
  javaModule?: MavenModule;
  sanitize: NoteSanitizer;
  signal?: AbortSignal;
}

/** 包内 src/ 展开一层：仅列目录子项（不限量），不列其下文件。 */
async function listSrcDirectories(directory: string, prefix: string, relative: string, context: TreeContext): Promise<void> {
  const subdirectories = (await listEntries(directory, context.signal)).filter((child) => child.isDirectory);
  const shown = subdirectories.slice(0, limits.srcSubdirectories);
  context.omitted += subdirectories.length - shown.length;
  for (const [subIndex, child] of shown.entries()) {
    if (context.lines.length >= context.budget) {
      context.omitted += shown.length - subIndex;
      break;
    }
    const subLast = subIndex === shown.length - 1;
    const subNote = context.notes.get(`${relative}/${child.name}`);
    context.lines.push(`${prefix}${subLast ? "└── " : "├── "}${child.name}/${subNote ? `  # ${subNote}` : ""}`);
  }
}

/**
 * Maven 模块 src/ 的确定性展开：main/ → java/ → 包根（探测到的单子目录链合并为一行）→ 包根下各目录；
 * 分层目录附 javaLayers 的通用职责，内含分层目录的子包注明「业务模块目录」。目录名即证据，不推断业务内容。
 * 每层的目录子项与行数均不限量（调用方显式传入 maxLines 时除外），未列出的计入 omitted；main/java 或包根不存在时回退普通 src 展开。
 */
async function listJavaSourceTree(directory: string, prefix: string, relative: string, module: MavenModule,
  context: TreeContext): Promise<void> {
  const javaDirectory = join(directory, "main", "java");
  if (!await isDirectory(javaDirectory)) {
    await listSrcDirectories(directory, prefix, relative, context);
    return;
  }
  const segments = module.sourcePackagePath?.split("/") ?? [];
  const packageDirectory = join(javaDirectory, ...segments);
  const packageExists = await isDirectory(packageDirectory);
  const chain = ["main", "java", ...(packageExists ? segments : [])];
  const packagePrefix = prefix + "    ".repeat(chain.length);
  const isLayer = (name: string) => layerIndex.has(name.toLowerCase());
  const children = packageExists ? (await listEntries(packageDirectory, context.signal)).filter((child) => child.isDirectory) : [];
  const shown = children.slice(0, limits.srcSubdirectories);
  context.omitted += children.length - shown.length;
  for (const [index, segment] of chain.entries()) {
    if (context.lines.length >= context.budget) {
      context.omitted += chain.length - index + shown.length;
      return;
    }
    context.lines.push(`${prefix}${"    ".repeat(index)}└── ${segment}/`);
  }
  for (const [index, child] of shown.entries()) {
    if (context.lines.length >= context.budget) {
      context.omitted += shown.length - index;
      return;
    }
    let note: string | undefined;
    if (isLayer(child.name)) note = javaLayers.find(([layer]) => layer === child.name.toLowerCase())?.[1];
    else if ((await listEntries(join(packageDirectory, child.name), context.signal)).some((grandchild) => grandchild.isDirectory && isLayer(grandchild.name))) {
      note = "业务模块目录（内含分层目录）";
    }
    const last = index === shown.length - 1;
    context.lines.push(`${packagePrefix}${last ? "└── " : "├── "}${child.name}/${note ? `  # ${note}` : ""}`);
  }
}

async function listLevel(directory: string, relative: string, prefix: string, depth: number, cap: number,
  context: TreeContext): Promise<void> {
  const entries: TreeEntry[] = [];
  for (const entry of await listEntries(directory, context.signal)) {
    if (!entry.isDirectory) continue;
    if (relative === "") {
      const { name } = entry;
      const lower = name.toLowerCase();
      if (auxiliaryRootDirectories.has(lower)) continue;
      if (!sourceRootDirectories.has(lower) && !context.groups.has(name) && !context.packages.has(name)
        && !context.maven.has(name) && !context.notes.has(name)) {
        // 非标准模块不一定出现在聚合 POM 或模型注释中；以目录自身的 POM 为准。
        const module = await probeMavenModuleAt(directory, name, [], context.signal);
        if (!module) continue;
        const note = mavenTreeNote(module, context.sanitize);
        if (note) context.maven.set(name, note);
      }
    }
    entries.push(entry);
  }
  const shown = entries.slice(0, cap);
  context.omitted += entries.length - shown.length;
  for (const [index, entry] of shown.entries()) {
    if (context.lines.length >= context.budget) {
      context.omitted += shown.length - index;
      return;
    }
    const last = index === shown.length - 1;
    const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
    const manifest = context.packages.get(childRelative);
    // 确定性注释优先：包用 description/name，Maven 模块用 pom description/分层职责/README 摘要，workspace 分组用 yaml 说明，其余目录才用模型注释。
    const note = manifest ? noteText(manifest.description ?? manifest.name, context.sanitize)
      : context.maven.get(childRelative)
      ?? (depth === 0 && context.groups.has(entry.name) ? workspaceGroupNote : context.notes.get(childRelative));
    context.lines.push(`${prefix}${last ? "└── " : "├── "}${entry.name}/${note ? `  # ${note}` : ""}`);
    if (context.rootOnly) continue;
    const childPrefix = prefix + (last ? "    " : "│   ");
    const childDirectory = join(directory, entry.name);
    if (manifest) {
      // 包目录展开一层子目录；src/ 再展开一层。
      await listLevel(childDirectory, childRelative, childPrefix, depth + 1, limits.packageEntries, context);
    } else if (relative === "" && entry.name === "src" && context.javaModule?.hasJavaSource) {
      // 树根自身是 Maven 模块：src/ 按 Java 源码结构确定性展开。
      await listJavaSourceTree(childDirectory, childPrefix, childRelative, context.javaModule, context);
    } else if (entry.name === "src" && (context.packages.has(relative) || (relative === "" && context.rootIsPackage))) {
      await listSrcDirectories(childDirectory, childPrefix, childRelative, context);
    } else if (depth === 0) {
      const group = (await listEntries(childDirectory, context.signal))
        .some((child) => child.isDirectory && context.packages.has(`${childRelative}/${child.name}`));
      if (group) await listLevel(childDirectory, childRelative, childPrefix, depth + 1, limits.groupEntries, context);
    }
  }
}

export interface DirectoryTreeOptions {
  /** 正文行数上限（不含标题行与省略提示行）；默认不限量，<= 0 时只列根目录一层。 */
  maxLines?: number;
  manifest?: WorkspaceManifest;
  packages?: readonly WorkspacePackage[];
  /** Maven 模块探测结果；命中目录树时附加中性职责注释。 */
  maven?: MavenModules;
  /** 模型提供的目录注释；只有路径命中本次生成的树时才附加。 */
  directoryNotes?: readonly DirectoryNote[];
  /** pnpm workspace 分组目录名；缺省时读取根 pnpm-workspace.yaml 探测。 */
  workspaceGroups?: readonly string[];
  /** 树根自身是包（以包目录为根生成子项目文档）时为 true：根下 src/ 按包规则展开一层。 */
  rootIsPackage?: boolean;
  /** 树根自身是 Maven 模块时的探测结果：根下 src/ 按 Java 源码结构展开。 */
  javaModule?: MavenModule;
  sanitizeNote?: NoteSanitizer;
}

/** 返回第 3 章的目录树条目文本（不含 `- ` 前缀）；首行为说明，末行可能为真实计数的省略提示。 */
export async function probeDirectoryTree(workspaceRoot: string, options: DirectoryTreeOptions = {},
  signal?: AbortSignal): Promise<string[]> {
  const maxLines = options.maxLines ?? limits.maxLines;
  const rootOnly = maxLines <= 0;
  const sanitize = options.sanitizeNote ?? defaultSanitize;
  const context: TreeContext = {
    lines: [], omitted: 0, budget: rootOnly ? limits.rootEntries + 1 : maxLines, rootOnly,
    // 键为工作区相对目录，值为该目录的 package.json 探测结果。
    packages: new Map((options.packages ?? []).map((item) => [item.directory, item])),
    maven: new Map((options.maven?.modules ?? []).flatMap((item) => {
      const description = mavenTreeNote(item, sanitize);
      return description ? [[item.directory, description] as const] : [];
    })),
    notes: noteMap(options.directoryNotes ?? [], sanitize),
    groups: new Set(options.workspaceGroups ?? (rootOnly ? [] : await probeWorkspaceGroupNames(workspaceRoot, signal))),
    rootIsPackage: !!options.rootIsPackage,
    javaModule: options.javaModule,
    sanitize, signal,
  };
  const rootNote = noteText(options.manifest?.description ?? options.manifest?.name, sanitize);
  context.lines.push(rootNote ? `.  # ${rootNote}` : ".");
  await listLevel(workspaceRoot, "", "", 0, limits.rootEntries, context);
  if (context.omitted > 0) context.lines.push(`…（其余 ${context.omitted} 项未列出）`);
  return [treeHeader, ...context.lines];
}

/** 包职责、依赖方向与反向依赖禁令：职责取 package.json 的 description，缺失时用 README 首段摘要；都没有且无内部依赖时不输出占位条目。 */
export function packageSummaryEntries(packages: readonly WorkspacePackage[], sanitizeNote: NoteSanitizer = defaultSanitize): string[] {
  if (!packages.length) return [];
  // 键为包名，值为该包；同名包只保留首个，避免依赖指向歧义。
  const byName = new Map<string, WorkspacePackage>();
  for (const item of packages) if (item.name && !byName.has(item.name)) byName.set(item.name, item);
  const entries: string[] = [];
  const edges: Array<readonly [string, string]> = [];
  for (const item of packages) {
    const internal = Object.keys(item.dependencies).filter((name) => byName.has(name) && byName.get(name) !== item)
      .sort((a, b) => a.localeCompare(b, "en"));
    for (const name of internal) edges.push([item.directory, byName.get(name)!.directory]);
    const description = noteText(item.description ?? item.summary, sanitizeNote);
    // 没有职责来源且无内部依赖的包不输出「目录名；无工作区内部依赖」这种占位条目。
    if (!description && !internal.length) continue;
    const label = item.name ? `${item.directory}（${item.name}）` : item.directory;
    entries.push(`包职责：${label}${description ? `：${description}` : ""}；${internal.length ? `依赖：${internal.join("、")}` : "无工作区内部依赖"}`);
  }
  if (!edges.length) return entries;
  entries.push(`依赖方向：${edges.map(([from, to]) => `${from} → ${to}`).join("；")}`);
  const seen = new Set(edges.map(([from, to]) => `${from}→${to}`));
  const cycles = new Set<string>();
  for (const [from, to] of edges) {
    if (seen.has(`${to}→${from}`)) cycles.add([from, to].sort((a, b) => a.localeCompare(b, "en")).join(" ↔ "));
  }
  if (cycles.size) entries.push(`检测到循环依赖：${[...cycles].join("、")}`);
  else entries.push("禁止反向依赖：被依赖的包不得 import 依赖它的包（上列边均为单向）");
  return entries;
}

/**
 * 组装第 3 章：目录树一次性按不限量探测，不再按注入预算逐级降级重试。
 * 只在格式校验失败时返回原因，交由调用方走校验重试；规模超限不构成放弃目录树的理由。
 * 树有真实条目（标题与根行之外）时不再输出与树重复的「仓库定位」条目；
 * 树探测为空（无根 package.json 或 readdir 失败）时保留 located 兜底，避免信息丢失。
 */
export async function composeWorkspaceDirectorySection(
  workspaceRoot: string,
  manifests: WorkspacePackages,
  located: readonly string[],
  compose: (directory: readonly string[]) => string,
  validate: (source: string) => ProjectInformationSnapshot,
  sanitizeNote: NoteSanitizer = defaultSanitize,
  signal?: AbortSignal,
  directoryNotes: readonly DirectoryNote[] = [],
  maven: MavenModules = { modules: [] },
): Promise<{ source: string } | { reason: string }> {
  // 无 package.json 工作区包但有 Maven 模块时，包职责与依赖方向改用 Maven 探测数据。
  const summary = manifests.packages.length ? packageSummaryEntries(manifests.packages, sanitizeNote)
    : mavenSummaryEntries(maven, sanitizeNote);
  signal?.throwIfAborted();
  const workspaceGroups = await probeWorkspaceGroupNames(workspaceRoot, signal);
  const tree = await probeDirectoryTree(workspaceRoot,
    { manifest: manifests.root, packages: manifests.packages, maven, directoryNotes, workspaceGroups, sanitizeNote }, signal);
  const source = compose(tree.length > 2 ? [...tree, ...summary] : [...located, ...tree, ...summary]);
  const snapshot = validate(source);
  return snapshot.status === "available" ? { source } : { reason: snapshot.reason };
}
