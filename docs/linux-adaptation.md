# Linux（WSL）适配交接文档 — 给下一个 agent

> 2026-11-29 由上一轮 agent 写于上下文快满之际。①②已完成（见下），③④⑤待你完成。
> 所有路径都已实测；「实测」= 本机跑过命令拿到的真实输出，不是推测。
> **安全红线：测试 API key 只存在于 WSL 的 `~/.dsh/.credentials.yaml`，绝不写进本仓库任何文件、绝不提交。**

## 0. 目标

把本插件（Zotero 侧 + dsh 载荷）从「Windows 优先」适配到 Linux（用 WSL Ubuntu 22.04 实机验证），顺带惠及 macOS。最终做全功能实测（含写 Word 文档），然后 bump 版本、提交、推送、tag 发新版本（GitHub Actions 自动发布 xpi + npm）。

## 1. 本次会话已完成（工作区里已有、未提交的改动）

git status 核对，涉及文件：

### ① Word「发现无法读取的内容」修复（真机定位，已完成并验证）

- **根因**：`dsh-plugin/src/word/docx.js` 的 `CUSTOM_PROPS_SHELL` 把 docProps/custom.xml 根命名空间写成了
  `http://schemas.openxmlformats.org/officeDocument/2006/custom-document-properties` —— **多了 `document`**。
  ECMA-376 正确 URI 是 `.../2006/custom-properties`。真机 Word 严格校验根命名空间 → 弹「发现无法读取的内容，是否修复」；
  WPS 宽容所以无事。这是用户 dsh 会话（session-a6d46607「BBB短文写作」）里变体实验定位的：
  去掉 custom.xml 的变体 Word 正常打开（19 个引文域全在），带 custom.xml 的变体（含 ≤255 短值）全失败；
  Word 修复模式打开后剥掉的正是 docProps/custom.xml。
- **已修**：`dsh-plugin/src/word/docx.js:48`（命名空间）；`tests/word.test.mjs` 新增回归断言（custom.xml 根命名空间必须是
  ECMA-376 custom-properties）并把 WPS 形态夹具同步改正。`node tests/word.test.mjs` 70 项全过。
- **存量文档已修**（手术式：只重写 custom.xml，其余部件字节不动；脚本思路见 `%TEMP%\dsh-tools\repair-docx.mjs`，临时目录可丢）：
  - `C:\Users\moqiq\Documents\deepseek-harness\default-workspace\过BBB的AAV衣壳_短文.docx`
  - `C:\Users\moqiq\.dsh\dsh-in-zotero-workspace\免疫细胞靶向AAV介绍.docx`
  - 真机 Word COM 验证：两个文件分别 1844ms/19 域/35 段、1792ms/37 域/44 段干净打开，无修复弹窗。
- **注意事项**：
  - 桌面 dsh 引擎进程若一直没重启，内存里还是旧 payload——磁盘修好后，要用户重启 dsh 桌面版才写新 custom.xml（坑 40 的形态）。
  - 会话里用 PowerShell `ReadAllText` 看 styles.xml 出现「宋体→瀹嬩綋」**是 GBK 读 UTF-8 的显示假象**，字节层没乱码，别被带偏。
  - 语义层遗留（未动，由用户定夺）：BBB 短文结语「VY1706 已进入 I 期试验(9)」引的是 CapX 预印本（id 1625）而非 ALPL 文献。

### ② WPS 加载项 UI 改版（已完成）

- `zotero-plugin/content/wps-addon/ribbon.xml`：选项卡 `Zotero` → **`zotero citation in WPS`**（刻意不叫 Zotero，
  避免与 Word 模板兼容加载出的英文 Zotero 选项卡混淆，见 AGENTS.md 坑 32）；布局改为：添加/编辑引文 + 添加/编辑参考文献列表
  两个 large 紧贴一组（组名「引文与参考文献」），插入笔记/插入批注缩成 small 放书目右侧，文档首选项/刷新/取消链接随后；关于组不变。
