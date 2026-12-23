# SSH 远程工作区（实验性）

## 连接

1. 使用带有 OwnCoder Server 安装包的客户端和系统 OpenSSH。先独立核验主机指纹，配置 known_hosts 和免交互登录。可通过 SSH Config 别名指定用户名、端口等。只连接可信服务器：Agent 和终端以该用户的权限运行，不是项目目录沙箱。
2. 侧栏选择 **SSH 远程工作区**，输入别名或 `user@host`，点击「连接并打开」。不要选择旧版「仅编辑文件」。客户端检测平台、架构和版本，必要时通过 SSH 上传安装包并校验、解压和自检，随后自动启动。连接过程可能建立多次 SSH 会话。不要求上传密钥、保存密码或开启额外端口。
3. 标题栏显示 SSH 主机后，在远程工作区配置模型及授权。添加项目时浏览服务器目录（每层最多展示 2000 个子目录）。项目、会话、Agent、文件、命令、Git、终端都使用服务器。可在终端检查 `hostname`、`pwd`、`git status`，再让 AI 新建测试文件，从独立 SSH 终端核对。
4. 保存编辑、等待对话结束后从侧栏断开，返回原来的本地界面。本地任务不会暂停。用另一台电脑连接同一服务器账号即可复用远程数据。一个账号同时只允许一个 SSH 后端。

## 服务器条件

- Linux x86_64 或 aarch64、glibc ≥ 2.28、兼容 Node 24 和原生模块的 libstdc++（最终以自检为准）。需要 POSIX sh、常用 coreutils（含 `sha256sum`、`mktemp`）、`getconf`、GNU tar、gzip、util-linux `flock`。需要可写、允许执行程序的主目录，安装时需容纳压缩包、解压目录和旧版本。
- 无需 root、Node、Electron、Xvfb、图形桌面、服务器端安装源或常驻服务。Git、项目构建工具及特定语言环境仍需在服务器可用；模型和按需安装的语言服务器需要相应网络。仅编辑文件兼容模式仍需要 Python 3。
- `~/.owncoder-server/bin/<版本>/` 包含独立 `node`、`server.js`、`index-worker.js`、`node_modules/` 和完成标记。匹配版本复用，新版本并存。升级不替换 `data/`（项目列表、内置项目等）、`config/`（用户配置）、`logs/`（预留）或项目 `.owncoder/` 下的会话历史。首次使用检测到旧版 SSH 的 `@owncoder/desktop/owncoder/recent.json` 时，通过链接沿用旧用户数据目录；不要同时启动旧版后端或服务器桌面端。
- SSH 严格主机校验、禁用转发，使用标准输入输出传输，单条消息和发送缓冲上限 64 MiB。窗口分区隔离；意外断线不重放请求、不切换到本地执行。未保存编辑和终端可能丢失，已启动的外部进程可能继续，写入不回滚。请手动重连检查结果。原生文件对话框、系统文件管理器、模型导入导出、桌面浏览器渲染和系统安全存储代理认证不可用。

## 故障排查

- 登录失败：检查非交互 SSH 登录、已核验的主机指纹和 SSH Config；确保非交互 shell 不会改写标准输入输出。
- 提示客户端缺少安装包：安装包含对应架构、版本的发行版。不要把本地桌面 node_modules 复制到服务器。
- 安装中断：检查空间、目录权限和网络后重新连接。安装在锁保护的临时目录内完成，自检通过后才发布；下次安装会清理中断留下的暂存目录。运行时异常请检查 `noexec`、系统库和架构。若已安装版本损坏，在所有连接关闭后移走对应版本的 `bin/<版本>/` 再重连，不要删除数据和配置。
- 提示占用：断开其他客户端，等待后端持久化并退出。没有自动重连或端口转发。

## 开发和发版（仅维护者）

1. 在 Linux x64、arm64 两个构建环境各使用目标架构的官方独立 Node 24、npm、pnpm 和原生编译工具链，安装仓库依赖。尽量使用目标支持的最低系统库版本。运行 `pnpm --dir apps/desktop build:server`。构建脚本单独安装 Node ABI 对应的依赖，不复用 Electron 二进制。发布前在临时 HOME 下测试错误校验和、解压安装、无 DISPLAY 启动和 EOF 退出，测试成功才将 `.partial` 更名为正式包。
2. 将两个可信构建产物 `owncoder-<版本>-linux-{x64,arm64}.tar.gz` 汇总到桌面构建机的 `apps/desktop/server-dist/`。开发模式也从这里取包。运行常规 `pack:win`、`pack:mac` 或 `pack:linux`；缺少任一架构会阻止发布。electron-builder 将安装脚本和压缩包放在 resources 下、asar 外。更改服务端需要同步提升桌面版本号。
3. `pnpm --dir apps/desktop test:server` 使用当前平台的 Node 依赖测试真实服务进程、项目保存、重启恢复和 EOF；需要原生依赖匹配 Node ABI。`pnpm --dir apps/desktop exec vitest run src/main/ssh-workspace.test.ts src/main/remote.test.ts` 检查部署决策、断线隔离、会话和工具。发行前还需使用真实 SSH 主机验证首次安装、跨机重连、升级及真实模型调用。
