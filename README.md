# dsh-in-zotero

把 [DeepSeek Harness（dsh）](https://www.deepseek.com/harness/) 装进 [Zotero](https://www.zotero.org/)：在 Zotero 里直接使用 dsh 的原生会话界面、按文献绑定的阅读助手、划词流式翻译，以及「AI 重新获取元数据」；反向也成立——把你自己的 dsh 桌面版 / dsh web 变成能直接操作 Zotero 文库的文献助手（「标准 dsh 连接」，两侧任装其一、另一侧自动补齐）。所有文库改动都通过 Zotero 自己的接口完成，绝不直接读写 `zotero.sqlite`。

[![Latest Release](https://img.shields.io/github/v/release/Masterchiefm/dsh-in-zotero)](https://github.com/Masterchiefm/dsh-in-zotero/releases/latest)
[![Build](https://github.com/Masterchiefm/dsh-in-zotero/actions/workflows/release.yml/badge.svg)](https://github.com/Masterchiefm/dsh-in-zotero/actions/workflows/release.yml)

## 下载安装

本插件两侧——**Zotero 端插件**（.xpi）与 **dsh 端连接件**（dsh-in-zotero，即 zotero_* 工具集）——任装其一即可用起来，另一侧可自动补齐：先装 Zotero 端的话，设置里一个开关就把 dsh 端装进你自己的 dsh；先装 dsh 端的话，它检测到 Zotero 没装插件时会自动下载安装。

### 方式一（推荐）：先装 Zotero 插件

1. 按下方「手动安装」装上 Zotero 插件（或直接用方式二让 dsh 的 AI 代劳）
2. 想让你平时自己用的 **dsh 桌面版 / dsh web** 也拥有全部文献工具：Zotero 设置 → dsh-in-zotero → **「标准 dsh 连接」**里选目标（默认 **dsh 桌面版**，可切换为 dsh web，两个都装就装完一个再切目标装另一个）点**「安装」**——插件把 dsh 端连接件装进对应 profile（dsh 桌面版正在运行时**热加载即时生效**；`dsh web` 重启后生效；已装的连接件随本插件升级自动同步）
3. 不装也完全不影响 Zotero 内嵌的 DSH 会话窗、划词翻译等功能；只想用「标准 dsh 连接」时，Zotero 端也无需配置任何 dsh 来源（不弹窗、不启动 sidecar）

### 方式二：dsh 优先，让 dsh 的 AI 替你把两边都装好

在 dsh（桌面版或 npm 版）里新建对话，粘贴下面这段提示词，agent 会自行完成两侧的下载与安装（下载一律**镜像优先**：gh-proxy.com → ghfast.top → ghproxy.net → GitHub，直连只作最后兜底；仍不行再克隆源码构建）：

   ```text
   请全程自动为我安装 Zotero 插件 dsh-in-zotero，并把它配套的 dsh 连接插件装进我的 dsh，不要把安装步骤留给我：
   1) 克隆 https://github.com/Masterchiefm/dsh-in-zotero（GitHub 直连失败或太慢时，在地址前拼
      https://gh-proxy.com/ 或 https://ghfast.top/ 前缀重试）。
   2) 把仓库里的 dsh-plugin 文件夹整体复制为我的 dsh profile 下的 node_modules\dsh-in-zotero（profile 取
      %USERPROFILE%\.dsh\profiles\desktop 或 ...\web 中已存在的一个），并在该 profile 的 package.json 的
      dsh.profile.bundles 数组末尾加入 "dsh-in-zotero"（保持文件其他内容不变）。
   3) 装 Zotero 端：运行本插件自带的安装器（它负责下载最新 xpi、把记录写进 profile 的 extensions.json、并校验连通）：
      - 先让 Zotero 完全退出（它的 add-on 数据库只在启动时读取）
      - `node "<你 dsh profile 里 node_modules/dsh-in-zotero/scripts/install-to-zotero.mjs>" --download`
      - 启动 Zotero，等 20 秒后跑同一条命令加 `--check` 看 registered/bridge 两行
   4) 下载与镜像顺序（国内网络**镜像优先**，别死磕 GitHub 直连）：gh-proxy.com → ghfast.top → ghproxy.net → github.com；
      安装器内部已按此顺序重试，下载脚本/仓库时也请用同样顺序把前缀拼在完整 URL 前。
   5) 验证成功的唯一判据：`--check` 显示 `bridge connected`（或带令牌 POST http://127.0.0.1:23119/dsh-bridge/ping 返回
      200 {"ok":true}）。注意 <profile>/dsh-in-zotero/bridge-token 存在**不代表**插件已加载——陈旧令牌会骗人。
   6) 千万不要只把 xpi 拷进 <profile>/extensions/ 就重启 Zotero：Zotero 10 不会扫描该目录，插件根本不会加载。
   注意：全程不要读写 zotero.sqlite。
   ```

装好后（dsh 桌面版热加载即时生效；`dsh web` 重启后生效），你的 dsh 对话会**自动连接正在运行的 Zotero**；Zotero 没开时它会提醒你打开，Zotero 端插件缺失时它会按内置手册自动补装——全部 zotero_* 工具开箱可用，详见下方「标准 dsh 连接」。

### 手动安装（Zotero 端）

本插件已收录于 [Zotero 中文社区插件商店](https://zotero-chinese.com/plugins/)（搜索「dsh-in-zotero」即可获取下载链接）；也可按下列步骤手动安装：

1. 到 [**Releases**](https://github.com/Masterchiefm/dsh-in-zotero/releases/latest) 下载最新的 `dsh-in-zotero-x.y.z.xpi`
   （国内直连 GitHub 慢时，可用任意 GitHub 加速镜像前缀拼接下载地址）
2. 打开 Zotero → 工具 → 插件 → 右上角齿轮 → **Install Plugin From File…** → 选中下载的 `.xpi`
3. 重启 Zotero

> **为什么不能只把 xpi 丢进 `<profile>/extensions/`（0.1.33 起）**：Zotero 10 的插件管理器不再扫描该目录，只拷文件不会生成 `extensions.json` 记录，插件永远不加载、`/dsh-bridge/*` 一直 404——而已存在的 `bridge-token` 文件会让这件事看起来像「快成功了」。命令行安装请用下面这个安装器，它把记录一并写好。

### 命令行安装（agent / 自动化用）

插件自带零依赖安装器 `dsh-plugin/scripts/install-to-zotero.mjs`（随 npm 包与 xpi 一起分发）：

```bash
# 1) 让 Zotero 完全退出（extensions.json 只在启动时读取）
# 2) 下载最新 xpi + 写 extensions.json 记录 + 打印下一步
node dsh-plugin/scripts/install-to-zotero.mjs --download
# 3) 启动 Zotero，等 20 秒，验证
node dsh-plugin/scripts/install-to-zotero.mjs --check
```

- 退出码：`0` 成功 / `2` Zotero 还在运行（先退出）/ `3` `--check` 发现没装好 / `1` 出错
- 下载顺序**镜像优先**：`gh-proxy.com` → `ghfast.top` → `ghproxy.net` → `github.com`；版本号先问 GitHub API，被墙就回退读 `update.json`
- `--check` 会同时报 profile、`extensions.json` 里的版本、桥接探测结果，以及「token 文件在不在」——后者只是诊断信息，**不是**安装成功的证据

**运行要求**：

- Zotero 7 及以上（在 Zotero 10 上开发测试）
- dsh 桌面版（推荐，自动检测）**或** Node.js ≥ 24.9（无桌面版时用内置运行时自动 npm 安装）——**只用「标准 dsh 连接」时无需此项**：Zotero 端插件只做桥接，不启动任何 sidecar
- Zotero 本地 HTTP 服务器处于开启状态（默认开启；dsh 的工具回调依赖它。插件启动时会自动检测，发现被关闭会弹窗一键启用，无需重启）。注意：**Zotero 8+** 设置 → 高级里的「允许此计算机上的其他应用程序与 Zotero 通讯」复选框实际只控制本地 API（`/api/` 路由），与本插件无关——真正决定服务器开关的是 `extensions.zotero.httpServer.enabled`（无界面入口，默认 true）；Zotero 7 的同名复选框才是服务器总开关
- 已在 dsh 中配置过模型（`~/.dsh/.credentials.yaml`），否则翻译与 AI 功能无法工作（会话窗口本身可用）

## 功能与截图

以下截图均为实机操作（演示文献：Zetsche et al., *Cell* 2015 —— Cpf1/Cas12a 里程碑论文，含真实模型调用与真实写回）。

### DSH 悬浮对话窗

**入口**：文献列表工具栏（「新建条目 / 通过标识符添加条目 / …」按钮组的最后）。

点击弹出**悬浮窗**形态的 dsh 原生对话界面：窗口可拖动/缩放/收起（收起成一条后，原按钮变为向下箭头，点击即展开），窄宽度下 dsh 的会话列表自动折叠（页内抽屉可展开）。每次打开都新建并绑定一个 dsh 会话；dsh 只在首次点击时整页加载一次，之后常驻（sidecar 与页面都保活，重复点击秒开、无 loading 闪屏）。

会话界面有**三种宿主**，随时一键切换、会话不中断（顶栏按钮）：

- **悬浮窗**（默认）——浮在文库上方，可拖动/缩放/收起；
- **完整标签页**——占据整个 Zotero 标签区；
- **右侧详情栏**——嵌进条目详情栏的自定义栏目，读 PDF 时对话就在文献右侧；随激活标签页自动跟随（文库页选中条目、阅读页读文献，会话界面就出现在那一侧，并自动滚动到栏目位置）。文库页没有选中条目也能停靠（聊天暂占详情栏区域，选中条目后无缝让位给条目详情）。

回答生成时不再一路自动滚到底：新回答开始后视图只滚动到**让回答第一行留在视野里**，回答变长后第一行固定在顶部、新内容从下方流出。滚动滚轮或拖动滚动条、点「回到底部」/轮次导航、在输入框发送下一条消息，都会立刻交还 dsh 原生的跟随/回底行为。

<img src="screenshots/floating-panel.png" width="760" alt="悬浮对话窗">

### 阅读器助手

**入口**：PDF 阅读页工具栏（「外观」按钮左边）。

同一个会话界面，但**每篇文献绑定一个会话**：再次点击回到该文献绑定的会话；在这里新建会话（顶部按钮或 dsh 自带新建）会解绑旧会话并改绑新会话。会话能看到你正在读的这篇文献——提问直接基于当前文献的上下文。下图中红圈为阅读页工具栏的唤醒按钮，输入框里是点划词弹窗「问AI」后自动填入的所选文字（红色箭头处），问题由你补全后自己发送：

<img src="screenshots/reader-assistant.png" width="760" alt="阅读器助手（每篇文献一个绑定会话，含「问AI」自动填入）">

### 文章撰写
您可以直接让dsh帮你写文章，并**带上zotero引用**

<img width="1238" height="920" alt="屏幕截图 2026-12-29 133916" src="https://github.com/user-attachments/assets/96423db7-524e-4b91-994e-7624eefeb2bd" />

<img width="1221" height="902" alt="屏幕截图 2026-12-29 134643" src="https://github.com/user-attachments/assets/4e2ddef6-eb25-4de3-856a-45c9a3f3c8e9" />



### 划词翻译「译」

**入口**：阅读器划词弹窗。

PDF 里划选文字，弹窗即出现胶囊形「译」按钮，点击流式翻译；旁边的「自动」开关打开后，划选立即流式翻译（下图为自动翻译完成的效果，译文已渲染在弹窗里）。可开启**深度思考模式**（思考内容实时流式显示，结束后自动折叠成一行，可随时展开回看）。

<img src="screenshots/translate-popup.png" width="760" alt="划选即译（自动翻译）">

译文结束后点「添加到评论」，自动在 PDF 上为所选文字落下划线批注、译文写入批注评论（点击批注即可查看引文与译文）：

<img src="screenshots/annotation.png" width="760" alt="一键添加到评论（下划线批注 + 译文）">

行尾的**「问AI」**按钮：把所选文字送进本文绑定会话的输入框（**不发送**，问题由你补全后自己发送）。

### AI 重新获取元数据

**入口**：文献列表右键菜单——「AI 重新获取元数据（DSH）」：

<img src="screenshots/refetch-chat.png" width="760" alt="右键菜单：AI 重新获取元数据（DSH）">

**每条文献一个独立的新会话**（任务历史互不污染），任务消息自带分步操作手册：首选 `zotero_identify` 一步识别权威元数据（读附件首页 → 提取 DOI/arXiv → 联网解析 → 标题比对打分），核对后经 `zotero_update` 写回全部字段（含 shortTitle / abstractNote 维护、条目类型更正），最后按固定格式汇报改动清单。右键「拖进来没识别的 PDF」同样适用——识别后新建正式条目并把原附件挂进去。

写回效果——标题、作者、期刊、卷期页、DOI、摘要、短标题全部补齐（演示前我们刻意清空了这条目的元数据，插件原样找了回来）：

<img src="screenshots/refetch-result.png" width="760" alt="元数据写回后的条目">

### 文库整理与位置感知

**入口**：任意 dsh 会话（不只助手）。

dsh 获得 21 个 `zotero_*` 工具：检索、读全文（真实路径）、改字段/作者/标签、改条目类型、归类移库、建分类、加附件、写笔记、回收站、联网元数据检索、阅读器检索/定位/标注、**列表定位高亮**（新建条目后自动在文献列表中定位并高亮给用户看）……助手还知道你此刻停在哪个分类（含父子层级全路径）：任务与当前分类相关就直接以它为目标，「入库/添加文献」未指明分类时默认归入当前分类，无关则另找——由它按你的问题自行判断。需求超出插件现有能力时，它会主动问你要不要当场为插件开发新功能。

### 标准 dsh 连接：你自己的 dsh 直接操作 Zotero（0.1.30 新增）

不必进入 Zotero 的内嵌窗口——把 dsh 端连接件 **dsh-in-zotero**（已发布为 npm 包）装进你平时用的 dsh，你自己的 dsh 对话就能：

- **自动连接正在运行的 Zotero**：免任何配置——连接件自动扫描 Zotero profile 里的桥接令牌与端口并完成握手；Zotero 没开时它会告诉你先打开
- **Zotero 端插件缺失时自动补装**：内置安装手册让 dsh 自动下载 xpi（GitHub 直连 → ghfast.top / gh-proxy.com 镜像 → 克隆源码构建逐级回退）并装进 Zotero，装好自动验证连通
- **全部 zotero_* 工具开箱可用**：检索、入库、改元数据、读 PDF、批注、定位高亮、写带引文的 Word 文档……与 Zotero 内嵌会话完全同一套工具

**三种安装方式任选**：

1. **Zotero 设置面板**（推荐）：设置 → dsh-in-zotero → 「标准 dsh 连接」选目标（默认 dsh 桌面版，可切 dsh web）点「安装」——立即生效（桌面版热加载），随本插件升级自动同步
2. **dsh 插件管理器直接装**：连接件已发布为 npm 包 [`dsh-in-zotero`](https://www.npmjs.com/package/dsh-in-zotero)，在 dsh 的插件页安装包名即可——之后由 dsh 自己管理（含升级/卸载），和 Zotero 设置面板装的完全等价
3. **命令行**：`dsh plugin --profile desktop add dsh-in-zotero`（web 实例把 desktop 换成 web）

dsh 桌面版正在运行时安装/升级**热加载即时生效**（无需重启 dsh）；`dsh web` 重启后生效。卸载在 dsh 插件管理器或 Zotero 设置面板都可以，其余 dsh 插件与配置不受影响。

### 设置：翻译模型与 dsh 来源

**入口**：Zotero 设置 → dsh-in-zotero。

划词翻译默认继承 dsh 当前使用的模型，也可从 dsh 已注册的全部模型中手动指定（点「刷新列表」加载）；dsh 来源自动检测本机 dsh 桌面版（含注册表/PATH，检测不到可手动指定安装目录）、npm 内置运行时（自动下载 @deepseek-ai/dsh，开箱即用）或连接已在运行的 dsh 实例（粘贴带 `?token=` 的完整 URL）；「在标准 dsh 上安装连接插件」把 dsh 端连接件装进/卸载出你自己的 dsh（desktop / web profile）；自动更新可在此关闭。

<img src="screenshots/settings.png" width="760" alt="设置面板">

### 自动更新

每周自动检查 GitHub Release，发现新版本自动下载安装（GitHub 直连失败时自动走 CDN 镜像），重启 Zotero 生效；也可在设置里关闭，手动从 Releases 页下载。

### WPS 文字里的 Zotero 引用（0.1.24 新增；0.1.36 起独立为专门插件）

WPS 引用功能从 0.1.36 起移入专门的 Zotero 插件 **[WPS Citation](https://github.com/Masterchiefm/wps-citation)**（仓库与本插件相邻）：它给 WPS 文字装上「zotero citation in WPS」选项卡（添加/编辑引文、参考文献列表、笔记、批注、刷新等），文档格式与 Word 版互通——个人版可用、不需要 VBA。本插件的设置面板仍保留一行指引。

**入口**：安装 WPS Citation 插件即可——插件启动时自动检测 WPS 并装好引用加载项（设置面板可看状态/卸载/重装）。dsh 对话里的 agent 也会帮用户从 [GenePad/wps-citation](https://github.com/GenePad/wps-citation) 下载安装（0.1.36 起不再有 `zotero_wps_fix` 工具）；要生成带引文的 Word 文档仍然直接用 `zotero_word_write`。

### 让 AI 直接写带引文的 Word 文档（0.1.25 新增）

dsh 对话里新增 `zotero_word_read / zotero_word_write / zotero_word_edit / zotero_word_styles` 四个工具：让 AI 生成综述、读书报告、论文初稿等 Word 文档（.docx）时，**凡是引用文库文献的位置都以 Zotero 实时引文域写入**（跟 Word/WPS 插件写出的域代码同构），文末用「参考文献列表」书目域自动汇总全部被引条目。这样的文档在 Word / WPS 里打开后可以继续用 Zotero 选项卡刷新、换样式——不是写死的假文本。既有的 Zotero 文档也可以让 AI 追加内容、改段落、刷新引文（按文库最新数据重排）。

**入口**：直接对 dsh 说，比如「把我「XX 分类」里的文献整理成一篇带引文的综述，存成 docx」「给这份文档补一节相关工作」（把文件路径告诉它）。引文条目必须真实存在于文库；脚注/尾注类引文样式暂不支持（工具会提示改用 in-text 样式）。

> 提示：若之前装过官方 Zotero 的 Word 插件（`%APPDATA%\Microsoft\Word\STARTUP\Zotero.dotm`），WPS 会兼容加载出第二个英文「Zotero」选项卡——它在 WPS 个人版里因缺少 VBA 无法工作，可在 Word 里正常使用，或从 Word 的启动项里移除。

## 快速上手

1. **配置 dsh**：装了 [dsh 桌面版](https://www.deepseek.com/harness/) 的话插件会自动检测（检测不到时在设置里手动指定安装目录）；没有桌面版就走内置运行时（首次使用自动 `npm install`，需 Node ≥ 24.9）。想让**你自己的 dsh** 也直接操作 Zotero：设置 → dsh-in-zotero → 「标准 dsh 连接」里点「安装」即可，无需配置任何来源
2. **开始对话**：点文献列表工具栏最右侧的 DSH 唤醒按钮，弹出 dsh 对话窗——像在 dsh 桌面版里一样对话，但它能直接看到你的 Zotero 文库
3. **阅读时提问**：打开一篇 PDF，工具栏「外观」左边会出现唤醒按钮——这里每篇文献有自己的专属会话
4. **划词翻译**：在 PDF 里划选文字，弹窗里点「译」（或打开「自动」开关直接流式翻译）

## 更新

- **自动**：插件每周检查一次 GitHub Release，发现新版本自动下载安装（GitHub 直连失败时自动尝试 CDN 镜像），重启 Zotero 生效。设置里可关闭。
- **手动**：从 [Releases](https://github.com/Masterchiefm/dsh-in-zotero/releases) 下载新 `.xpi` 重复安装步骤即可（设置会保留）。

---

# 开发者文档

## 架构原理

```
┌───────────────────────────── Zotero (主进程) ─────────────────────────────┐
│  dsh-in-zotero 插件                                                        │
│   • 工具栏/阅读器唤醒按钮、右键菜单、划词「译」、会话窗口标签页                  │
│   • /dsh-bridge/* 本地端点（端口 23119，令牌校验）                            │
│       —— 所有读写都用 Zotero 官方 API（saveTx / Attachments.* / …）           │
│   • 子进程管理：spawn `dsh --profile dsh-in-zotero --no-open --port 0`        │
│   • 会话窗口：REMOTE <browser> 内嵌 dsh Web UI（Zotero 拒绝在进程内           │
│     browser 加载 http），Zotero↔页面 通过同源通道通信：                        │
│       导航 = URL 键 #session=<id>；观测 = 页面每 2s POST ui.report            │
└──────────────┬──────────────────────────────────────────────────────────┘
               │ HTTP 127.0.0.1（x-dsh-in-zotero-token）
┌──────────────▼──────────────────── dsh sidecar (Node) ───────────────────┐
│  dsh web（Web UI + JSON-RPC 网关）                                          │
│   • dsh-in-zotero 插件（host 半区）                                   │
│      - zotero_* agent 工具（21 个）→ 回调 Zotero /dsh-bridge/*              │
│      - /api/zotero/rpc：会话创建/解析/列表、AI 元数据任务、ui.state            │
│      - /api/zotero/translate：NDJSON 流式翻译（用 dsh 自己的模型路由）          │
│      - /api/zotero/models：已注册模型列表（翻译模型选择）                       │
│      - Zotero 工作区会话的系统提示词引导（zoteroGuidance）                     │
│   • client 半区：hash→uiWorkspace.openSession 会话导航 + ui.report 上报      │
└──────────────────────────────────────────────────────────────────────────┘
```

- **会话/凭据共享**：默认使用用户真实的 `~/.dsh`（会话、API Key、模型选择与桌面 dsh 共享），但使用独立 profile `dsh-in-zotero`，不会与正在运行的 dsh 桌面版冲突。可用 `extensions.zotero.dsh-in-zotero.dshHome` 改成独立目录。
- **标准 dsh 连接（反向，0.1.30）**：dsh-in-zotero 也发布为 npm 包，可装进用户自己的 dsh（`~/.dsh/profiles/{desktop, web}`；dsh 插件管理器直装，或 Zotero 设置面板一键安装——安装器写 **bundles 注册行 + dependencies 条目**（后者是 dsh 插件管理器「已安装」分类的判定依据，缺了会被归进「内置插件」），桌面版带 HMR，改 `package.json` 即热加载）。此时连接方向与 sidecar 相反：**dsh 侧主动发现 Zotero**——`dsh-plugin/src/connection.js` 扫描 Zotero profile 的 `dsh-in-zotero/bridge-token` 令牌文件与 `prefs.js` 端口，`POST /dsh-bridge/ping` 握手（200=连通 / 403=令牌过期 / 404=Zotero 端插件缺失），失败自动重发现；系统提示词注入连接状态，未连通时附带「Zotero 插件自动安装手册」让 agent 自行下载安装（镜像回退）。Zotero 侧的安装器是 `zotero-plugin/content/scripts/dshInstall.js`（可选 desktop/web 目标、幂等、版本戳；Zotero 启动时自动把已注册的连接件同步到当前版本，且不会降级用户在 dsh 里自行更新的新版）。
- **不阻塞数据库**：dsh 侧的一切写操作都通过 `/dsh-bridge/*` 回到 Zotero 执行；插件从不打开 `zotero.sqlite`。
- **真实路径阅读**：`zotero_read` 返回附件的磁盘真实路径与全文文本（优先 Zotero 自己的全文缓存 `.zotero-ft-cache`，其次 Zotero 的 PDF 文本提取）。
- **会话语义**：文献列表唤醒按钮每次打开都新建会话（可下拉切换/浏览全部）；阅读器按钮为每篇文献绑定一个会话——再次点击回到绑定会话，在 dsh 里新建会话会自动改绑到新会话。

## 从源码构建

```bash
npm run install-runtime   # 把 @deepseek-ai/dsh 装进 .dsh-runtime/（也可让插件首次运行时自动安装）
npm run build             # 产出 dsh-in-zotero.xpi（零 npm 依赖，纯 Node 脚本）
```

发布流程：打 `v*` 标签推送即可，[GitHub Action](.github/workflows/release.yml) 会自动语法检查、构建 `.xpi`、发布 Release、把新版本写进根目录的 `update.json`（Zotero 原生插件更新器读取的清单），并把 dsh 端连接件 `dsh-plugin/` 发布到 npm（[`dsh-in-zotero`](https://www.npmjs.com/package/dsh-in-zotero)，npm trusted publisher / OIDC 认证，仓库内不存放 npm token——首次发布前需在 npmjs.com 手动发布一次并配置 trusted publisher，详见 workflow 注释）。三个版本号（Zotero manifest / dsh-plugin/package.json / git tag）保持一致。

## 测试

```bash
npm run check            # 全部 JS 语法检查
npm run test:sidecar     # 离线集成：sidecar 启动 / RPC / 插件路由 / 工具直调（含真实 DOI 联网检索）
npm run test:standalone  # 独立运行模式：Zotero 发现/探测/重发现 + 工具直调 + 提示词形态 + 真引擎无 env 冒烟
npm run test:dshinstall  # 标准 dsh 安装器：manifest 手术 / 模板预建 / 幂等 / 版本同步 / 卸载
node tests/word.test.mjs # docx 引擎全套（zip/XML/域/书目/偏好/DSL；相邻 WPS-Citation 仓库存在时含 html 摊平交叉校验）
node tests/sidecar-live.test.mjs     # 真模型实测（嵌入模式）：创建会话 + 元数据任务 + 翻译流
node tests/standalone-live.test.mjs  # 真模型实测（独立模式）：web profile 无 env 引导 + 元数据任务真实写回 + 会话档案解档
node tests/zotero-live.test.mjs      # 对运行中的 Zotero 实测 /dsh-bridge/* 全部端点（含 locate 定位，读写测试条目后清理）
```

`debug.*` 桥端点（token 守卫，随插件发行）可在不碰 GUI 的前提下驱动/观察实机：`debug.open / debug.state / debug.openreader / debug.reader / debug.refetch / debug.update / debug.prefs / debug.cleanup` 等，见 `zotero-plugin/content/scripts/bridge.js` 的 `OPS` 表。

## 偏好设置（Zotero 设置 → dsh-in-zotero；也可 about:config，`extensions.zotero.dsh-in-zotero.*`）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `dshMode` | `auto` | dsh 来源：`auto`（自动检测）/ `bundled`（内置运行时）/ `attach`（连接已运行实例）；旧值 `desktop`/`custom` 归一化为 `auto` |
| `dshCustomDir` | 空 | auto 模式优先使用的本机 dsh 包目录（须含 `lib/bin.js`） |
| `desktopDir` | 空 | dsh 桌面版安装目录（含 `DeepSeek Harness.exe`）——自动检测不到时手动指定 |
| `attachUrl` | 空 | attach 模式目标实例的完整 URL（含 `?token=…`） |
| `nodePath` | 自动探测 | node.exe 绝对路径 |
| `dshHome` | `%USERPROFILE%\.dsh` | dsh 主目录（会话/凭据共享；设为其他目录即完全隔离） |
| `profileName` | `dsh-in-zotero` | sidecar 使用的 dsh profile |
| `port` | `0`（自动分配） | dsh web 端口 |
| `dshPackageVersion` | `0.2.2-rc.1` | 自动安装的 @deepseek-ai/dsh 版本 |
| `npmRegistry` | npm 默认 | 安装运行时用的 registry |
| `translateEnabled` | `true` | 划词弹窗是否显示「译」 |
| `translateAuto` | `false` | 划选后自动翻译（dsh 已在运行时） |
| `translateThinking` | `false` | 翻译时是否开启思考模式（思考内容流式显示、结束自动折叠） |
| `translateModel` | 空（继承） | 翻译模型，`provider/model`；空 = 跟随 dsh 当前选择 |
| `dshInstallTarget` | `desktop` | 设置面板「标准 dsh 连接」的目标 dsh（`desktop` / `web`，仅记忆上次选择；安装/卸载按钮作用于所选目标）。已注册连接件的 profile 随本插件升级自动同步（Zotero 启动时校准版本） |
| `autoUpdate` | `true` | 每周自动检查并安装更新 |

## 仓库布局

```
.github/workflows/  → Release CI（tag → 构建 → 发布 → 维护 update.json）
zotero-plugin/      → 打包为 .xpi 的 Zotero 插件（bootstrap + chrome 脚本；dshInstall.js 负责反向安装）
dsh-plugin/         → dsh 端连接件（host: 工具/路由/提示词；client: 页面桥；connection: 独立运行时的 Zotero 反向发现）
scripts/            → 构建 / 语法检查 / 运行时安装（纯 Node，零依赖）
tests/              → mock Zotero 桥 + 离线/实机测试（sidecar / standalone / word）
AGENTS.md           → 面向 AI 代理/贡献者的实机开发指南（踩坑全集）
update.json         → Zotero 原生插件更新清单（CI 维护）
```

## 致谢

- 提示词与工具形态大量参考 [dsh-zot-library](https://github.com/GenePad/dsh-zot-library)（dsh 的 Zotero 直连文献库插件——本项目把写路径换成 Zotero 官方接口并反向嵌入进 Zotero）。
- [zotero-chinese](https://zotero-chinese.com/plugin-dev-guide/) 的插件开发指南。

## 协议

[MIT](LICENSE) © Masterchiefm