- 文案同步（全部提到旧「Zotero」选项卡的地方）：`prefsPane.xhtml:40`、`prefsPane.js`（卸载确认+结果文案）、
  `dsh-plugin/src/prompts.js`（guidance 两处）、`dsh-plugin/src/tools.js`（zotero_wps_fix description）、
  `zotero-plugin/content/scripts/bridge.js`（wps.status 提示 + 卸载 nextSteps）、`wps-addon/js/ribbon.js` 头注释。
- grep 校验过：仓库里已无「把本插件选项卡称作 Zotero」的残留（除了 ribbon.xml 里解释为什么不叫 Zotero 的注释）。

### AGENTS.md 已新增坑 45（Word custom.xml 命名空间）

## 2. 环境事实（全部实测 2026-11-29）

### WSL：`Ubuntu-22.04`（用户 `chief`，HOME=/home/chief）

- **网络 mirrored**（`wslinfo --networking-mode`）→ WSL 与 Windows 宿主 **127.0.0.1 双向互通**，跨边界连接不需要找宿主 IP。
- sudo 需要密码：向用户当面索取（用户在会话里给过），**不写进任何文件**。
- node **v24.22.3** @ `/usr/local/lib/nodejs-v24`（tarball 解压），`/usr/local/bin/node|npm|npx|dsh` 符号链接已指过去。
  旧的 node22 目录 `/usr/local/lib/nodejs` 还在（未删）。dsh 引擎要求 node ≥24.9。
- dsh **0.2.2-rc.5** 全局安装（`npm install -g @deepseek-ai/dsh --registry=https://registry.npmmirror.com`；
  npm 11 会拦 postinstall 脚本并警告 koffi/node-pty/protobufjs——实测 CLI 正常，未再处理）。
- `~/.dsh`：从 Windows 拷了 `.credentials.yaml` + `.anonymous-user-id` + `openai-gateway/api-key` + `llm-deepseek/files-v3.json`；
  **`refs.DEEPSEEK_API_KEY` 已换成用户给的测试 key**（sk-8282…，别找我要，它在 WSL 那份 YAML 里）。
- **Zotero 10.0.8** @ `/opt/zotero`（tar.xz 解压），`/usr/local/bin/zotero → /opt/zotero/zotero`；
  GTK 等依赖已 apt 装（libgtk-3-0 libdbus-glib-1-2 libxt6 libasound2 libnss3 libxss1 libgbm1）。`~/.zotero` 还不存在（没启动过）。
- **WPS Office 12.1.2.29183（Personal，amd64 deb）已装**：主程序 `/opt/kingsoft/wps-office/office6/wps`，命令 `wps`/`et`/`wpp`；
  `~/.local/share/Kingsoft` 尚未生成（WPS 没跑过）。安装包在 `/mnt/c/Users/moqiq/Downloads/`（同目录还有 Zotero tar.xz）。
- 安装器需要的 Windows 侧 xpi 可用 `/mnt/c/Users/moqiq/PycharmProjects/dsh-in-zotero/dsh-in-zotero.xpi`（build 产物）。

### Windows 宿主（开发机）

- 仓库：`C:\Users\moqiq\PycharmProjects\dsh-in-zotero`（main，干净起步 → 现在有 ①② 未提交改动）。
- Windows 侧 Zotero 10.0.8 + 插件 0.1.33 已装（profile 在 `%APPDATA%\Zotero\Zotero\Profiles`），桥常用于对照测试。
- 用户桌面 dsh（`~/.dsh/profiles/desktop`，payload 0.1.33 已由 dshInstall 同步）。
- 真机 Word 16.0 可用（COM 自动化验证过 docx 打开；**给运行在 Zotero 里的 agent 的老规矩：绝不 taskkill Zotero**——
  本会话跑在 Windows 的 Zotero 里的话遵守坑 41；下个 agent 若跑在仓库 CLI 则无此约束，但别杀用户的 Zotero/桌面 dsh）。

