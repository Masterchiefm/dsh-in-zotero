# dsh-in-zotero

**DeepSeek Harness × Zotero 连接件** —— 把 dsh 变成能直接操作你 Zotero 文库的文献助手。The dsh-side plugin of [dsh-in-zotero](https://github.com/Masterchiefm/dsh-in-zotero): install it in your own dsh (desktop app or `dsh web`) and every conversation gains a full set of `zotero_*` agent tools wired to your live Zotero library.

装好后在 dsh 对话里可以直接：

- **检索与阅读**：按标题/作者/标签/DOI 检索条目，读条目全文与 PDF（含按关键词定位），查看你自己的批注与笔记
- **整理文库**：新建/修改条目（字段、作者、标签、条目类型）、归类移库、建分类、挂附件、写笔记、回收站
- **AI 元数据重取**：一步识别权威元数据（读附件首页 → 提取 DOI/arXiv → Crossref/OpenAlex/arXiv/PubMed 联网解析 → 标题比对），核对后写回
- **阅读器联动**：在打开的 PDF 里检索定位并闪光标出、创建高亮/下划线批注、在文献列表中定位高亮条目
- **带引文的 Word 文档**：`zotero_word_write / read / edit` 直接生成/修改 .docx，引文以 Zotero 实时引文域写入，Word/WPS 里可继续刷新换样式
- **自动补装 Zotero 端插件**：发现你的 Zotero 没装 dsh-in-zotero 时，按内置手册自动下载安装（GitHub 直连 → 镜像 → 源码构建逐级回退）

所有文库读写都经 Zotero 自己的接口完成（绝不直接读写 `zotero.sqlite`）。

## 安装

三选一，效果完全等价：

1. **dsh 插件管理器**：插件页 → 添加插件 → 填包名 `dsh-in-zotero`
2. **命令行**：
   ```bash
   dsh plugin --profile desktop add dsh-in-zotero   # 桌面版
   dsh plugin --profile web add dsh-in-zotero       # npm 安装的 dsh web
   ```
3. **Zotero 设置面板**（反向安装）：装好 Zotero 端插件后，Zotero 设置 → dsh-in-zotero → 「标准 dsh 连接」选目标点「安装」

装好后**重启 dsh**（桌面版在插件管理器里安装通常可热加载，无需重启）。

## 使用前提

- **Zotero 正在运行**（连接件自动发现它：扫描 Zotero profile 的桥接令牌与本地端口完成握手；Zotero 没开会明确告诉你）
- **Zotero 端 dsh-in-zotero 插件**：没装的话对话里让 AI 自动装，或从 [Releases](https://github.com/Masterchiefm/dsh-in-zotero/releases/latest) 手动下载 xpi
- Zotero 的本地 HTTP 服务器处于开启状态（默认开启）
- dsh 已配置模型（`~/.dsh/.credentials.yaml`）

## 工作方式

连接方向与内嵌方案相反：不是把 dsh 塞进 Zotero，而是这个插件**主动发现并连接你正在运行的 Zotero**——`POST /dsh-bridge/ping` 握手（200 连通 / 403 令牌过期 / 404 Zotero 端插件缺失），工具调用失败自动重发现。系统提示词会注入连接状态；未连接时附带你可以让 AI 照做的安装手册。

## 相关链接

- 主仓库（Zotero 端插件、完整文档、实机截图）：[Masterchiefm/dsh-in-zotero](https://github.com/Masterchiefm/dsh-in-zotero)
- Zotero 端插件下载：[Releases](https://github.com/Masterchiefm/dsh-in-zotero/releases/latest)
- 问题反馈：[Issues](https://github.com/Masterchiefm/dsh-in-zotero/issues)

## 协议

[MIT](https://github.com/Masterchiefm/dsh-in-zotero/blob/main/LICENSE) © Masterchiefm
