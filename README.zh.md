> **Distribution status:** enquire-mcp ships **only through GitHub Releases**. npm publication and MCP Registry publication are retired; the npm package is frozen history (`@latest` = 3.11.6, `@rc` = 4.0.0-rc.3) and receives no further versions. Every release from the `v4.0.0` tag onward publishes 8 GitHub Release assets: the self-contained MCPB Basic bundle (`enquire-mcp-basic-<version>.mcpb`) with its checksum, content manifest, SBOM, third-party licenses and provenance record, and the full distribution archive (`enquire-mcp-full-<version>.tgz`) with its checksum. The [`v4.0.0` release](https://github.com/oomkapwn/enquire-mcp/releases/tag/v4.0.0) is created from that tag and carries those 8 assets; its downloads are available once that GitHub Release is published. This candidate was prepared on 2026-12-13, when the latest published release was [`v4.0.0-rc.9`](https://github.com/oomkapwn/enquire-mcp/releases/tag/v4.0.0-rc.9), which predates this workflow and carries the 6 Basic assets only.

<div align="center">

<a href="https://github.com/oomkapwn/enquire-mcp"><img src="./assets/social-preview.png" alt="enquire-mcp — 面向 AI 记忆的 #1 Obsidian MCP。" width="100%"></a>

# enquire-mcp

<sub>[English](./README.md) · **中文** · [Español](./README.es.md) · [हिन्दी](./README.hi.md) · [العربية](./README.ar.md) · [Русский](./README.ru.md) · [Português](./README.pt.md) · [Français](./README.fr.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md)</sub>

### 🏆 面向 AI 记忆的 #1 Obsidian MCP。

**别再每次会话都重新解释上下文。enquire-mcp 对 Markdown 与 PDF/OCR 进行混合检索；结构化工具解析 Canvas，执行 Dataview 风格的 LIST/TABLE 查询和受支持的 Obsidian Base 过滤器。你的知识由此成为带来源且可检索的记忆。一个仓库 → 一个你的智能体可以查询的 MCP 服务；Claude、Cursor、ChatGPT、Codex 和 OpenClaw 只是配置示例，并非经过验证的客户端。**

[![tests](https://img.shields.io/badge/tests-2373%20contracts-brightgreen.svg)](#️-信任)
[![stable](https://img.shields.io/badge/v4.0.x-stable-brightgreen.svg)](./STABILITY.md)
[![release](https://img.shields.io/badge/release-GitHub%20Releases-brightgreen.svg)](https://github.com/oomkapwn/enquire-mcp/releases)
[![MCP](https://img.shields.io/badge/MCP-2026--07--28-8A2BE2.svg)](https://modelcontextprotocol.io/)
[![License](https://img.shields.io/badge/license-MIT-yellow.svg)](./LICENSE)

**[⚡ 30 秒安装](#-快速开始) · [🏆 为什么是 #1](#why-number-one) · [🧠 应用场景](#-应用场景) · [📊 基准测试](./docs/benchmarks.md) · [📖 API 文档](https://oomkapwn.github.io/enquire-mcp/api/)**

**Claude Code —— 一行命令：**

```bash
claude mcp add obsidian -- enquire-mcp serve --vault ~/Documents/Obsidian\ Vault
```

</div>

> 📌 本文档是 [README.md](./README.md) 的中文译本，便于中文读者阅读；如有出入，**以英文版为准**（英文版随每次发布更新）。

---

## 问题

每次 AI 会话都从零开始。你一遍遍重复项目背景、设计决策和上周调研的结论。厂商内置的记忆把知识锁进单一云端，切换工具时上下文就会断裂。**你的知识总在重新开始。**

## 解决方案

让你的 Obsidian 仓库（vault）成为**持久、可查询的长期记忆**。一个仓库 → 一个你连接的智能体可以查询的 MCP 服务；Claude、Cursor、ChatGPT、Codex 和 OpenClaw 只是配置示例，并非经过验证的客户端。**归你所有**的纯 markdown 文件，本地建立索引，用完整的现代信息检索（IR）技术栈检索。

**基于原文，而非抽取摘要。** 大多数对话记忆系统会把聊天中的事实抽取到另一个存储中。enquire-mcp 从你主动写下的知识出发：保留原始 `.md` 内容和引用，让每次召回都可审计、可编辑、可迁移，而不是藏在别人数据库里的有损改写。一个本地优先仓库始终是唯一事实来源；serve 期间零云端调用。

**扎根——且具备时效感知。** 召回一个事实只是一半；知道它是否*仍然成立*才是另一半。[Memora 基准](https://arxiv.org/abs/2604.20006)（2026 年 4 月）表明，记忆系统普遍在"陈旧事实复用"上失败——把一年前的笔记当作今天写的来召回。因为 enquire 的记忆*就是*你真实的 markdown 文件，每条 `obsidian_search` 结果都带有从笔记最后修改时间推导出的 `age_days`（天数）与 `stale`（是否陈旧）标记，你还可开启时效加权排序（`--recency-weight`），让较新的笔记优先浮现。你的知识，具备时效感知——而非一团没有时间的混沌。

> **enquire-mcp 的与众不同之处**：
> 1. **厂商中立。** 你的记忆存在 `.md` 文件里。从 Claude 换到 Cursor——记忆随你而来。
> 2. **完整的本地检索栈。** BM25 + TF-IDF + 多语言嵌入经 RRF 融合，可选 BGE 交叉编码器重排并提供分信号得分；HNSW + int8 量化负责扩展稠密检索。
> 3. **`serve` 期间由 enquire 发起的对外网络调用为零。** q8 向量嵌入模型**在你的机器上**运行，索引的是**你**亲手写下的 markdown——正因如此，它需要一次明确的本地下载（约 118 MB），而不是云端 API 密钥。内容只返回给你连接的 MCP 客户端；该客户端或隧道如何处理数据属于其自身的信任边界（[已强制执行](./SECURITY.md)，而非纸面承诺）。
> 4. **时效感知召回。** 每条结果都报告笔记有多旧；可选的时效重排让智能体优先采用新知识，并把陈旧事实标记出来等待复核——这是"遗忘感知"前沿，建立在你的文件本就拥有的 `mtime` 之上。

**47 个工具 · 19 个 MCP 提示词 · 2373+ 单元测试 · 50+ 语言 · v4.0.x 稳定版 · 语义化版本约束 · MIT · 仅通过 GitHub Releases 分发。**

---

<a id="why-number-one"></a>

## 🏆 为什么 enquire-mcp 是 #1

**面向 Obsidian 的完整本地 AI 记忆栈——不是轻量文件包装器，也不只是向量搜索。** 一次安装即可同时获得检索质量、知识所有权、智能体覆盖、文档支持和生产级运维。

| 领先标准 | enquire-mcp 提供的能力 |
|---|---|
| **超越关键词重合的召回** | ✅ BM25 + TF-IDF + 多语言嵌入 → RRF 融合；可选 BGE 重排实测提升 **+15.5 NDCG@10 / +24.7 MRR** |
| **MCP 原生记忆，由你连接的智能体共享** | ✅ 面向你连接的智能体的 MCP 原生记忆（Claude Code/Desktop、Cursor、ChatGPT、Codex、OpenClaw 只是配置示例，并非经过验证的客户端） |
| **答案可验证** | ✅ 原文、笔记路径、PDF 页码引用、分信号得分和新鲜度元数据 |
| **知识真正归你所有** | ✅ 纯 markdown 是事实来源；索引保留在本地；serve 期间零云端调用 |
| **完整的 Obsidian 知识面** | ✅ Markdown、双向链接、frontmatter、Canvas、Bases、PDF 和 OCR |
| **处理复杂问题的智能体检索** | ✅ HyDE、子问题分解、上下文包、GraphRAG-light 和 19 个 MCP 提示词 |
| **扩展性能而不放弃控制** | ✅ HNSW 实时更新、持久化、自适应补充和 int8 量化 |
| **生产级可信度** | ✅ 默认只读、隐私过滤、认证 HTTP、semver 契约、2373 项测试、13 个发布门禁、从下一个版本起 8 个可校验的 GitHub Release 资产 |

**一个仓库。你的智能体。完整检索栈。没有云端锁定。**

> 战略定位：enquire-mcp 是构建在现有 Obsidian 仓库之上的开源 [Karpathy 式 LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) 后端。知识持续积累，并始终可追溯到来源。

---

## ⚡ 快速开始

```bash
# Basic — open the MCPB Basic bundle from the GitHub Release in a compatible MCPB host (Node.js 22.13+)
# Full — install the full distribution archive from the same GitHub Release into a separate project
enquire-mcp serve --vault ~/Documents/Obsidian\ Vault
```

接入一个 MCP 客户端（下方为配置示例）：

```json
{
  "mcpServers": {
    "obsidian": {
      "command": "enquire-mcp",
      "args": ["serve", "--vault", "/path/to/vault"]
    }
  }
}
```

### 想要可审查的桌面包？MCPB Basic

[`v4.0.0` GitHub Release](https://github.com/oomkapwn/enquire-mcp/releases/tag/v4.0.0)（由 `v4.0.0` 标签创建）包含 `enquire-mcp-basic-4.0.0.mcpb`，以及校验和、清单、SBOM、许可声明和来源证明；该 release 发布后即可下载。在此之前发布的 [`v4.0.0-rc.9`](https://github.com/oomkapwn/enquire-mcp/releases/tag/v4.0.0-rc.9) 包含 `enquire-mcp-basic-4.0.0-rc.9.mcpb`。包内包含服务器 JavaScript 和普通依赖；兼容的 MCPB 主机必须提供 Node.js 22.13 或更高版本。

Basic 固定为 **13 个只读工具**和 **0 个提示词**：不含写入、持久索引、模型、PDF/OCR 或 watcher。真实桌面 GUI、签名、目录授权和目录上架仍需维护者验证。enquire 在服务期间不会主动发起外部请求，但被请求的笔记文本会进入已连接的 MCP 客户端，并受该客户端的隐私条款约束。

📂 开箱即用的配置见 [`examples/`](./examples/) —— **Claude Desktop**、**Cursor**、**ChatGPT 自定义 GPT**（通过 HTTP 的远程 MCP），以及一份评测用的示例查询集。

**想要完整的混合检索能力？** 完成混合模式预检后再启动：

```bash
mkdir enquire-mcp-full && cd enquire-mcp-full        # separate consumer project, not the unpacked archive
npm init -y
npm install /absolute/path/to/enquire-mcp-full-<version>.tgz   # archive + its registry dependencies
export PATH="$PWD/node_modules/.bin:$PATH"           # makes the `enquire-mcp` CLI resolvable in this shell
enquire-mcp --version
# recommended: preview first, then explicitly apply the same package-coherent plan
enquire-mcp first-run --tier hybrid --client claude-desktop --vault <path>
enquire-mcp first-run --tier hybrid --client claude-desktop --vault <path> --apply
# manual equivalent below: choose this instead of first-run --apply, not in addition
enquire-mcp setup --vault <path>                          # 缓存嵌入模型，构建 FTS5 + 向量库
enquire-mcp install-model rerank-bge                      # 缓存离线重排序模型
enquire-mcp doctor --tier hybrid --vault <path>           # 结构与运行时就绪检查
enquire-mcp configure --tier hybrid --client claude-desktop --vault <path>
enquire-mcp serve --vault <path> --persistent-index --enable-reranker --use-hnsw
```

---

## 🤖 在你的 AI 智能体中配置 —— 复制粘贴提示词

`enquire-mcp` 安装完成后，把下面这些提示词粘贴进你的智能体，让它知道仓库已作为记忆可用。

<details>
<summary><b>Claude Code（终端）</b> —— 添加 MCP 服务 + 首条提示词</summary>

```bash
# 把 MCP 服务添加到你的 Claude Code 配置（一次即可）
claude mcp add obsidian -- enquire-mcp serve --vault ~/Documents/Obsidian\ Vault
```

随后在任意 Claude Code 会话中：

> 你现在拥有 `obsidian_*` 工具，可以搜索并读取我的 Obsidian 仓库——我的长期记忆。在回答关于项目、决策、人物或技术上下文的问题之前，先用相关关键词调用 `obsidian_search`。每条事实都用来源笔记标注引用（PDF 用 `[page: N]`）。如果找不到相关笔记，就直说——不要猜。

</details>

<details>
<summary><b>Claude Desktop</b> —— 配置文件 + 首条提示词</summary>

建议使用 `enquire-mcp configure --tier hybrid --client claude-desktop --vault <path>` 生成的可直接粘贴配置。[`examples/claude-desktop-hybrid.json`](./examples/claude-desktop-hybrid.json) 只是模板；手动使用时必须同时替换可执行文件和仓库路径。重启 Claude Desktop，然后：

> 你已通过 `obsidian_*` 工具接好了我的 Obsidian 仓库作为可检索记忆。每当我问到笔记里的任何内容——会议上下文、调研、决策、日记条目——都先查 `obsidian_search`。每条事实都引用来源笔记路径。

</details>

<details>
<summary><b>Cursor</b> —— MCP stdio 配置 + 智能体规则</summary>

把 [`examples/cursor-mcp.json`](./examples/cursor-mcp.json) 放到 `~/.cursor/mcp.json`（替换可执行文件与仓库路径两处占位符）。在你的 `.cursorrules` 文件或聊天中：

> 在提出涉及我可能有笔记的主题（架构决策、API 契约、供应商评估）的代码之前，先调用 `obsidian_search`。把我的 Obsidian 仓库视为权威上下文。

</details>

<details>
<summary><b>ChatGPT 自定义 GPT</b> —— 通过 HTTP 的远程 MCP</summary>

按照 [`examples/chatgpt-actions.md`](./examples/chatgpt-actions.md) 通过带 bearer 鉴权的隧道暴露 `serve-http`。在你的自定义 GPT 的指令中：

> 你通过 `obsidian_*` 工具族对我的 Obsidian 仓库拥有只读访问权限。在回答任何可能在我笔记里的内容之前先搜索；每条断言都引用来源文件路径。

</details>

<details>
<summary><b>OpenClaw / Codex / 任意其他 MCP 客户端</b></summary>

同一条 `enquire-mcp serve --vault <path>` 命令就是 MCP 兼容客户端的配置形态。查阅该客户端自己的 MCP 配置文档，了解服务条目应放在哪里，然后使用上面任意一条提示词。

</details>

**可复用的智能体规则**（放进任意 `AGENTS.md` / `CLAUDE.md` / `.cursorrules`，让智能体知道*何时*该去查仓库）：

> 当我的问题涉及我自己的笔记、决策、项目、人物或调研时，**先通过 `obsidian_*` 工具搜索我的 Obsidian 仓库**（从 `obsidian_search` 开始），并对每条事实引用来源笔记。*概念性 / 跨语言 / "我关于 X 说过什么"* 类的召回优先用 enquire；精确的字面字符串用普通的 `grep` / `ripgrep`。如果没有相关结果，就直说——不要猜。

### 行之有效的示例查询

- *"找出每一篇我讨论过定价策略的笔记，总结其演变。"* —— RRF 融合 + 重排在语义上处理"演变"
- *"我关于 PostgreSQL 与 MongoDB 的决定是什么？引用日记。"* —— 当融合候选的 RRF 分数相同时，候选集内的 Wikilink 入链数用于打破平局
- *"Анализируй мои заметки о RAG за последние 3 месяца"* —— 多语言向量嵌入 + frontmatter 日期过滤
- *"LLaMA-3 论文 PDF 的哪几页讲到扩展性？"* —— PDF 融入检索并带 `[page: N]` 引用
- *"展示我研究仓库里的主题社群——我一直在探索哪些主题？"* —— `obsidian_get_communities`（GraphRAG-light）

---

## 🧠 应用场景

**1 —— 为 AI 智能体提供长期记忆。** 把你的 MCP 兼容智能体指向你的 Obsidian 仓库（配置示例：Claude Code、Claude Desktop、Cursor、ChatGPT、Codex、OpenClaw）。智能体随即拥有对你写过的每一条会议记录、日记、调研日志、决策文档的持久语义召回——跨会话、跨模型、跨厂商。与厂商内置的记忆层不同，你的知识不被锁进某家云端；它存在你拥有、可自由迁移的纯 markdown 里。

**2 —— 个人知识库 / 第二大脑。** 混合检索能为*任意*措辞、50+ 语言中的任意一种找到正确的笔记。用英文询问两年前一篇俄文日记，也能命中。Wikilink 图增强仅在 RRF 分数相同时，以候选集内的入链数打破平局。GraphRAG-light 发现主题社群——找回你早已忘记自己建立过的联系。PDF 融入检索并带 `[page: N]` 引用，让论文和会议纪要成为一等公民记忆。

**3 —— 智能体 RAG / 上下文工程。** `obsidian_search` 暴露每路信号分数，让智能体看见每条命中*为何*这样排名。HyDE 在检索前把模糊查询改写成内容丰富的假设答案。子问题分解处理多跳问题（"我们的定价策略如何演变，客户反应如何？"），将其拆成相互独立的子查询再融合结果。内置评测套件（NDCG / Recall / MRR）让你在自己的查询上度量检索质量，而非盲信厂商基准。

---

## ✅ 为严肃的本地知识工作流而生

当你需要以下能力时，选择 enquire-mcp：

- **让 Obsidian 仓库始终作为唯一事实来源**，无需把知识复制进专有存储。
- **让多个 AI 智能体共享同一记忆层**，切换模型不再从头开始。
- **概念级和多语言召回**，即使表达方式不同也能找到答案。
- **可引用、可检查的结果**，包含笔记路径、PDF 页码、信号得分和新鲜度。
- **本地优先的隐私保护**，默认只读、写入显式开启、serve 期间零云端调用。
- **完整的检索后端**，覆盖混合搜索、重排、图上下文、智能体扩展、Obsidian 丰富格式和远程 MCP。

**明确边界：** enquire-mcp 是面向 Markdown、Canvas、Bases 和 PDF 的无界面 MCP 服务 / CLI。精确 token 搜索可与专用文本搜索工具配合；远程智能体使用内置 HTTP 传输。

---

## 📖 API 文档

自动生成的 **[API 文档：oomkapwn.github.io/enquire-mcp](https://oomkapwn.github.io/enquire-mcp/api/)** —— 每个工具、提示词和导出的 helper 都带有完整 TSDoc（`@param` / `@returns` / `@example`）。每次推送到 `main` 时通过 [`publish-docs.yml`](https://github.com/oomkapwn/enquire-mcp/blob/main/.github/workflows/publish-docs.yml) 从源码重建（TypeDoc → GitHub Pages）。从构造上就杜绝漂移：AI 智能体和 IDE 看到的 TSDoc 就是被发布出来的那份。

---

## 🏗️ 检索如何工作

```mermaid
graph LR
    Q[Query] --> S[obsidian_search]
    S --> BM25[BM25 / FTS5]
    S --> TFIDF[TF-IDF cosine]
    S --> EMB[ML embeddings<br/>HNSW]
    BM25 --> RRF{RRF fusion<br/>k=60}
    TFIDF --> RRF
    EMB --> RRF
    RRF --> GB[Graph boost<br/>in-degree tie-break]
    GB --> RR[BGE cross-encoder<br/>reranker]
    RR --> R[Ranked hits<br/>per_signal observability]
```

`obsidian_search` 自动探测可用信号并优雅降级。Wikilink 图增强仅在 RRF 分数相同时，以候选集内的入链数打破平局。可选的交叉编码器重排对 top-N 重新打分，实测 +15.5 NDCG@10。每条命中都返回 `per_signal: { bm25, tfidf, embeddings }`，让你看见它*为何*这样排名。

| 层级 | 启用方式 | 你得到什么 |
|---|---|---|
| **1** | `serve --vault <path>` | TF-IDF 余弦（零配置，即时） |
| **2** | + `--persistent-index` | + BM25 / FTS5（索引化词法检索） |
| **3** | + `setup`（下载模型 + 构建向量库） | + 多语言 ML 向量嵌入 |
| **4** | + `--enable-reranker` | + BGE 交叉编码器（实测 +15.5 NDCG@10） |
| **5** | + `--use-hnsw` | + 带持久化 HNSW 的近似最近邻检索 |
| **6** | + `--include-pdfs` | + PDF 融入以上全部 |
| **7** | `serve-http --bearer-token …` | + 通过 HTTP 的远程 MCP（客户端配置示例：Claude.ai 网页、ChatGPT、Cursor HTTP、移动端） |

---

## 🛠️ 全部 47 个工具

共 47 个工具：35 个常驻读（含总入口 `obsidian_search`）+ 4 个可选读 + 7 个受控写 + 1 个闭环反馈。完整参考见 **[docs/api.md](./docs/api.md)**。

| 类别 | 工具 |
|---|---|
| **搜索与检索** | `obsidian_search`（总入口，RRF 融合）· `obsidian_hyde_search`（HyDE 增强，v3.1.0）· `obsidian_search_text` · `obsidian_full_text_search` · `obsidian_semantic_search` · `obsidian_embeddings_search` · `obsidian_find_similar` |
| **Wikilink 与图** | `obsidian_resolve_wikilink` · `obsidian_get_backlinks` · `obsidian_get_outbound_links` · `obsidian_get_note_neighbors` · `obsidian_get_unresolved_wikilinks` · `obsidian_find_path` · `obsidian_get_communities`（v3.4.0，GraphRAG-light） |
| **Frontmatter 与 Dataview** | `obsidian_frontmatter_get` · `obsidian_frontmatter_search` · `obsidian_dataview_query` · `obsidian_list_tags` |
| **读取与导航** | `obsidian_read_note` · `obsidian_list_notes` · `obsidian_get_recent_edits` · `obsidian_stale_notes` · `obsidian_open_questions` · `obsidian_context_pack` · `obsidian_chat_thread_read` · `obsidian_open_in_ui` · `obsidian_stats` |
| **PDF、Canvas 与 Bases** | `obsidian_read_pdf` · `obsidian_list_pdfs` · `obsidian_ocr_pdf` · `obsidian_read_canvas` · `obsidian_list_canvases` · `obsidian_list_bases`（v3.2.0）· `obsidian_read_base`（v3.2.0）· `obsidian_query_base`（v3.2.0） |
| **写入**（由 `--enable-write` 受控） | `obsidian_create_note` · `obsidian_append_to_note` · `obsidian_rename_note` · `obsidian_replace_in_notes` · `obsidian_archive_note` · `obsidian_frontmatter_set` · `obsidian_chat_thread_append` |
| **诊断 / lint** | `obsidian_lint_wiki` · `obsidian_paper_audit` · `obsidian_validate_note_proposal` |
| **反馈**（通过 `--feedback-weight` 可选启用） | `obsidian_mark_useful`（闭环：记录哪些被召回的笔记起了作用；在未来搜索中上调它们） |

外加 3 个 MCP 资源（`obsidian://vault/info`、`obsidian://note/{path}`、`obsidian://chunk/{n}/{path}`）和 19 个 **MCP 提示词**（`summarize_recent_edits` · `review_tag` · `find_orphans` · `weekly_review` · `extract_todos` · `process_inbox` · `consolidate_tags` · `find_duplicates` · `lint_wiki` · `monthly_review` · `search_with_query_expansion` · `vault_synth` · `vault_wiki_compile` · `vault_lint_extended` · `vault_capture` · `vault_persona_search` · `vault_automation_setup` · `vault_research` · `vault_synthesis_page`），覆盖常见的仓库工作流。

---

## 🛡️ 信任

| 维度 | 策略 |
|---|---|
| **默认** | 只读——7 个写工具需 `--enable-write` 才启用 |
| **最小权限** | `--disabled-tools` / `--enabled-tools` 可暴露最小工具面（如只读研究智能体仅获 `obsidian_search` + `obsidian_read_note`） |
| **路径安全** | 每次读写都做 realpath 校验；拒绝指向仓库外的符号链接 |
| **隐私过滤** | 在 FTS5 + 向量库 + chunk 资源路径校验；空的或仅含空白模式的 `--read-paths` 允许列表会拒绝启动，而不带任何模式的 `--exclude-glob` 不排除任何内容 |
| **HTTP 传输** | Bearer 鉴权（常量时间 SHA-256 + `timingSafeEqual`）、按 token 限流、严格 CORS |
| **Frontmatter** | `js-yaml@5` `load`（YAML 1.2 核心 schema，默认安全）——不执行代码 |
| **缓存 + 索引文件** | 在 POSIX 权限可用时，Enquire 会尽力对敏感文件重新应用 `0600`；Enquire 创建的父目录初始为 `0700`，现有/自定义父目录仍由运维方管理 |
| **2373 单元测试 · 每个 PR 13 项发布必需 CI 检查 · 当前全部 13 项受分支保护** | 当前已核验的发布态；详细运行说明如下。 |
| **CI** | `release.yml` 直接列出 **13 项发布门禁**，且每个 PR 都会运行：`lint`、`test (22)`、`test (24)`、`smoke`、`audit`、`coverage`、`version-consistency`、`docs`、`oia`、`protocol-conformance`、`package-consumer`、`mcpb-basic` 和 `docker`。固定的 Windows hostile-filesystem job `test-windows` 是一个额外的具名 check-run，并作为 `smoke` 的阻断性前置条件被间接强制。当前分支保护已强制全部 **13 项**（分支保护快照在线核验于 2026-08-21）。`test-macos` 是唯一带 `continue-on-error` 的指导性 job。`docker` 门禁会构建镜像并执行有界的 CLI 与 MCP 自省探测；CodeQL 通过 [GitHub default setup](https://docs.github.com/code-security/code-scanning/automatically-scanning-your-code-for-vulnerabilities-and-errors/configuring-default-setup-for-code-scanning) 运行两项独立且未受保护的分析。发布 GitHub Release 前，`release.yml` 会在带 tag 的 SHA 上重新核验其直接列出的全部 13 项门禁。 |
| **覆盖率** | 行 ≥86% · 语句 ≥82% · 函数 ≥75% · 分支 ≥74%（已设门禁） |
| **构建发布** | 每个 tag 发布一个 GitHub Release · 语义化版本 · 从下一个版本起，每个版本发布 8 个资产（MCPB Basic 捆绑包与完整分发归档，各自带 checksum，另有 content manifest、SBOM、第三方许可证清单和构建/发布来源记录） |
| **稳定性** | 自 4.0.0 起，v4.0.x 是受语义化版本约束的稳定版线——每个 CLI flag、工具名、MCP 资源、提示词、导出符号都是契约；v3.11 是上一条稳定版线，现已冻结为 npm 历史 |

完整安全模型见 **[SECURITY.md](./SECURITY.md)** · 稳定性边界见 **[STABILITY.md](./STABILITY.md)** · 漏洞反馈：`oomkapwn@gmail.com`。

---

## ❓ 常见问题

**需要安装 Obsidian 吗？** 不需要。直接读取 `.md` + `.canvas` + `.pdf`。可对任意 Obsidian 格式的仓库工作。

**会写入我的仓库吗？** 除非你传 `--enable-write`，否则不会。全部 7 个写工具受控；其中四个（`obsidian_rename_note`、`obsidian_replace_in_notes`、`obsidian_archive_note`、`obsidian_frontmatter_set`）支持 `dry_run`，另外三个不支持。

**会把数据发到哪里吗？** enquire 不发送遥测，也不会在 `serve` 期间主动发起对外 HTTP 请求。不过，请求的仓库上下文会返回给你连接的 MCP 客户端；云端客户端可能按其自身的隐私政策处理这些内容，任何隧道或反向代理也都是独立的信任边界。`setup`、`build-embeddings`、`install-model` 以及混合层级的 `first-run --apply` 可能从 Hugging Face 获取 ONNX 权重；`install-ocr-lang` 会下载 Tesseract 语言包。

**性能如何？** 性能取决于知识库大小、硬件、模型和启用的检索层。公开证据包括：在 1,771 个 chunk / 368 个文件上的 BM25 top-10 生产报告为 **50–100ms**，以及在 100–1,000 篇笔记上 FTS5 相对线性扫描快 **37–103 倍**的可复现实验。设定延迟 SLO 前，请在自己的知识库上运行内置评测和基准。

**支持哪些语言？** 默认嵌入模型是 `paraphrase-multilingual-MiniLM-L12-v2`（50+ 语言），已在俄文 + 英文双语仓库上完成端到端验证。默认交叉编码重排器是 `rerank-bge`（English-only；目前唯一经过端到端验证的目录别名）；多语言重排器别名目前会在 transformers.js tokenizer 兼容性检查中失败。CJK / 泰文 / 高棉文分词通过 `Intl.Segmenter`。

**能远程运行吗？** 可以——`serve-http` 通过 [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports#streamable-http) 暴露同一个服务。用 Tailscale Funnel 或 Cloudflare Tunnel 套 HTTPS。可配合 claude.ai 网页、ChatGPT 自定义 GPT、Cursor HTTP 模式、移动端 MCP 客户端等客户端的远程 MCP 传输（仅为配置示例）。见 **[docs/http-transport.md](./docs/http-transport.md)**。

---

## 🚀 发布

**v3.0.0 —— 稳定通道。** v2.x 检索路线图已完成，公开接口现已[语义化版本约束](./STABILITY.md)。精选回顾：

`v2.0` 混合检索（BM25+TF-IDF+向量嵌入经 RRF）· `v2.6` 远程 MCP · `v2.7-2.8` PDF 融入 · `v2.9` BGE 重排 · `v2.10` OCR · `v2.11` doctor + setup · `v2.12` 评测套件 · `v2.13` HNSW · `v2.14` 有状态会话 · `v2.15` late-chunking · `v2.16` HNSW 持久化 · `v2.17` int8 量化 · `v3.8.0` 稳定 · `v3.8.7` HTTP 传输加固 · **`v3.9.0` 稳定**：OCR'd PDF 监视器 embed-sync、文件变更时 HNSW 内存实时更新、R-10 自适应 HNSW refill（修复 >66% 被排除的欠返回）。· **`v3.10` 稳定**：遗忘感知的时效性——`age_days` + `stale` 标记 + 可选 `--recency-weight` 重排 + frontmatter 感知的 `obsidian_search`。

通道：仅 GitHub Releases —— 从下一个版本起，每个 tag 发布 8 个资产：MCPB Basic 捆绑包与完整分发归档，各自带 checksum，另有 content manifest、SBOM、第三方许可证清单和构建/发布来源记录。npm 发布已停止：包被冻结在 `@latest` = 3.11.6 与 `@rc` = 4.0.0-rc.3（npm publication retired — frozen history, no further versions）；MCP Registry 发布同样已停止。 完整变更日志见 **[CHANGELOG.md](./CHANGELOG.md)** · 路线图见 **[ROADMAP.md](https://github.com/oomkapwn/enquire-mcp/blob/main/ROADMAP.md)**。

---

## 🤝 参与贡献

```bash
git clone https://github.com/oomkapwn/enquire-mcp.git
cd enquire-mcp && npm install
npm test       # 完整套件（2373 个测试）
npm run lint   # 零警告
npm run build  # tsc → dist/
```

欢迎 issue、PR 与各种想法。

---

## 📜 许可证

MIT。由 [Alex (@OomkaBear)](https://github.com/oomkapwn) 打造。命名取自 [Tim Berners-Lee 1980 年的 WWW 原型](https://en.wikipedia.org/wiki/ENQUIRE)——万维网之前最早的超文本系统。它最初的设想是：你可以向系统询问任何事。**enquire-mcp 把这件事带到了你的仓库。**