## 3. ③ Linux 适配 — 逐文件规格（上一轮全面调查的结论，file:line 以当时工作区为准，动手前先核对）

### 3.1 需要改的文件

#### `zotero-plugin/content/scripts/sidecar.js`（平台面最大）

- `findDesktopInstall()` `:198` `exeName = 'DeepSeek Harness.exe'` 对所有平台写死；`:243-245` else 分支只有 macOS。
  → exeName 按平台选（Linux 桌面版 binary 大概率叫 `deepseek-harness`——Linux 桌面版可能根本不存在，这没关系：
  检测不到 auto 链自然落 bundled/提示，但**代码不能因为平台假设而抛错**）；else 分支补 Linux 候选：
  `/opt/DeepSeek Harness*/`、`Subprocess.pathSearch('deepseek-harness')`、`~/.local/share/applications` 的 .desktop 解析可不做（过度）。
- `runtimeToolPaths()` `:407` `if (!Zotero.isWin) return out;` 把 `~/.dsh/dsh-runtimes/<name>/dependencies/...` 托管工具链
  整个锁死在 Windows。Linux 桌面版同样建这个目录（dsh-runtimes 布局 `{node,pnpm,python}`）。→ 去掉 isWin 门控，
  叶子路径按平台：Windows `dependencies/node/node.exe`（当前 `:438` 传 `['bin','node.exe']`——动手前先读 405-442 确认真实布局），
  POSIX `dependencies/node/bin/node`；pnpm 的 `pnpm.cjs` 两侧同名（`:604-606` 兄弟路径逻辑跨平台）。
- `nodePath()` `:419-442`：POSIX else 分支已含 `/usr/local/bin/node`、`/usr/bin/node`、`/opt/homebrew/bin/node` —— Linux 已覆盖，不用动结构，只改 `:438` 的叶子名 + `:441`/`:612` 的「node.exe」用户可见文案中性化。
- `pickDesktopDir()` `:800-819`：`:806` 用 `DeepSeek Harness.exe` 校验目录 → 按平台选二进制名；`:808` toast 文案同步。
- `spawnDesktopProcess()` `:966-979`（ELECTRON_RUN_AS_NODE 机制 Linux Electron 同样成立）不用动；
  `appendEnv()` `:625-637` 的 isWin 空分支是死代码，留着无妨。

#### `zotero-plugin/content/scripts/wps.js`

- `appDataDir()` `:43-50`：先读 APPDATA env、再 `Services.dirsvc.get('AppRegD')` —— **AppRegD 是 Windows 专属 key，
  Linux 上此调用抛异常且不在 try 里**，整个 overview/fix/uninstall 链在 Linux 报裸错误。
- **先实测再决定做到哪一档**（WSL 的 WPS 已装好，这是它的机会）：
  1. 跑一次 WPS（WSLg 有 GUI；`timeout 20 wps` 或先 `wps /q` 之类），看 `~/.local/share/Kingsoft/wps/` 是否出现、
     `dpkg -L wps-office | grep -i jsaddons` 有无 jsaddons 相关文件；
  2. 若 jsaddons 机制存在 → **做真支持**：`appDataDir()` linux 分支 `~/.local/share/Kingsoft/wps`（以实测为准）、
     `detectWps()` linux 分支（`Subprocess.pathSearch('wps')`、`/opt/kingsoft/wps-office/office6/wps`；注册表段只在 isWin 走）、
     安装/信任流程实测（Linux WPS 的信任弹窗形态未知，坑 32 的 UIA/EnumWindows 手法是 Windows 的，Linux 用 WSLg 截图 +
     computer-use 或 xdotool 试）；发布 `npm run build` 后完整走一遍。
  3. 若 jsaddons 不可用 → **优雅降级**：模块入口按 `Zotero.isWin` 短路，status/fix/uninstall 返回固定
     unsupported 结果（message 说明 Linux WPS 暂不支持），绝不让 `AppRegD` 抛裸异常。
  - 判断依据优先实测，不要拍脑袋；mac 路径（`~/Library/Application Support/Kingsoft/wps`）没有实机，文案里别写死承诺。

