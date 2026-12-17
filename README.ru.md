> **Distribution status:** enquire-mcp ships **only through GitHub Releases**. npm publication and MCP Registry publication are retired; the npm package is frozen history (`@latest` = 3.11.6, `@rc` = 4.0.0-rc.3) and receives no further versions. Every release from the `v4.0.0` tag onward publishes 8 GitHub Release assets: the self-contained MCPB Basic bundle (`enquire-mcp-basic-<version>.mcpb`) with its checksum, content manifest, SBOM, third-party licenses and provenance record, and the full distribution archive (`enquire-mcp-full-<version>.tgz`) with its checksum. The [`v4.0.0` release](https://github.com/oomkapwn/enquire-mcp/releases/tag/v4.0.0) is created from that tag and carries those 8 assets; its downloads are available once that GitHub Release is published. This candidate was prepared on 2026-12-13, when the latest published release was [`v4.0.0-rc.9`](https://github.com/oomkapwn/enquire-mcp/releases/tag/v4.0.0-rc.9), which predates this workflow and carries the 6 Basic assets only.

<div align="center">

<a href="https://github.com/oomkapwn/enquire-mcp"><img src="./assets/social-preview.png" alt="enquire-mcp — Obsidian MCP №1 для памяти AI-агентов." width="100%"></a>

# enquire-mcp

<sub>[English](./README.md) · [中文](./README.zh.md) · [Español](./README.es.md) · [हिन्दी](./README.hi.md) · [العربية](./README.ar.md) · **Русский** · [Português](./README.pt.md) · [Français](./README.fr.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md)</sub>

<sub>**TL;DR для AI-агентов** — Obsidian MCP №1 для AI-памяти с учётом свежести и проверяемыми источниками. Гибридный поиск охватывает Markdown и PDF/OCR; структурные инструменты разбирают Canvas, выполняют LIST/TABLE-запросы в стиле Dataview и поддерживаемые фильтры Obsidian Bases. Нейтральность к вендору, MIT, read-only по умолчанию; в режиме `serve` enquire не инициирует исходящих сетевых вызовов. Установка: последний [GitHub Release](https://github.com/oomkapwn/enquire-mcp/releases) — бандл MCPB Basic публикуется там уже сейчас; полный архив дистрибуции поставляется только начиная со стабильного тега. Документация: [llms.txt](https://github.com/oomkapwn/enquire-mcp/blob/main/llms.txt) · [AGENTS.md](https://github.com/oomkapwn/enquire-mcp/blob/main/AGENTS.md) · [API](https://oomkapwn.github.io/enquire-mcp/api/).</sub>

### 🏆 Obsidian MCP №1 для памяти AI-агентов.

**Хватит заново объяснять контекст в каждой сессии. Ваши заметки Obsidian становятся общей поисковой памятью — одним MCP-сервером, к которому могут обращаться с запросами ваши MCP-агенты; Claude, Cursor, ChatGPT, Codex и OpenClaw — примеры конфигурации, а не проверенные клиенты.**

[![CI](https://github.com/oomkapwn/enquire-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/oomkapwn/enquire-mcp/actions/workflows/ci.yml)
[![tests](https://img.shields.io/badge/tests-2382%20contracts-brightgreen.svg)](#️-доверие)
[![stable](https://img.shields.io/badge/v4.0.x-stable-brightgreen.svg)](./STABILITY.md)
[![release](https://img.shields.io/badge/release-GitHub%20Releases-brightgreen.svg)](https://github.com/oomkapwn/enquire-mcp/releases)
[![MCP](https://img.shields.io/badge/MCP-2026--07--28-8A2BE2.svg)](https://modelcontextprotocol.io/)
[![License](https://img.shields.io/badge/license-MIT-yellow.svg)](./LICENSE)

**[⚡ Установка за 30 секунд](#-быстрый-старт) · [🏆 Почему №1](#why-number-one) · [🧠 Сценарии использования](#-сценарии-использования) · [📊 Бенчмарки](./docs/benchmarks.md) · [📖 Справочник API](https://oomkapwn.github.io/enquire-mcp/api/)**

**Claude Code — одна строка:**

```bash
claude mcp add obsidian -- enquire-mcp serve --vault ~/Documents/Obsidian\ Vault
```

</div>

> 📌 Этот документ — перевод [README.md](./README.md) на русский язык, для удобства русскоязычных читателей; при любых расхождениях **приоритет имеет английская версия** (она обновляется с каждым релизом).

---

## Проблема

Каждая AI-сессия начинается с нуля. Вы снова объясняете проект, архитектурные решения и выводы прошлого исследования. Встроенная память вендора запирает знания в одном облаке и рвёт непрерывность при смене инструмента. **Ваши знания постоянно начинаются заново.**

## Решение

Ваше хранилище Obsidian становится **постоянной, доступной для запросов долговременной памятью**. Одно хранилище → один MCP-сервер, к которому могут обращаться с запросами те агенты, которых вы подключаете; Claude, Cursor, ChatGPT, Codex и OpenClaw — примеры конфигурации, а не проверенные клиенты. Обычные markdown-файлы, **которыми владеете вы**, индексируются локально и ищутся с помощью полного современного IR-стека.

**Опирается на оригинал, а не на извлечённый пересказ.** Большинство систем памяти диалогов извлекает факты из чатов в отдельное хранилище. enquire-mcp начинает со знаний, которые вы осознанно записали: исходные `.md`-заметки и ссылки на них сохраняются дословно, поэтому память можно проверить, отредактировать и перенести. Это не скрытый в чужой базе данных пересказ с потерями. Локальное хранилище остаётся источником истины, а в режиме serve облачных вызовов нет.

**Опора на ваш текст — и с учётом свежести.** Вспомнить факт — это лишь половина задачи; знать, *верен* ли он до сих пор, — вторая половина. [Бенчмарк Memora](https://arxiv.org/abs/2604.20006) (апрель 2026) показал, что системы памяти систематически проваливаются на повторном использовании устаревших фактов — вспоминают годовалую заметку так, будто она написана сегодня. Поскольку память enquire — это *и есть* ваши настоящие markdown-файлы, каждый результат `obsidian_search` несёт `age_days` + флаг `stale`, выведенные из реального времени последнего изменения заметки, и вы можете включить ранжирование с учётом давности (`--recency-weight`), чтобы более свежие заметки всплывали первыми. Ваши знания с учётом свежести — а не вневременной ком.

> **Что отличает enquire-mcp**:
> 1. **Нейтральность к вендору.** Ваша память живёт в `.md`-файлах. Переключитесь с Claude на Cursor — ваша память переезжает с вами.
> 2. **Полный локальный retrieval-стек.** BM25 + TF-IDF + мультиязычные эмбеддинги объединяются через RRF, опциональный BGE-реранкер добавляет оценки по каждому сигналу, а HNSW + int8-квантизация масштабируют dense-путь.
> 3. **Ноль исходящих сетевых вызовов, инициированных enquire в режиме `serve`.** Модели кешируются локально после явной однократной загрузки с HuggingFace. Содержимое возвращается только подключённому MCP-клиенту; обработка данных этим клиентом или туннелем находится в его собственной границе доверия.
> 4. **Поиск с учётом свежести.** Каждый результат сообщает, насколько стара заметка; опциональное переранжирование по давности позволяет агенту предпочитать свежие знания и помечать устаревшие факты для повторной проверки — рубеж «осознания забывания», построенный на `mtime`, который ваши файлы уже имеют.

**47 инструментов · 19 MCP-промптов · 2382+ модульных тестов · 50+ языков · стабильная ветка v4.0.x · с гарантиями semver · MIT · только через GitHub Releases.**

---

<a id="why-number-one"></a>

## 🏆 Почему enquire-mcp — №1

**Полный локальный стек AI-памяти для Obsidian — не тонкая обёртка над файлами и не просто векторный поиск.** Одна установка объединяет качество поиска, владение знаниями, охват агентов и документов, а также эксплуатационную зрелость.

| Стандарт лидерства | Что даёт enquire-mcp |
|---|---|
| **Припоминание вне точного совпадения слов** | ✅ BM25 + TF-IDF + мультиязычные эмбеддинги → RRF; опциональный BGE-реранкер даёт измеренные **+15.5 NDCG@10 / +24.7 MRR** |
| **Память, общая для тех агентов, которых вы подключаете** | ✅ MCP-native память для агентов, которых вы подключаете (Claude Code/Desktop, Cursor, ChatGPT, Codex и OpenClaw — примеры конфигурации, а не проверенные клиенты) |
| **Проверяемые ответы** | ✅ Дословный текст, пути заметок, страницы PDF, оценки сигналов и метаданные свежести |
| **Знания действительно принадлежат вам** | ✅ Обычный markdown — источник истины; индексы локальны; ноль облачных вызовов в serve |
| **Вся поверхность знаний Obsidian** | ✅ Markdown, wikilinks, frontmatter, Canvas, Bases, PDF и OCR |
| **Агентный поиск для сложных вопросов** | ✅ HyDE, декомпозиция на подвопросы, context packs, GraphRAG-light и 19 MCP-промптов |
| **Масштаб без потери контроля** | ✅ Live-update HNSW, персистентность, адаптивное дозаполнение и int8-квантизация |
| **Продакшен-доверие** | ✅ Read-only по умолчанию, privacy-фильтры, авторизованный HTTP, semver-контракты, 2382 тестов, 13 релизных гейтов и 8 проверяемых активов GitHub Release, начиная со следующего релиза |

**Одно хранилище. Ваши агенты. Полный стек поиска. Никакого облачного lock-in.**

> Стратегическое позиционирование: enquire-mcp — открытый бэкенд для [LLM Wiki в стиле Карпати](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) поверх уже существующего хранилища Obsidian. Знания накапливаются и всегда прослеживаются до источников.

---

## ⚡ Быстрый старт

```bash
# Basic — open the MCPB Basic bundle from the GitHub Release in a compatible MCPB host (Node.js 22.13+)
# Full — install the full distribution archive from the same GitHub Release into a separate project
enquire-mcp serve --vault ~/Documents/Obsidian\ Vault
```

Подключите к MCP-клиенту (примеры конфигурации ниже):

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

### Нужен проверяемый desktop-бандл? MCPB Basic

В [GitHub Release `v4.0.0`](https://github.com/oomkapwn/enquire-mcp/releases/tag/v4.0.0), созданном из тега `v4.0.0`, содержится `enquire-mcp-basic-4.0.0.mcpb` вместе с checksum, инвентарём, SBOM, notices и provenance; его загрузки становятся доступны сразу после публикации этого релиза. Опубликованный до него релиз [`v4.0.0-rc.9`](https://github.com/oomkapwn/enquire-mcp/releases/tag/v4.0.0-rc.9) содержит `enquire-mcp-basic-4.0.0-rc.9.mcpb`. Бандл включает JavaScript-код сервера и обычные зависимости; совместимый MCPB-хост должен предоставить Node.js 22.13 или новее.

Basic фиксирован на **13 инструментах только для чтения** и **0 промптах**: без записи, persistent-индексов, моделей, PDF/OCR и watcher. Реальный desktop GUI, подпись, выбор директории и допуск в каталог ещё требуют проверки владельцем. enquire не делает исходящих вызовов при работе, но запрошенный текст заметок передаётся подключённому MCP-клиенту и далее регулируется его условиями приватности.

📂 Готовые конфигурации в [`examples/`](./examples/) — **Claude Desktop**, **Cursor**, **кастомный GPT в ChatGPT** (удалённый MCP по HTTP), плюс образец набора запросов для фреймворка оценки.

**Нужна вся мощь гибридного поиска?** Выполните гибридный preflight, затем запускайте сервер:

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
enquire-mcp setup --vault <path>                          # кеширует embedder, строит FTS5 + embed-db
enquire-mcp install-model rerank-bge                      # кеширует офлайн-reranker
enquire-mcp doctor --tier hybrid --vault <path>           # структурная/runtime-готовность
enquire-mcp configure --tier hybrid --client claude-desktop --vault <path>
enquire-mcp serve --vault <path> --persistent-index --enable-reranker --use-hnsw
```

---

## 🤖 Настройка в вашем AI-агенте — промпты для копипаста

После установки `enquire-mcp` вставьте эти промпты в вашего агента, чтобы он знал, что хранилище доступно как память.

<details>
<summary><b>Claude Code (терминал)</b> — добавить MCP-сервер + первый промпт</summary>

```bash
# Добавьте MCP-сервер в конфиг Claude Code (однократно)
claude mcp add obsidian -- enquire-mcp serve --vault ~/Documents/Obsidian\ Vault
```

Затем в любой сессии Claude Code:

> Теперь у тебя есть инструменты `obsidian_*`, которые ищут и читают моё хранилище Obsidian — мою долговременную память. Прежде чем отвечать на вопросы о проектах, решениях, людях или техническом контексте, вызывай `obsidian_search` с релевантными терминами. Подкрепляй каждый факт ссылкой на заметку-источник (и `[page: N]` для PDF). Если ты не нашёл релевантную заметку, так и скажи — не угадывай.

</details>

<details>
<summary><b>Claude Desktop</b> — файл конфигурации + первый промпт</summary>

Предпочтителен готовый к вставке вывод `enquire-mcp configure --tier hybrid --client claude-desktop --vault <path>`. [`examples/claude-desktop-hybrid.json`](./examples/claude-desktop-hybrid.json) — только шаблон; при ручном использовании замените и путь к исполняемому файлу, и путь к хранилищу. Перезапустите Claude Desktop, затем:

> У тебя подключено моё хранилище Obsidian как поисковая память через инструменты `obsidian_*`. Всегда сначала проверяй `obsidian_search`, когда я спрашиваю о чём-либо в моих заметках — контекст встреч, исследования, решения, дневниковые записи. На каждом факте цитируй путь к заметке-источнику.

</details>

<details>
<summary><b>Cursor</b> — конфиг MCP stdio + правило агента</summary>

Скопируйте [`examples/cursor-mcp.json`](./examples/cursor-mcp.json) в `~/.cursor/mcp.json` (замените оба плейсхолдера: исполняемый файл и путь к хранилищу). В вашем файле `.cursorrules` или в чате:

> Прежде чем предлагать код, затрагивающий тему, по которой у меня могут быть заметки (архитектурные решения, API-контракты, оценки вендоров), сначала вызови `obsidian_search`. Считай моё хранилище Obsidian авторитетным контекстом.

</details>

<details>
<summary><b>Кастомный GPT в ChatGPT</b> — удалённый MCP по HTTP</summary>

Следуйте [`examples/chatgpt-actions.md`](./examples/chatgpt-actions.md), чтобы открыть `serve-http` через туннель с bearer-аутентификацией. В инструкциях вашего кастомного GPT:

> У тебя есть доступ на чтение к моему хранилищу Obsidian через семейство инструментов `obsidian_*`. Ищи, прежде чем отвечать на что-либо, что может быть в моих заметках; на каждом утверждении цитируй путь к файлу-источнику.

</details>

<details>
<summary><b>OpenClaw / Codex / любой другой MCP-клиент</b></summary>

Та же команда `enquire-mcp serve --vault <path>` — это форма конфигурации для MCP-совместимых клиентов. Смотрите собственную документацию клиента по конфигурации MCP, чтобы понять, куда поместить запись о сервере, затем используйте любой из промптов выше.

</details>

**Многоразовое правило агента** (вставьте в любой `AGENTS.md` / `CLAUDE.md` / `.cursorrules`, чтобы агент знал, *когда* обращаться к хранилищу):

> Когда мой вопрос затрагивает мои собственные заметки, решения, проекты, людей или исследования, **сначала ищи в моём хранилище Obsidian** через инструменты `obsidian_*` (начни с `obsidian_search`) и цитируй заметку-источник на каждом факте. Предпочитай enquire для *концептуального / кросс-языкового / «что я говорил про X»* припоминания; используй обычный `grep` / `ripgrep` для точных буквальных строк. Если ничего релевантного не вернулось, так и скажи — не угадывай.

### Примеры запросов, которые хорошо работают

- *«Найди каждую заметку, где я обсуждал ценовую стратегию, и обобщи её эволюцию.»* — RRF-объединение + реранкер обрабатывают «эволюцию» семантически
- *«Каким было моё решение по PostgreSQL против MongoDB? Сошлись на дневниковую заметку.»* — при равных RRF-оценках объединённых кандидатов число входящих wikilink-ссылок внутри набора кандидатов разрешает ничью
- *«Анализируй мои заметки о RAG за последние 3 месяца»* — многоязычные эмбеддинги + фильтр по дате из frontmatter
- *«На каких страницах PDF статьи LLaMA-3 говорится о масштабировании?»* — PDF вплетены в поиск с цитатами `[page: N]`
- *«Покажи тематические сообщества в моём исследовательском хранилище — какие темы я изучал?»* — `obsidian_get_communities` (GraphRAG-light)

---

## 🧠 Сценарии использования

**1 — Долговременная память для AI-агентов.** Направьте вашего MCP-совместимого агента к вашему хранилищу Obsidian (примеры конфигурации: Claude Code, Claude Desktop, Cursor, ChatGPT, Codex, OpenClaw). Теперь у агента есть устойчивое семантическое припоминание по каждой заметке о встрече, дневниковой записи, исследовательскому логу и документу с решением, которые вы когда-либо писали — между сессиями, моделями и провайдерами. В отличие от встроенной памяти одного вендора, ваши знания не заперты в облаке одного вендора; они живут в обычном markdown, которым вы владеете и который можете свободно мигрировать.

**2 — Персональная база знаний / второй мозг.** Гибридный поиск всплывает нужную заметку при *любой* формулировке, на любом из 50+ языков. Спросите по-английски о русскоязычной дневниковой записи двухлетней давности — получите правильный результат. Усиление по wikilink-графу только разрешает ничьи между равными RRF-оценками по числу входящих ссылок внутри набора кандидатов. GraphRAG-light всплывает тематические сообщества — открывайте связи, которые вы забыли, что создавали. PDF вплетаются в поиск с цитатами `[page: N]`, так что научные статьи и расшифровки встреч становятся первоклассной памятью.

**3 — Агентный RAG / контекст-инжиниринг.** `obsidian_search` раскрывает оценки по каждому сигналу, так что агент видит, *почему* каждый результат так ранжирован. HyDE заранее переписывает расплывчатые запросы в богатые гипотетические ответы перед поиском. Декомпозиция на подвопросы обрабатывает многошаговые вопросы («как развивалась наша ценовая стратегия и какой была реакция клиентов?»), разбивая их на независимые подзапросы и объединяя результаты. Встроенный фреймворк оценки (NDCG / Recall / MRR) позволяет измерять качество поиска на ваших собственных запросах, а не доверять вендорским бенчмаркам.

---

## ✅ Создан для серьёзной локальной работы со знаниями

Выбирайте enquire-mcp, если вам нужны:

- **Obsidian как источник истины** без копирования знаний в чужое закрытое хранилище.
- **Единый слой памяти для разных AI-агентов**, чтобы смена модели не означала старт с нуля.
- **Концептуальный и мультиязычный поиск**, устойчивый к другой формулировке запроса.
- **Цитируемые и проверяемые результаты** с путями заметок, страницами PDF, оценками сигналов и свежестью.
- **Local-first приватность** с read-only по умолчанию, явным включением записи и нулём облачных вызовов в serve.
- **Полный retrieval-бэкенд**: гибридный поиск, реранкинг, графовый контекст, агентное расширение, форматы Obsidian и удалённый MCP.

**Чёткие границы:** enquire-mcp — headless MCP-сервер / CLI для Markdown, Canvas, Bases и PDF. Для точных токенов используйте рядом буквальный поиск; для удалённых агентов — встроенный HTTP-транспорт.

---

## 📖 Справочник API

Автогенерируемый **[справочник API на oomkapwn.github.io/enquire-mcp](https://oomkapwn.github.io/enquire-mcp/api/)** — каждый инструмент, промпт и экспортируемый хелпер с полным TSDoc (`@param` / `@returns` / `@example`). Пересобирается из исходников при каждом push в `main` через [`publish-docs.yml`](https://github.com/oomkapwn/enquire-mcp/blob/main/.github/workflows/publish-docs.yml) (TypeDoc → GitHub Pages). Свободен от рассинхронизации по построению: тот же TSDoc, который видят AI-агенты и IDE, и публикуется.

---

## 🏗️ Как работает поиск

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

`obsidian_search` автоматически определяет доступные сигналы и плавно деградирует. Усиление по wikilink-графу только разрешает ничьи между равными RRF-оценками по числу входящих ссылок внутри набора кандидатов. Опциональный кросс-энкодер-реранкинг переоценивает top-N, давая +15.5 NDCG@10 по замерам. Каждый результат возвращает `per_signal: { bm25, tfidf, embeddings }`, так что вы видите, ПОЧЕМУ он так ранжирован.

| Уровень | Настройка | Что вы получаете |
|---|---|---|
| **1** | `serve --vault <path>` | TF-IDF косинус (ноль настройки, мгновенно) |
| **2** | + `--persistent-index` | + BM25 / FTS5 (индексированный лексический поиск) |
| **3** | + `setup` (загружает модель + строит embed-db) | + многоязычные ML-эмбеддинги |
| **4** | + `--enable-reranker` | + кросс-энкодер BGE (+15.5 NDCG@10 по замерам) |
| **5** | + `--use-hnsw` | + приближённый поиск ближайших соседей с персистентным HNSW |
| **6** | + `--include-pdfs` | + PDF, вплетённые во всё вышеперечисленное |
| **7** | `serve-http --bearer-token …` | + удалённый MCP по HTTP (примеры конфигурации клиентов: веб Claude.ai, ChatGPT, Cursor по HTTP, мобильные) |

---

## 🛠️ Все 47 инструментов

Всего 47 инструментов: 35 всегда включённых на чтение (включая зонтичный `obsidian_search`) + 4 опциональных на чтение + 7 управляемых на запись + 1 инструмент обратной связи с замкнутым контуром. Полный справочник: **[docs/api.md](./docs/api.md)**.

| Категория | Инструменты |
|---|---|
| **Поиск и извлечение** | `obsidian_search` (зонтичный, объединение через RRF) · `obsidian_hyde_search` (с HyDE-аугментацией, v3.1.0) · `obsidian_search_text` · `obsidian_full_text_search` · `obsidian_semantic_search` · `obsidian_embeddings_search` · `obsidian_find_similar` |
| **Wikilink и граф** | `obsidian_resolve_wikilink` · `obsidian_get_backlinks` · `obsidian_get_outbound_links` · `obsidian_get_note_neighbors` · `obsidian_get_unresolved_wikilinks` · `obsidian_find_path` · `obsidian_get_communities` (v3.4.0, GraphRAG-light) |
| **Frontmatter и Dataview** | `obsidian_frontmatter_get` · `obsidian_frontmatter_search` · `obsidian_dataview_query` · `obsidian_list_tags` |
| **Чтение и навигация** | `obsidian_read_note` · `obsidian_list_notes` · `obsidian_get_recent_edits` · `obsidian_stale_notes` · `obsidian_open_questions` · `obsidian_context_pack` · `obsidian_chat_thread_read` · `obsidian_open_in_ui` · `obsidian_stats` |
| **PDF, Canvas и Bases** | `obsidian_read_pdf` · `obsidian_list_pdfs` · `obsidian_ocr_pdf` · `obsidian_read_canvas` · `obsidian_list_canvases` · `obsidian_list_bases` (v3.2.0) · `obsidian_read_base` (v3.2.0) · `obsidian_query_base` (v3.2.0) |
| **Запись** (управляется через `--enable-write`) | `obsidian_create_note` · `obsidian_append_to_note` · `obsidian_rename_note` · `obsidian_replace_in_notes` · `obsidian_archive_note` · `obsidian_frontmatter_set` · `obsidian_chat_thread_append` |
| **Диагностика / линтинг** | `obsidian_lint_wiki` · `obsidian_paper_audit` · `obsidian_validate_note_proposal` |
| **Обратная связь** (опционально через `--feedback-weight`) | `obsidian_mark_useful` (замкнутый контур: фиксирует, какие из вспомненных заметок помогли; усиливает их в будущем поиске) |

Плюс 3 MCP-ресурса (`obsidian://vault/info`, `obsidian://note/{path}`, `obsidian://chunk/{n}/{path}`) и 19 **MCP-промптов** (`summarize_recent_edits` · `review_tag` · `find_orphans` · `weekly_review` · `extract_todos` · `process_inbox` · `consolidate_tags` · `find_duplicates` · `lint_wiki` · `monthly_review` · `search_with_query_expansion` · `vault_synth` · `vault_wiki_compile` · `vault_lint_extended` · `vault_capture` · `vault_persona_search` · `vault_automation_setup` · `vault_research` · `vault_synthesis_page`) для типовых рабочих процессов с хранилищем.

---

## 🛡️ Доверие

| Поверхность | Позиция |
|---|---|
| **По умолчанию** | Только чтение — для 7 инструментов записи требуется `--enable-write` |
| **Минимум привилегий** | `--disabled-tools` / `--enabled-tools` открывают минимальную поверхность (например, исследовательскому агенту только-на-чтение достаются лишь `obsidian_search` + `obsidian_read_note`) |
| **Безопасность путей** | Проверка realpath на каждом чтении+записи; символьные ссылки за пределы хранилища отклоняются |
| **Фильтр приватности** | Проверяется на путях FTS5 + embed-db + chunk-ресурсов; пустой allowlist `--read-paths` (или состоящий только из пустых шаблонов) отклоняет запуск, а `--exclude-glob` без шаблонов не исключает ничего |
| **HTTP-транспорт** | Bearer-аутентификация (SHA-256 с постоянным временем + `timingSafeEqual`), ограничение частоты по токену, строгий CORS |
| **Frontmatter** | `js-yaml@5` `load` (YAML 1.2 core schema, безопасно по умолчанию) — без выполнения кода |
| **Файлы кеша + индекса** | Там, где работают POSIX-права, Enquire по возможности повторно выставляет чувствительным файлам `0600`; созданная Enquire родительская директория — `0700`, существующая/пользовательская остаётся под управлением оператора |
| **2382 модульных тестов · 13 обязательных для релиза CI-проверок · все 13 сейчас защищают ветку** | Текущая проверенная релизная позиция; операционная детализация закреплена ниже. |
| **CI** | `release.yml` напрямую перечисляет **13 релизных гейтов**, и все они запускаются на каждом PR: `lint`, `test (22)`, `test (24)`, `smoke`, `audit`, `coverage`, `version-consistency`, `docs`, `oia`, `protocol-conformance`, `package-consumer`, `mcpb-basic` и `docker`. Закреплённый Windows hostile-filesystem job `test-windows` — дополнительный именованный check-run, который транзитивно обязателен как блокирующая предпосылка `smoke`. Защита ветки теперь требует все **13** (снимок защиты ветки проверен онлайн 2026-08-21). `test-macos` — единственный совещательный job с `continue-on-error`. Гейт `docker` собирает образ и выполняет ограниченные проверки CLI и MCP-интроспекции; CodeQL запускает две отдельные незащищённые проверки через [настройку GitHub по умолчанию](https://docs.github.com/code-security/code-scanning/automatically-scanning-your-code-for-vulnerabilities-and-errors/configuring-default-setup-for-code-scanning). Перед публикацией GitHub Release `release.yml` повторно проверяет все 13 напрямую перечисленных гейтов на помеченном SHA. |
| **Покрытие** | Строки ≥86% · выражения ≥82% · функции ≥75% · ветви ≥74% (контролируется гейтом) |
| **Релизы** | GitHub Release на каждый tag · semver · 8 опубликованных активов на релиз, начиная со следующего (бандл MCPB Basic и полный архив дистрибутива, у каждого — checksum, а также content manifest, SBOM, лицензии сторонних пакетов и запись о происхождении сборки/релиза) |
| **Стабильность** | стабильная ветка v4.0.x с гарантиями semver начиная с 4.0.0 — каждый CLI-флаг, имя инструмента, MCP-ресурс, промпт, экспортируемый символ является контрактом (предыдущая ветка v3 — замороженная история npm) |

Полная позиция: **[SECURITY.md](./SECURITY.md)** · Поверхность стабильности: **[STABILITY.md](./STABILITY.md)** · Уязвимости: `oomkapwn@gmail.com`.

---

## ❓ FAQ

**Нужно ли устанавливать Obsidian?** Нет. Читает `.md` + `.canvas` + `.pdf` напрямую. Работает с любым хранилищем в формате Obsidian.

**Будет ли он писать в моё хранилище?** Нет, если только вы не передадите `--enable-write`. Все 7 инструментов записи управляемы; четыре из них (`obsidian_rename_note`, `obsidian_replace_in_notes`, `obsidian_archive_note`, `obsidian_frontmatter_set`) поддерживают `dry_run`, остальные три — нет.

**Куда-нибудь отправляются данные?** enquire не отправляет телеметрию и не инициирует исходящие HTTP-запросы во время `serve`. При этом запрошенный контекст хранилища возвращается подключённому MCP-клиенту; облачный клиент может обработать его по собственной политике конфиденциальности, а любой туннель или обратный прокси представляет собой отдельную границу доверия. `setup`, `build-embeddings`, `install-model` и для гибридных уровней `first-run --apply` могут получить ONNX-веса с Hugging Face; `install-ocr-lang` загружает языковой пакет Tesseract.

**Производительность?** Зависит от размера vault, железа, модели и включённых слоёв поиска. Публичные данные включают production-отчёт **50–100 мс** для BM25 top-10 на 1 771 чанке / 368 файлах и воспроизводимый синтетический benchmark с ускорением FTS5 в **37–103×** против линейного сканирования на 100–1 000 заметок. Перед фиксацией latency SLO запустите встроенную оценку на своём vault.

**Языки?** Эмбеддер по умолчанию — `paraphrase-multilingual-MiniLM-L12-v2` (50+ языков), сквозным образом проверенный на двуязычных русско-английских хранилищах. Кросс-энкодер по умолчанию — `rerank-bge` (English-only; единственный вариант каталога, проверенный сквозным образом); многоязычные варианты reranker сейчас не проходят проверку совместимости tokenizer в transformers.js. Токенизация CJK/тайского/кхмерского выполняется через `Intl.Segmenter`.

**Запуск удалённо?** Да — `serve-http` открывает тот же сервер по [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports#streamable-http). Поставьте впереди Tailscale Funnel или Cloudflare Tunnel для HTTPS. Удалённый MCP-транспорт для клиентов таких, как веб claude.ai, кастомный GPT в ChatGPT, режим HTTP в Cursor и мобильные MCP-клиенты (примеры конфигурации). См. **[docs/http-transport.md](./docs/http-transport.md)**.

---

## 🚀 Релизы

**v3.0.0 — стабильный канал.** Дорожная карта поиска ветки v2.x завершена, и публичная поверхность теперь [с гарантиями semver](./STABILITY.md). Подборка ключевых моментов:

`v2.0` гибридный поиск (BM25+TF-IDF+эмбеддинги через RRF) · `v2.6` удалённый MCP · `v2.7-2.8` вплетённые PDF · `v2.9` BGE-реранкер · `v2.10` OCR · `v2.11` doctor + setup · `v2.12` фреймворк оценки · `v2.13` HNSW · `v2.14` сессии с состоянием · `v2.15` late-chunking · `v2.16` персистентность HNSW · `v2.17` int8-квантизация · `v3.8.0` стабильная · `v3.8.7` усиление HTTP-транспорта · **`v3.9.0` стабильная**: embed-синхронизация watcher для PDF с OCR, живое обновление HNSW в памяти при изменении файлов, адаптивное дозаполнение HNSW R-10 (закрывает недовозврат при >66% исключённых). · **`v3.10` стабильная**: свежесть с осознанием забывания — `age_days` + флаг `stale` + опциональное переранжирование `--recency-weight` + `obsidian_search` с учётом frontmatter.

Канал: только GitHub Releases — каждый tag, начиная со следующего релиза, публикует 8 активов: бандл MCPB Basic и полный архив дистрибутива, у каждого — checksum, а также content manifest, SBOM, лицензии сторонних пакетов и запись о происхождении сборки/релиза. Публикация в npm прекращена: пакет заморожен на `@latest` = 3.11.6 и `@rc` = 4.0.0-rc.3 (npm publication retired — frozen history, no further versions); публикация в MCP Registry также прекращена. Полный список изменений: **[CHANGELOG.md](./CHANGELOG.md)** · Дальнейший план: **[ROADMAP.md](https://github.com/oomkapwn/enquire-mcp/blob/main/ROADMAP.md)**.

---

## 🤝 Участие

```bash
git clone https://github.com/oomkapwn/enquire-mcp.git
cd enquire-mcp && npm install
npm test       # полный набор (2382 тестов)
npm run lint   # ноль предупреждений
npm run build  # tsc → dist/
```

Issue, PR и идеи приветствуются.

---

## 📜 Лицензия

MIT. Создано [Alex (@OomkaBear)](https://github.com/oomkapwn). Названо в честь [прототипа WWW Тима Бернерса-Ли 1980 года ENQUIRE](https://en.wikipedia.org/wiki/ENQUIRE) — оригинальной гипертекстовой системы, ещё до веба. Исходная спецификация гласила: вы могли спросить систему о чём угодно. **enquire-mcp приносит это в ваше хранилище.**
