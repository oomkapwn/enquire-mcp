> **Distribution status:** enquire-mcp ships **only through GitHub Releases**. npm publication and MCP Registry publication are retired; the npm package is frozen history (`@latest` = 3.11.6, `@rc` = 4.0.0-rc.3) and receives no further versions. Every release from the `v4.0.0` tag onward publishes 8 GitHub Release assets: the self-contained MCPB Basic bundle (`enquire-mcp-basic-<version>.mcpb`) with its checksum, content manifest, SBOM, third-party licenses and provenance record, and the full distribution archive (`enquire-mcp-full-<version>.tgz`) with its checksum. The [`v4.0.0` release](https://github.com/oomkapwn/enquire-mcp/releases/tag/v4.0.0) is created from that tag and carries those 8 assets; its downloads are available once that GitHub Release is published. This candidate was prepared on 2026-12-13, when the latest published release was [`v4.0.0-rc.9`](https://github.com/oomkapwn/enquire-mcp/releases/tag/v4.0.0-rc.9), which predates this workflow and carries the 6 Basic assets only.

<div align="center">

<a href="https://github.com/oomkapwn/enquire-mcp"><img src="./assets/social-preview.png" alt="enquire-mcp — O Obsidian MCP nº 1 para memória de IA." width="100%"></a>

# enquire-mcp

<sub>[English](./README.md) · [中文](./README.zh.md) · [Español](./README.es.md) · [हिन्दी](./README.hi.md) · [العربية](./README.ar.md) · [Русский](./README.ru.md) · **Português** · [Français](./README.fr.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md)</sub>

<sub>**TL;DR para agentes de IA** — O Obsidian MCP nº 1 para memória de IA consciente da atualidade e com fontes citáveis. A busca híbrida cobre Markdown e PDF/OCR; ferramentas estruturadas analisam Canvas, executam consultas LIST/TABLE ao estilo Dataview e filtros compatíveis de Obsidian Bases. Neutro em relação a fornecedores, MIT, somente leitura por padrão; o enquire não inicia chamadas de rede de saída durante `serve`. Instalação: o mais recente [GitHub Release](https://github.com/oomkapwn/enquire-mcp/releases) — o pacote MCPB Basic já é publicado lá; o arquivo completo de distribuição só é distribuído a partir da tag estável. Docs: [llms.txt](https://github.com/oomkapwn/enquire-mcp/blob/main/llms.txt) · [AGENTS.md](https://github.com/oomkapwn/enquire-mcp/blob/main/AGENTS.md) · [API](https://oomkapwn.github.io/enquire-mcp/api/).</sub>

### 🏆 O Obsidian MCP nº 1 para memória de IA.

**Pare de reexplicar o contexto a cada sessão. Suas notas do Obsidian se tornam memória compartilhada e pesquisável para seus agentes MCP — um único servidor MCP que eles podem consultar; Claude, Cursor, ChatGPT, Codex e OpenClaw são exemplos de configuração, não clientes verificados.**

[![CI](https://github.com/oomkapwn/enquire-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/oomkapwn/enquire-mcp/actions/workflows/ci.yml)
[![tests](https://img.shields.io/badge/tests-2373%20contracts-brightgreen.svg)](#️-confiança)
[![stable](https://img.shields.io/badge/v4.0.x-stable-brightgreen.svg)](./STABILITY.md)
[![release](https://img.shields.io/badge/release-GitHub%20Releases-brightgreen.svg)](https://github.com/oomkapwn/enquire-mcp/releases)
[![MCP](https://img.shields.io/badge/MCP-2026--07--28-8A2BE2.svg)](https://modelcontextprotocol.io/)
[![License](https://img.shields.io/badge/license-MIT-yellow.svg)](./LICENSE)

**[⚡ Instalação em 30 segundos](#-início-rápido) · [🏆 Por que é nº 1](#why-number-one) · [🧠 Casos de uso](#-casos-de-uso) · [📊 Benchmarks](./docs/benchmarks.md) · [📖 Referência da API](https://oomkapwn.github.io/enquire-mcp/api/)**

**Claude Code — em uma linha:**

```bash
claude mcp add obsidian -- enquire-mcp serve --vault ~/Documents/Obsidian\ Vault
```

</div>

> 📌 Este documento é a tradução para o português (Brasil) do [README.md](./README.md), para facilitar a leitura de quem fala português; em caso de qualquer divergência, **prevalece a versão em inglês** (atualizada a cada publicação).

---

## O problema

Toda sessão de IA começa do zero. Você reexplica o projeto, as decisões de design e as conclusões da pesquisa anterior. A memória embutida de cada fornecedor prende o conhecimento a uma única nuvem e quebra a continuidade quando você troca de ferramenta. **Seu conhecimento não para de começar de novo.**

## A solução

Seu vault do Obsidian se torna **memória de longo prazo persistente e consultável**. Um vault → um único servidor MCP que os agentes que você conectar podem consultar; Claude, Cursor, ChatGPT, Codex e OpenClaw são exemplos de configuração, não clientes verificados. Arquivos markdown simples **que são seus**, indexados localmente e pesquisados com toda a pilha moderna de recuperação de informação (IR).

**Ancorado no que você escreveu, não extraído.** A maioria dos sistemas de memória conversacional extrai fatos dos chats para outro armazenamento. O enquire-mcp parte do conhecimento que você decidiu registrar: notas `.md` literais e suas citações permanecem auditáveis, editáveis e portáveis, nunca uma paráfrase com perdas escondida em um banco de dados alheio. Um vault local continua sendo a fonte da verdade, com zero chamadas à nuvem durante o serve.

**Ancorado — e consciente da atualidade.** Relembrar um fato é metade do problema; saber se ele ainda é *verdadeiro* é a outra metade. O [benchmark Memora](https://arxiv.org/abs/2604.20006) (abr. 2026) mostrou que sistemas de memória falham sistematicamente na reutilização de fatos desatualizados — relembrando uma nota de um ano atrás como se tivesse sido escrita hoje. Como a memória do enquire *são* seus arquivos markdown reais, cada resultado de `obsidian_search` carrega `age_days` + uma flag `stale` derivada da hora de última modificação ao vivo da nota, e você pode optar pelo ranqueamento ponderado por recência (`--recency-weight`) para que as notas mais recentes apareçam primeiro. Seu conhecimento, consciente da atualidade — não um bloco atemporal.

> **O que torna o enquire-mcp diferente**:
> 1. **Neutro em relação a fornecedores.** Sua memória vive em arquivos `.md`. Troque do Claude para o Cursor — sua memória vem junto.
> 2. **Pilha local de recuperação completa.** BM25 + TF-IDF + embeddings multilíngues fundidos via RRF, com reranking BGE opcional e scores por sinal; HNSW + quantização int8 escalam o caminho denso.
> 3. **Zero chamadas de rede de saída iniciadas pelo enquire durante `serve`.** Os modelos são armazenados em cache local após um download explícito e único do HuggingFace. O conteúdo só é devolvido ao cliente MCP conectado; o tratamento de dados por esse cliente ou túnel é a sua própria fronteira de confiança.
> 4. **Recuperação consciente da atualidade.** Cada resultado informa quão antiga é a nota; o reranqueamento por recência opcional permite que um agente prefira conhecimento recente e sinalize fatos desatualizados para reverificação — a fronteira consciente do esquecimento, construída sobre o `mtime` que seus arquivos já têm.

**47 ferramentas · 19 prompts MCP · 2373+ testes unitários · 50+ idiomas · v4.0.x estável · vinculado a semver · MIT · somente GitHub Releases.**

---

<a id="why-number-one"></a>

## 🏆 Por que o enquire-mcp é nº 1

**A pilha local completa de memória de IA para Obsidian — não um simples wrapper de arquivos nem apenas busca vetorial.** Uma instalação reúne qualidade de recuperação, propriedade do conhecimento, alcance entre agentes, cobertura documental e operação de nível produtivo.

| Padrão de liderança | O que o enquire-mcp entrega |
|---|---|
| **Recall além das palavras exatas** | ✅ BM25 + TF-IDF + embeddings multilíngues → fusão RRF; reranking BGE opcional acrescenta **+15.5 NDCG@10 / +24.7 MRR** medidos |
| **Uma memória compartilhada pelos agentes que você conectar** | ✅ Memória MCP nativa para os agentes que você conectar (Claude Code/Desktop, Cursor, ChatGPT, Codex e OpenClaw são exemplos de configuração, não clientes verificados) |
| **Respostas verificáveis** | ✅ Texto literal, caminhos das notas, páginas de PDF, scores por sinal e metadados de atualidade |
| **Conhecimento realmente seu** | ✅ Markdown como fonte da verdade, índices locais e zero chamadas à nuvem durante o serve |
| **Toda a superfície de conhecimento do Obsidian** | ✅ Markdown, wikilinks, frontmatter, Canvas, Bases, PDF e OCR |
| **Recuperação agêntica para perguntas difíceis** | ✅ HyDE, decomposição em subperguntas, context packs, GraphRAG-light e 19 prompts MCP |
| **Escala sem abrir mão do controle** | ✅ Atualizações HNSW ao vivo, persistência, refill adaptativo e quantização int8 |
| **Confiança de produção** | ✅ Somente leitura por padrão, filtros de privacidade, HTTP autenticado, contratos semver, 2373 testes, 13 gates de release e 8 ativos verificáveis do GitHub Release a partir do próximo release |

**Um vault. Seus agentes. A pilha completa. Sem lock-in de nuvem.**

> Posicionamento estratégico: o enquire-mcp é o backend open source para [LLM Wikis ao estilo Karpathy](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) sobre seu vault Obsidian existente. Conhecimento que se acumula e continua rastreável às fontes.

---

## ⚡ Início rápido

```bash
# Basic — open the MCPB Basic bundle from the GitHub Release in a compatible MCPB host (Node.js 22.13+)
# Full — install the full distribution archive from the same GitHub Release into a separate project
enquire-mcp serve --vault ~/Documents/Obsidian\ Vault
```

Conecte a um cliente MCP (exemplos de configuração abaixo):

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

### Um pacote desktop auditável? MCPB Basic

O [GitHub Release `v4.0.0`](https://github.com/oomkapwn/enquire-mcp/releases/tag/v4.0.0), criado a partir da tag `v4.0.0`, inclui `enquire-mcp-basic-4.0.0.mcpb` com checksum, inventário, SBOM, avisos e proveniência; seus downloads ficam disponíveis assim que esse release for publicado. O release publicado antes dele, [`v4.0.0-rc.9`](https://github.com/oomkapwn/enquire-mcp/releases/tag/v4.0.0-rc.9), inclui `enquire-mcp-basic-4.0.0-rc.9.mcpb`. O pacote inclui o JavaScript do servidor e dependências comuns; o host MCPB compatível deve fornecer Node.js 22.13 ou mais recente.

Basic fica restrito a **13 ferramentas somente leitura** e **0 prompts**: sem escrita, índices persistentes, modelos, PDF/OCR ou watcher. GUI desktop real, assinatura, aprovação de diretório e catálogo ainda exigem validação do mantenedor. enquire não inicia chamadas externas durante o serviço, mas o texto solicitado passa ao cliente MCP conectado e fica sujeito aos termos de privacidade desse cliente.

📂 Configurações prontas para uso em [`examples/`](./examples/) — **Claude Desktop**, **Cursor**, **GPT personalizado do ChatGPT** (MCP remoto sobre HTTP), além de um conjunto de consultas de exemplo para o harness de avaliação.

**Quer todo o poder híbrido?** Conclua o preflight híbrido e depois inicie o servidor:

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
enquire-mcp setup --vault <path>                          # armazena o embedder e constrói FTS5 + embed-db
enquire-mcp install-model rerank-bge                      # armazena o reranker offline
enquire-mcp doctor --tier hybrid --vault <path>           # prontidão estrutural/runtime
enquire-mcp configure --tier hybrid --client claude-desktop --vault <path>
enquire-mcp serve --vault <path> --persistent-index --enable-reranker --use-hnsw
```

---

## 🤖 Configure no seu agente de IA — prompts para copiar e colar

Depois que o `enquire-mcp` estiver instalado, cole estes prompts no seu agente para que ele saiba que o vault está disponível como memória.

<details>
<summary><b>Claude Code (terminal)</b> — adicione o servidor MCP + primeiro prompt</summary>

```bash
# Adicione o servidor MCP à sua configuração do Claude Code (uma única vez)
claude mcp add obsidian -- enquire-mcp serve --vault ~/Documents/Obsidian\ Vault
```

Depois, em qualquer sessão do Claude Code:

> Você agora tem ferramentas `obsidian_*` que buscam e leem o meu vault do Obsidian — a minha memória de longo prazo. Antes de responder perguntas sobre projetos, decisões, pessoas ou contexto técnico, chame `obsidian_search` com os termos relevantes. Cite cada fato com a nota de origem (e `[page: N]` para PDFs). Se você não encontrar uma nota relevante, diga isso — não chute.

</details>

<details>
<summary><b>Claude Desktop</b> — arquivo de configuração + primeiro prompt</summary>

Prefira a saída pronta para colar de `enquire-mcp configure --tier hybrid --client claude-desktop --vault <path>`. [`examples/claude-desktop-hybrid.json`](./examples/claude-desktop-hybrid.json) é apenas um modelo; no uso manual, substitua os caminhos do executável e do vault. Reinicie o Claude Desktop e então:

> Você tem o meu vault do Obsidian conectado como memória pesquisável via ferramentas `obsidian_*`. Sempre verifique `obsidian_search` primeiro quando eu perguntar sobre qualquer coisa nas minhas notas — contexto de reuniões, pesquisa, decisões, entradas de diário. Cite o caminho da nota de origem em cada fato.

</details>

<details>
<summary><b>Cursor</b> — configuração MCP stdio + regra do agente</summary>

Coloque o [`examples/cursor-mcp.json`](./examples/cursor-mcp.json) em `~/.cursor/mcp.json` (substitua os dois placeholders: o executável e o vault). No seu arquivo `.cursorrules` ou no chat:

> Antes de sugerir código que toque em um tópico sobre o qual eu possa ter notas (decisões de arquitetura, contratos de API, avaliações de fornecedores), chame `obsidian_search` primeiro. Trate o meu vault do Obsidian como contexto autoritativo.

</details>

<details>
<summary><b>GPT personalizado do ChatGPT</b> — MCP remoto sobre HTTP</summary>

Siga [`examples/chatgpt-actions.md`](./examples/chatgpt-actions.md) para expor `serve-http` por um túnel com autenticação por bearer. Nas instruções do seu GPT personalizado:

> Você tem acesso de leitura ao meu vault do Obsidian via a família de ferramentas `obsidian_*`. Busque antes de responder qualquer coisa que possa estar nas minhas notas; cite o caminho do arquivo de origem em cada afirmação.

</details>

<details>
<summary><b>OpenClaw / Codex / qualquer outro cliente MCP</b></summary>

O mesmo comando `enquire-mcp serve --vault <path>` é a forma de configuração para clientes compatíveis com MCP. Consulte a documentação de configuração MCP do próprio cliente para saber onde colocar a entrada do servidor e, então, use qualquer um dos prompts acima.

</details>

**Regra de agente reutilizável** (coloque em qualquer `AGENTS.md` / `CLAUDE.md` / `.cursorrules` para que o agente saiba *quando* recorrer ao vault):

> Quando minha pergunta tocar nas minhas próprias notas, decisões, projetos, pessoas ou pesquisas, **busque no meu vault do Obsidian primeiro** via as ferramentas `obsidian_*` (comece com `obsidian_search`) e cite a nota de origem em cada fato. Prefira o enquire para recall *conceitual / cross-language / "o que eu disse sobre X"*; use `grep` / `ripgrep` simples para strings literais exatas. Se nada relevante retornar, diga isso — não chute.

### Exemplos de consultas que funcionam bem

- *"Encontre toda nota em que discuti estratégia de precificação e resuma a evolução."* — a fusão RRF + reranker lida com "evolução" de forma semântica
- *"Qual foi minha decisão entre PostgreSQL e MongoDB? Cite a daily note."* — quando candidatos fundidos empatam na pontuação RRF, o grau de entrada de wikilinks no conjunto de candidatos desempata
- *"Анализируй мои заметки о RAG за последние 3 месяца"* — embeddings multilíngues + filtro de data por frontmatter
- *"Quais páginas do PDF do paper do LLaMA-3 falam sobre escala?"* — PDFs mesclados na busca com citações `[page: N]`
- *"Mostre as comunidades temáticas no meu vault de pesquisa — quais temas venho explorando?"* — `obsidian_get_communities` (GraphRAG-light)

---

## 🧠 Casos de uso

**1 — Memória de longo prazo para agentes de IA.** Aponte o seu agente compatível com MCP para o seu vault do Obsidian (exemplos de configuração: Claude Code, Claude Desktop, Cursor, ChatGPT, Codex, OpenClaw). O agente passa a ter recall semântico durável sobre cada nota de reunião, entrada de diário, registro de pesquisa e documento de decisão que você já escreveu — entre sessões, modelos e fornecedores. Diferentemente da memória embutida de um fornecedor, seu conhecimento não fica preso na nuvem de um fornecedor; ele vive em markdown simples que você possui e pode migrar livremente.

**2 — Base de conhecimento pessoal / segundo cérebro.** A recuperação híbrida faz emergir a nota certa para *qualquer* formulação, em qualquer um dos mais de 50 idiomas. Pergunte em inglês sobre uma entrada de diário em russo de 2 anos atrás e obtenha o resultado certo. O graph-boost de wikilinks apenas desempata pontuações RRF iguais usando o grau de entrada dentro do conjunto de candidatos. O GraphRAG-light faz emergir comunidades temáticas — descubra conexões que você esqueceu que fez. PDFs se mesclam na busca com citações `[page: N]`, de modo que papers de pesquisa e transcrições de reuniões se tornam memória de primeira classe.

**3 — RAG agêntico / engenharia de contexto.** O `obsidian_search` expõe pontuações por sinal, de modo que o agente vê *por que* cada resultado foi ranqueado. O HyDE pré-reescreve consultas vagas em respostas hipotéticas ricas antes da recuperação. A decomposição em sub-perguntas lida com perguntas multi-hop ("como nossa estratégia de precificação evoluiu e qual foi a reação dos clientes?") quebrando-as em sub-consultas independentes e fundindo os resultados. O harness de avaliação embutido (NDCG / Recall / MRR) permite medir a qualidade da recuperação nas suas próprias consultas, em vez de confiar em benchmarks de fornecedores.

---

## ✅ Feito para fluxos sérios de conhecimento local

Escolha o enquire-mcp quando quiser:

- **Manter o vault Obsidian como fonte da verdade**, sem copiar conhecimento para um armazenamento proprietário.
- **Compartilhar uma memória entre vários agentes de IA**, sem recomeçar ao trocar de modelo.
- **Recall conceitual e multilíngue** que resiste a mudanças de formulação.
- **Resultados citados e inspecionáveis** com caminhos, páginas PDF, sinais e atualidade.
- **Privacidade local-first** com leitura por padrão, escrita explícita e zero chamadas à nuvem durante o serve.
- **Um backend de recuperação completo** com busca híbrida, reranking, grafo, expansão agêntica, formatos Obsidian e MCP remoto.

**Escopo claro:** o enquire-mcp é um servidor MCP / CLI headless para Markdown, Canvas, Bases e PDF. Combine-o com busca literal para tokens exatos e use o transporte HTTP embutido para agentes remotos.

---

## 📖 Referência da API

**[Referência da API auto-gerada em oomkapwn.github.io/enquire-mcp](https://oomkapwn.github.io/enquire-mcp/api/)** — cada ferramenta, prompt e helper exportado com TSDoc completo (`@param` / `@returns` / `@example`). Reconstruída a partir do código a cada push para `main` via [`publish-docs.yml`](https://github.com/oomkapwn/enquire-mcp/blob/main/.github/workflows/publish-docs.yml) (TypeDoc → GitHub Pages). Sem desvio por construção: o mesmo TSDoc que agentes de IA e IDEs veem é o que é publicado.

---

## 🏗️ Como a recuperação funciona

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

O `obsidian_search` detecta automaticamente os sinais disponíveis e degrada de forma graciosa. O graph-boost de wikilinks apenas desempata pontuações RRF iguais usando o grau de entrada dentro do conjunto de candidatos. O reranking opcional por cross-encoder repontua o top-N para +15.5 NDCG@10 medido. Cada resultado retorna `per_signal: { bm25, tfidf, embeddings }` para você ver POR QUE ele foi ranqueado.

| Nível | Configuração | O que você obtém |
|---|---|---|
| **1** | `serve --vault <path>` | TF-IDF cosine (zero configuração, instantâneo) |
| **2** | + `--persistent-index` | + BM25 / FTS5 (recuperação lexical indexada) |
| **3** | + `setup` (baixa o modelo + constrói o embed-db) | + embeddings de ML multilíngues |
| **4** | + `--enable-reranker` | + cross-encoder BGE (+15.5 NDCG@10 medido) |
| **5** | + `--use-hnsw` | + vizinhos aproximados com HNSW persistente |
| **6** | + `--include-pdfs` | + PDFs mesclados em tudo o que está acima |
| **7** | `serve-http --bearer-token …` | + MCP remoto sobre HTTP (exemplos de configuração de clientes: Claude.ai web, ChatGPT, Cursor HTTP, mobile) |

---

## 🛠️ Todas as 47 ferramentas

47 ferramentas no total: 35 de leitura sempre ativas (incl. a `obsidian_search` guarda-chuva) + 4 de leitura opcionais + 7 escritas restritas + 1 de feedback em ciclo fechado. Referência completa: **[docs/api.md](./docs/api.md)**.

| Categoria | Ferramentas |
|---|---|
| **Busca e recuperação** | `obsidian_search` (guarda-chuva, fundida via RRF) · `obsidian_hyde_search` (aumentada com HyDE, v3.1.0) · `obsidian_search_text` · `obsidian_full_text_search` · `obsidian_semantic_search` · `obsidian_embeddings_search` · `obsidian_find_similar` |
| **Wikilinks e grafo** | `obsidian_resolve_wikilink` · `obsidian_get_backlinks` · `obsidian_get_outbound_links` · `obsidian_get_note_neighbors` · `obsidian_get_unresolved_wikilinks` · `obsidian_find_path` · `obsidian_get_communities` (v3.4.0, GraphRAG-light) |
| **Frontmatter e Dataview** | `obsidian_frontmatter_get` · `obsidian_frontmatter_search` · `obsidian_dataview_query` · `obsidian_list_tags` |
| **Ler e navegar** | `obsidian_read_note` · `obsidian_list_notes` · `obsidian_get_recent_edits` · `obsidian_stale_notes` · `obsidian_open_questions` · `obsidian_context_pack` · `obsidian_chat_thread_read` · `obsidian_open_in_ui` · `obsidian_stats` |
| **PDFs, Canvas e Bases** | `obsidian_read_pdf` · `obsidian_list_pdfs` · `obsidian_ocr_pdf` · `obsidian_read_canvas` · `obsidian_list_canvases` · `obsidian_list_bases` (v3.2.0) · `obsidian_read_base` (v3.2.0) · `obsidian_query_base` (v3.2.0) |
| **Escritas** (restritas por `--enable-write`) | `obsidian_create_note` · `obsidian_append_to_note` · `obsidian_rename_note` · `obsidian_replace_in_notes` · `obsidian_archive_note` · `obsidian_frontmatter_set` · `obsidian_chat_thread_append` |
| **Diagnóstico / lint** | `obsidian_lint_wiki` · `obsidian_paper_audit` · `obsidian_validate_note_proposal` |
| **Feedback** (opcional via `--feedback-weight`) | `obsidian_mark_useful` (ciclo fechado: registra quais notas relembradas ajudaram; impulsiona-as em buscas futuras) |

Mais 3 recursos MCP (`obsidian://vault/info`, `obsidian://note/{path}`, `obsidian://chunk/{n}/{path}`) e 19 **prompts MCP** (`summarize_recent_edits` · `review_tag` · `find_orphans` · `weekly_review` · `extract_todos` · `process_inbox` · `consolidate_tags` · `find_duplicates` · `lint_wiki` · `monthly_review` · `search_with_query_expansion` · `vault_synth` · `vault_wiki_compile` · `vault_lint_extended` · `vault_capture` · `vault_persona_search` · `vault_automation_setup` · `vault_research` · `vault_synthesis_page`) para fluxos comuns de trabalho com o vault.

---

## 🛡️ Confiança

| Superfície | Postura |
|---|---|
| **Padrão** | Somente leitura — `--enable-write` é necessário para as 7 ferramentas de escrita |
| **Privilégio mínimo** | `--disabled-tools` / `--enabled-tools` expõem uma superfície mínima (ex.: um agente de pesquisa somente leitura recebe apenas `obsidian_search` + `obsidian_read_note`) |
| **Segurança de caminho** | Verificação de realpath em cada leitura+escrita; symlinks que apontam para fora do vault são rejeitados |
| **Filtro de privacidade** | Verificado nos caminhos de recurso FTS5 + embed-db + chunk; uma allowlist `--read-paths` vazia ou apenas com padrões em branco recusa a inicialização, enquanto um `--exclude-glob` sem padrões não exclui nada |
| **Transporte HTTP** | Autenticação por bearer (SHA-256 de tempo constante + `timingSafeEqual`), rate-limit por token, CORS estrito |
| **Frontmatter** | `js-yaml@5` `load` (schema core YAML 1.2, seguro por padrão) — sem execução de código |
| **Arquivos de cache + índice** | Onde os modos POSIX funcionam, o Enquire reaplica `0600` aos arquivos sensíveis em melhor esforço; um diretório pai criado pelo Enquire começa com `0700`, enquanto um pai existente/personalizado continua sob gestão do operador |
| **2373 testes unitários · 13 checks de CI exigidos para release · todos os 13 atualmente protegidos** | Postura de release verificada; o detalhe operacional está fixado abaixo. |
| **CI** | O `release.yml` enumera diretamente **13 gates de release**, todos executados em cada PR: `lint`, `test (22)`, `test (24)`, `smoke`, `audit`, `coverage`, `version-consistency`, `docs`, `oia`, `protocol-conformance`, `package-consumer`, `mcpb-basic` e `docker`. O job Windows hostile-filesystem fixado `test-windows` é um check-run nomeado adicional, exigido transitivamente como pré-requisito bloqueante de `smoke`. A branch protection agora exige todos os **13** (snapshot verificado ao vivo em 2026-08-21). `test-macos` é o único job consultivo com `continue-on-error`. O gate `docker` constrói a imagem e executa probes limitados de CLI e introspecção MCP; o CodeQL executa duas análises separadas e não protegidas via [GitHub default setup](https://docs.github.com/code-security/code-scanning/automatically-scanning-your-code-for-vulnerabilities-and-errors/configuring-default-setup-for-code-scanning). Antes da publicação no GitHub Release, o `release.yml` reverifica os 13 gates que enumera diretamente no SHA marcado. |
| **Cobertura** | Linhas ≥86% · statements ≥82% · funções ≥75% · branches ≥74% (com gate) |
| **Releases** | Um GitHub Release por tag · semver · 8 ativos publicados por release a partir do próximo release (pacote MCPB Basic e arquivo de distribuição completo, cada um com seu checksum, mais manifesto de conteúdo, SBOM, licenças de terceiros e registro de proveniência de build/lançamento) |
| **Estabilidade** | a linha estável v4.0.x está vinculada a semver desde 4.0.0 — cada flag de CLI, nome de ferramenta, recurso MCP, prompt e símbolo exportado é contrato (a linha v3 anterior é a história congelada do npm) |

Postura completa: **[SECURITY.md](./SECURITY.md)** · Superfície de estabilidade: **[STABILITY.md](./STABILITY.md)** · Vulnerabilidades: `oomkapwn@gmail.com`.

---

## ❓ FAQ

**Preciso ter o Obsidian instalado?** Não. Lê `.md` + `.canvas` + `.pdf` diretamente. Funciona com qualquer vault no formato do Obsidian.

**Ele vai escrever no meu vault?** Não, a menos que você passe `--enable-write`. Todas as 7 ferramentas de escrita são restritas; quatro delas (`obsidian_rename_note`, `obsidian_replace_in_notes`, `obsidian_archive_note`, `obsidian_frontmatter_set`) suportam `dry_run`, as outras três não.

**Algum dado é enviado para algum lugar?** O enquire não envia telemetria nem inicia HTTP de saída durante `serve`. Ainda assim, o contexto solicitado do vault é devolvido ao cliente MCP conectado; um cliente em nuvem pode processá-lo conforme a própria política de privacidade, e qualquer túnel ou proxy reverso constitui outra fronteira de confiança. `setup`, `build-embeddings`, `install-model` e, nos níveis híbridos, `first-run --apply` podem obter pesos ONNX do Hugging Face; `install-ocr-lang` baixa um pacote de idioma Tesseract.

**Desempenho?** Depende do tamanho do vault, hardware, modelo e camadas de recuperação ativas. A evidência pública inclui um relato de produção de **50–100ms** para BM25 top-10 com 1.771 chunks / 368 arquivos e um benchmark sintético reproduzível em que o FTS5 supera a varredura linear em **37–103×** com 100–1.000 notas. Rode a avaliação integrada no seu vault antes de definir um SLO de latência.

**Idiomas?** O embedder padrão é `paraphrase-multilingual-MiniLM-L12-v2` (50+ idiomas), validado ponta a ponta em vaults bilíngues russo + inglês. O reranker cross-encoder padrão é `rerank-bge` (English-only; o único alias do catálogo validado ponta a ponta); os aliases multilíngues de reranker atualmente falham na verificação de compatibilidade do tokenizer do transformers.js. A tokenização CJK/tailandês/khmer usa `Intl.Segmenter`.

**Rodar remotamente?** Sim — `serve-http` expõe o mesmo servidor sobre [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports#streamable-http). Coloque na frente um Tailscale Funnel ou Cloudflare Tunnel para HTTPS. Transporte MCP remoto para clientes como claude.ai web, GPT personalizado do ChatGPT, modo HTTP do Cursor e clientes MCP móveis (exemplos de configuração). Veja **[docs/http-transport.md](./docs/http-transport.md)**.

---

## 🚀 Releases

**v3.0.0 — canal estável.** O roadmap de recuperação do v2.x está completo e a superfície pública agora é [vinculada a semver](./STABILITY.md). Resumo dos destaques:

`v2.0` recuperação híbrida (BM25+TF-IDF+embeddings via RRF) · `v2.6` MCP remoto · `v2.7-2.8` PDFs mesclados · `v2.9` reranker BGE · `v2.10` OCR · `v2.11` doctor + setup · `v2.12` harness de avaliação · `v2.13` HNSW · `v2.14` sessões com estado · `v2.15` late-chunking · `v2.16` persistência do HNSW · `v2.17` quantização int8 · `v3.8.0` estável · `v3.8.7` endurecimento do transporte HTTP · **`v3.9.0` estável**: embed-sync do watcher de PDFs com OCR, atualização ao vivo do HNSW em memória em mudanças de arquivo, refill adaptativo do HNSW R-10 (fecha o under-return de >66% excluído). · **`v3.10` estável**: atualidade consciente do esquecimento — flag `age_days` + `stale` + reranqueamento opcional `--recency-weight` + `obsidian_search` consciente de frontmatter.

Canal: somente GitHub Releases — cada tag, a partir do próximo release, publica 8 ativos: o pacote MCPB Basic e o arquivo de distribuição completo, cada um com seu checksum, mais o manifesto de conteúdo, o SBOM, as licenças de terceiros e o registro de proveniência de build/lançamento. A publicação no npm foi encerrada: o pacote está congelado em `@latest` = 3.11.6 e `@rc` = 4.0.0-rc.3 (npm publication retired — frozen history, no further versions); a publicação no MCP Registry também foi encerrada. Changelog completo: **[CHANGELOG.md](./CHANGELOG.md)** · Plano futuro: **[ROADMAP.md](https://github.com/oomkapwn/enquire-mcp/blob/main/ROADMAP.md)**.

---

## 🤝 Contribuindo

```bash
git clone https://github.com/oomkapwn/enquire-mcp.git
cd enquire-mcp && npm install
npm test       # suíte completa (2373 testes)
npm run lint   # zero avisos
npm run build  # tsc → dist/
```

Issues, PRs e ideias são bem-vindos.

---

## 📜 Licença

MIT. Feito por [Alex (@OomkaBear)](https://github.com/oomkapwn). Nomeado em homenagem ao [protótipo da WWW de Tim Berners-Lee de 1980](https://en.wikipedia.org/wiki/ENQUIRE) — o sistema de hipertexto original, antes da web. A especificação original era: você poderia perguntar qualquer coisa ao sistema. **O enquire-mcp traz isso para o seu vault.**