#### `dsh-plugin/src/connection.js`

- `:55` `if (env.APPDATA) dirs.push(...)` 未按平台门控 → 包 `platform === 'win32'`。
- WSL 边界发现：`zoteroProfilesDirs()`（`:52-72`）linux 分支已有 `~/.zotero/zotero/Profiles` + Flatpak 路径；
  追加 WSL 候选：进程在 WSL 内（`/proc/version` 含 `microsoft`，或 `/proc/sys/kernel/osrelease` 含 `microsoft`）时，
  扫 `/mnt/c/Users/*/AppData/Roaming/Zotero/Zotero/Profiles`（glob 用户名；存在才加）。mirrored 网络下 127.0.0.1:23119
  能直连 Windows 侧 Zotero，所以路径 + 现有 ping 探针合起来就是完整可用性。
- 与 `install-to-zotero.mjs` 的 `zoteroHomes()`（见下）保持同一逻辑口径。

#### `dsh-plugin/scripts/install-to-zotero.mjs`

- `zoteroHomes()` `:75-83`：linux 返回数组追加 WSL 的 `/mnt/c/Users/*/AppData/Roaming/Zotero/Zotero`（同上探测方式）。
  这是纯函数（platform/env/home 可注入），补 `tests/install-to-zotero.test.mjs` 断言：linux 平台返回 `~/.zotero/zotero` +
  Flatpak 路径 +（WSL 环境 stub 时）/mnt/c 候选；darwin 返回 Library 路径。`quitHint()` 三分支已齐（linux=`pkill -TERM zotero`）。
- 其余（profiles.ini/resolveProfile/extensions.json/`pathToFileURL`）已跨平台，勿动。

#### `dsh-plugin/src/prompts.js`（提示词工程）

- `:152` standalone 手册「启动/唤醒 Zotero」：Linux 补全——`zotero`（PATH 里）、`/opt/zotero/zotero`、
  flatpak `flatpak run org.zotero.Zotero`、snap `snap run zotero`；加一句 WSL：agent 在 WSL 里时 Windows 侧 Zotero 在
  `/mnt/c/Program Files*/Zotero/zotero.exe`（mirrored 网络下桥端口 23119 直通）。
- `:161`「Windows 是 taskkill /IM zotero.exe，不带 /F」→ 改平台中性：「按 install-to-zotero.mjs 输出的 quit 提示退出
  （各平台命令不同：Windows taskkill 不带 /F、macOS osascript、Linux pkill -TERM zotero）」。
- `:244` wishTaskMessage 手动装 xpi 路径 `extensions\dsh-in-zotero@dsh.local.xpi` 反斜杠 → 正斜杠。
- `:35` EMBEDDED_PROCESS_RULE 的 taskkill 举例语义平台无关，可不动。

#### `zotero-plugin/content/prefsPane.xhtml` + `prefsPane.js`（文案中性化）

- `prefsPane.xhtml` `:74` 附近「lib\bin.js」、`:90` label「node.exe 路径」+ placeholder `C:\Program Files\nodejs\node.exe`、
  `:89` 「node_modules\ 下」、`:102` placeholder `C:\Users\you\AppData\Local\Programs\DeepSeek Harness`、`:105` 「目录须含
  DeepSeek Harness.exe」——改成不写盘符/反斜杠的中性示例（如 `…/nodejs/node`、`<桌面版目录>/DeepSeek Harness 二进制`）。
- `prefsPane.js` `:159` folder-picker 标题「（含 DeepSeek Harness.exe）」→「（含 DeepSeek Harness 主程序）」。
- 注意 prefsPane 片段的坑 12/13（内联 script 不执行、片段不带 <?xml?>）。

#### `tests/install-to-zotero.test.mjs`

- `:156-157` 只测了 ZOTERO_PROFILES_DIR 覆盖 → 补 linux/darwin 平台断言（见上 install-to-zotero.mjs 条目）。

### 3.2 已确认跨平台、**不要重复劳动**的文件

`dsh-plugin/scripts/install-to-zotero.mjs` 主体、`dsh-plugin/src/connection.js` 基础、`zotero-plugin/content/scripts/dshInstall.js`、
`update.js`、`bridge.js`（除上面两处 wps 文案）、`util.js`、`dsh-plugin/src/word/*`（零平台代码）、`bootstrap.js`、`manifest.json`、
`scripts/build-xpi.mjs`、`scripts/check.mjs`、`scripts/install-runtime.mjs`（`:24-26` 已有 win32 分支，else 即 Linux npm 布局）、
`.github/workflows/release.yml`（CI 本来就是 ubuntu）。

### 3.3 流程约束（改完必跑）

```bash
node scripts/check.mjs    # 语法检查
npm test                  # word/standalone/sidecar/dshinstall 离线套件
npm run build             # 改了 dsh-plugin/** 或 zotero-plugin/content/** 都要（xpi 带副本 + PLUGIN_FILES 校验）
```
提交前 BOM 审计（坑 42）：`find dsh-plugin -name '*.json' -o -name '*.yml' | xargs -I{} sh -c 'head -c3 {} | od -An -tx1 | grep -q efbbbf && echo BOM: {}'`

## 4. ④ WSL 实机全功能测试清单

1. `npm run build`（Windows 侧）→ 产物 `dsh-in-zotero.xpi`。
2. WSL 里装 Zotero 插件（Zotero 先完全退出，装完再启动）：
   `wsl -d Ubuntu-22.04 -- node /mnt/c/Users/moqiq/PycharmProjects/dsh-in-zotero/dsh-plugin/scripts/install-to-zotero.mjs --xpi /mnt/c/.../dsh-in-zotero.xpi`
   （首次没有 profile 时 Zotero 得先启动过一次让 `~/.zotero` 生成；`--check` 三态判定，退出码 0/2/3/1）。
3. WSL 启动 Zotero：`zotero -ZoteroDebugText`（stdout/stderr 重定向到日志文件；WSLg 应能出窗；GUI 自动化不可用——
   一律 `POST http://127.0.0.1:23119/dsh-bridge/<op>` + `x-dsh-in-zotero-token` 头驱动，token 在 `~/.zotero/zotero/Profiles/<p>/dsh-in-zotero/bridge-token`）。
4. dsh 来源两条都验：
   - **bundled**：WSL 数据目录装 runtime（`node scripts/install-runtime.mjs`——注意它的目标目录推导在 Linux 是 `~/Zotero`，
     逐行确认 sidecar.js 的 dataDir/runtimeDir 在 Linux 的取值再跑；npm 用 `--registry=https://registry.npmmirror.com` 提速）；
     `debug.state` 看 resolvedMode=bundled + spawn ready。
   - **attach**：WSL 跑 `dsh web --no-open`（web profile），设置面板/pref 指过去，`probeBridge` 探测。
5. 功能冒烟（桥端点/工具直调）：`ping`、`debug.state`、`debug.open`、`debug.refetch {items:[…]}`（建临时条目自建自删）、
   会话开/绑定/标题轮询、翻译流（`/api/zotero/translate` NDJSON）——真模型测试用 WSL 里已配好的 key。
6. **写文档实测**：用 zotero_word_write 在 WSL 里生成一个带引文的 docx（离线 word.test 已保证引擎；实机再写一个
   验证端到端），zip 层断言 custom.xml 命名空间是 `custom-properties`（回归 ① 的教训）。
7. WPS（若 3.1 走了真支持路线）：装 jsaddons → 重启 wps → 验证选项卡出现、wps.execCommand 握手；走不通就验优雅降级文案。
8. 对照回归：Windows 侧全链路不因本次改动劣化（`npm test` + Windows Zotero 的 `ping`/`debug.state`）。

## 5. ⑤ 发版流程（AGENTS.md「发布与自动更新」节的执行版）

1. bump 三处版本（必须一致）：`zotero-plugin/manifest.json`、`dsh-plugin/package.json`、根 `package.json`。本次建议 0.1.34。
2. `npm run build` + 全部离线测试过。
3. 提交（建议分主题：① word 修复 / ② wps UI / ③ linux 适配 / 文档与 AGENTS.md）→ push。
4. `git tag v0.1.34 && git push origin v0.1.34` → GitHub Actions 自动：构建 → Release（xpi）→ append update.json → npm publish（trusted publisher，仓库无 npm token）。
5. **发布后**验证：Release 页 xpi 存在、update.json 更新、npm 包版本对齐。
6. 安全检查：`git log -p` 里 grep `sk-8282` 确认 key 没进任何提交；文档/注释里不得有 key。

## 6. 本次会话新增、值得长期记住的事实（已写进 AGENTS.md 坑 45 的只覆盖 Word）

- WSL mirrored 网络下 127.0.0.1 双向通；`wslinfo --networking-mode` 判别。
- dsh 会话档案的工作区键是**完整 cwd 键**（如 `--C-Users-moqiq-Documents-deepseek-harness-default-workspace--`），
  按截断名找目录会 ENOENT；多帧 zstd 解包脚本模式见 `%TEMP%\dsh-tools\unpack-session.mjs`（RFC 8878 切帧逐帧解）。
- PowerShell `ReadAllText` 对无 BOM UTF-8 按 GBK 解码 →「宋体」显示成「瀹嬩綋」，是假乱码；判断文件真伪用字节层。

---

## 7. ③④⑤ 完成记录（2026-11-29 第二轮 agent）

### ③ Linux 适配（全部落地，见 AGENTS.md 坑 46）

- **sidecar.js**：`desktopBinaryName()` 按平台（win `DeepSeek Harness.exe` / mac `DeepSeek Harness` / linux `deepseek-harness`）；
  `findDesktopInstall()` 补 Linux 候选（/opt、/usr/local、~ 的 `deepseek*` 目录扫描 + PATH）；`runtimeToolPaths()` 去掉
  isWin 门控（叶子名按平台）；`nodePath()`/`packageManagerFor()`/`pickDesktopDir()` 文案中性化。
- **wps.js 走真支持路线**（Linux jsaddons 机制经官方文档多源确认 + Tankwyn/WPS-Zotero 实战印证）：`appDataDir()` Linux
  分支 XDG data home（`~/.local/share`）；`detectWpsLinux()` 探测 `/opt/kingsoft/wps-office/office6/wps`；注册表段只在
  Windows 走；mac 返回 null 优雅降级；`install()` 未装提示按平台分文案。
- **connection.js / install-to-zotero.mjs 共享 WSL 发现**（新模块 `dsh-plugin/src/platform.js`：`isWsl()` + `wslZoteroHomes()`，
  六处清单同步——PLUGIN_FILES / build-xpi PAYLOAD / 四份测试拷贝列表）：`/mnt/c/Users/*` 候选 + mirrored 网络 ping 探针。
  **Linux profile 布局是 flat 的**（`~/.zotero/zotero/<profile>` 直含 profiles.ini，无 Profiles 层级）——connection.js 两种形状都扫。
- **prompts.js**：standalone 手册 Linux 启动补全（PATH/`/opt/zotero`/flatpak/snap/WSL 的 `/mnt/c` 说明）、退出提示平台中性、
  wish 手册路径反斜杠修正。**prefsPane**：placeholder 双平台示例、文案去 `.exe`。
- **连带修了两个实弹揪出的 bug**：`tools.js` 缺 `queryFromFileName` import（zotero_lookup 的 query 回退路径 ReferenceError，
  refetch agent 实弹揪出）；`util.js joinPath` 把 POSIX 绝对路径拆成相对段（坑 2 修复的过度矫正，mac 同样中招——
  症状 token 写不出/warm start 静默死，坑 46 有全程）。joinPath 失败时带段列表重抛（永久诊断行为）。

### ④ WSL 实机全功能实测（Ubuntu-22.04，全部通过）

1. 安装器：`node install-to-zotero.mjs --xpi`（profile 发现/profiles.ini/extensions.json 注册）一次通过。
2. bundled：runtime 预装进 profile（install-runtime.mjs + npmmirror，654 包 1 分钟）→ spawn ready → `debug.state`
   resolvedMode=bundled + bridgeOk=true。
3. attach：`debug.dshinstall {install,web}` 装 web profile（物理复制 + 双注册）→ `dsh web --no-open`（3080）→
   prefs 切 attach → `debug.state` attached=true + bridgeOk=true。
4. 桥冒烟：ping / debug.state / collections / search / add / item / trash / word.styles（15 styles）/ word.format
   （APA 簇码 + 空注册表 bibliographyReason 结构化报错）。
5. **refetch 真模型两轮**：①假题名+真 DOI → identify 404 → 按 SOP 拒绝写回（守门正确）；②真题名（Jinek 2012 CRISPR，
   10.1126/science.1225820）→ 完整写回 shortTitle（中文概括）/abstract/date 2012-08-17/pages 816-821，自建自删。
6. **翻译流**：/connect?token 换 cookie → POST /api/zotero/translate → NDJSON（meta/answer 增量/done，DeepSeek-V4.1-Flash）。
7. **word 写文档**：真实 `word/index.js` 代码 + 环境变量通道打活桥 → `/tmp/word-e2e-linux.docx`（APA 引文域 + 书目 1 条），
   zip 层断言 custom.xml 根命名空间 = `custom-properties`（坑 45 回归）。
8. **WPS**：`wps.status`（Linux 检测 `/opt/kingsoft/wps-office`）/ `wps.fix`（jsaddons 落 `~/.local/share/Kingsoft/wps/jsaddons`
   + publish.xml，healthy）通过；**GUI 选项卡现场验证未完成**——WSLg 会话管理不稳定（RAIL 窗口随 wsl.exe 会话生死、
   `import -window root`/`xwd -root` 在 WSLg 下挂死/超时、WPS 首启 EULA 已用 computer-use 过掉一次，之后 wpsoffice 静默死）。
   机制层证据充分（官方文档、jsapi .so 在位、安装落位正确），留给用户在 WSLg 正常时打开一次 WPS 文字点掉信任弹窗即可。
9. Windows 回归：离线全套（word 70/70、wps 42/42、dshinstall、sidecar、standalone、installer）全过；正在运行的
   Windows Zotero ping 200（未重启、未触碰）。

**WSL 测试环境注意事项（给下个 agent）**：① mirrored 网络下 23119 被 Windows Zotero 占用，WSL Zotero 的
`httpServer.port` 已设 23130（prefs.js）；② WSLg 窗口随 wsl.exe 会话生死——GUI 进程必须做后台任务的**前台**才能存活；
③ Zotero headless 启动后 ~40s 才完成首启初始化（网络经 Windows 侧 v2rayN 代理 127.0.0.1:10809），别提前判死；
④ 测试后已恢复 prefs（dshMode 移除=auto），测试条目全部自建自删。
- dsh 引擎 node 要求 ≥24.9；npm 11 全局装会拦 postinstall（koffi/node-pty/protobufjs 警告），dsh CLI 实测不受影响。
