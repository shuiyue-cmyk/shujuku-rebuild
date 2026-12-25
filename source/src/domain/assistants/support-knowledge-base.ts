/**
 * domain/assistants/support-knowledge-base.ts — Structured on-demand product
 * knowledge base for the UnbirthDB vnext Support Assistant.
 *
 * Exposes a compact topic index for system prompts and full article lookup on
 * demand to minimize token consumption. Zero mutable state, zero legacy imports.
 */

import type { SupportKbArticle, SupportKbTopicMeta } from '../m5-contracts';

export const SUPPORT_KB_ARTICLES: readonly SupportKbArticle[] = [
  // ─── Core ─────────────────────────────────────────────────────────────────
  {
    id: 'sql-tables-storage',
    title: 'SQL Tables & udb_v3 Storage / Floor Rollback',
    category: 'core',
    keywords: ['sql', 'sqlite', 'udb_v3', 'storage', 'floor', 'rollback', 'replay', 'isolation'],
    summary: 'How UnbirthDB stores snapshots and row deltas per chat message floor with isolation domains and rollback safety.',
    content: [
      'UnbirthDB vnext uses an in-memory SQLite engine (`sql.js`) backed by a single versioned chat-message persistence format called `udb_v3`.',
      '- Per-floor storage: Each message stores an isolated slot frame under `chat[i].udb_v3[isolationKey]` as either a full compact snapshot (`kind: "snap"`) or a minimal row/meta delta (`kind: "delta"`).',
      '- Chat-level anchor: `chat[0].udb_v3_meta` holds isolation tags, scoped configs, and sheet guides.',
      '- Floor rollback: Switching, deleting, or editing an earlier message replays frames only up to the target floor (`upToMessageIndex`), cleanly rolling back table state without corrupting history.',
      '- Isolation domains: Multiple templates or runs inside one chat stay completely separated by `isolationKey` so tables never overwrite each other.',
    ].join('\n'),
  },
  {
    id: 'legacy-compatibility',
    title: 'Legacy Data Compatibility & Migration',
    category: 'core',
    keywords: ['legacy', 'migration', 'era1', 'era2', 'era3', 'taverndb_acu', 'dormant', 'compatibility'],
    summary: 'Automatic read-time decoding of historical TavernDB_ACU formats into canonical udb_v3 state and dormant column handling.',
    content: [
      'When opening a chat created by earlier versions of UnbirthDB / TavernDB_ACU, the persistence layer automatically detects and migrates Era 1, Era 2, and Era 3 payloads into canonical `udb_v3` format.',
      '- Non-destructive migration: Unrecognized historical fields and hidden physical columns are preserved as dormant metadata instead of being dropped.',
      '- Sheet identity continuity: `sheet_*` keys and display names are reconciled deterministically; table/column aliases preserve mappings across schema updates.',
      '- Rollback safety: Migrated state is marked with `origin: "legacy_migrated"` until committed as a fresh `udb_v3` frame.',
    ].join('\n'),
  },
  {
    id: 'template-ddl-management',
    title: 'Template Presets & DDL Schema Management',
    category: 'core',
    keywords: ['template', 'ddl', 'schema', 'row_id', 'collision', 'create table', 'columns', 'preset'],
    summary: 'Rules for CREATE TABLE DDL declarations, mandatory row_id column 0, canonical column uniqueness, and physical table name collisions.',
    content: [
      'Each sheet in a template catalog maps deterministically to a SQLite table.',
      '- Primary key rule: Column 0 is always `row_id` (`row_id INTEGER PRIMARY KEY`). Dropping or renaming `row_id` is forbidden.',
      '- Column uniqueness: Display headers are canonicalized (NFKC, trimmed, case-folded) before mapping to ASCII SQL identifiers; duplicate canonical names are rejected.',
      '- Physical table collision guard: Display names are romanized via pinyin into physical table names. Distinct sheet names that produce identical slugs (e.g. homophones) trigger a fail-loud `PhysicalTableNameCollisionError` so data is never silently merged.',
      '- Template Assistant: You can compile and preview `add_sheet`, `drop_sheet`, `rename_sheet`, `add_column`, `drop_column`, `rename_column`, and `update_ddl` changes safely before applying them atomically.',
    ].join('\n'),
  },

  // ─── Features ─────────────────────────────────────────────────────────────
  {
    id: 'table-fill-modes',
    title: 'Auto, Manual & Group Fill / Catch-Up',
    category: 'features',
    keywords: ['fill', 'auto fill', 'manual fill', 'group fill', 'catch up', 'batch', 'frequency', 'threshold'],
    summary: 'Trigger thresholds, auto-fill cadence, group fill plans, manual fill waves, and one-click catch-up behavior.',
    content: [
      'UnbirthDB supports four fill modes: `auto`, `manual`, `group`, and `catch_up`.',
      '- Auto fill: Evaluates `updateFrequency`, `floorThreshold`, `tokenThreshold`, `minResponseLength`, and `skipFloors` after each AI reply before scheduling eligible sheets.',
      '- Manual fill: Re-runs selected sheets across explicit message index waves (`ManualFillWave`) using configurable batch sizes.',
      '- Group fill: Groups related sheets with matching update cadence and context depth into coordinated fill plans (`FillGroupPlan`).',
      '- One-click catch-up: Scans un-filled message ranges and processes missed floors sequentially to bring tables up to date.',
      '- Lock protection: Cell, column, and row locks prevent AI SQL statements from overwriting user-pinned values.',
    ].join('\n'),
  },
  {
    id: 'plot-and-time-recall',
    title: 'Plot Progression & Time Recall',
    category: 'features',
    keywords: ['plot', 'progression', 'time recall', 'stage', 'pipeline', 'tag extraction', 'preset'],
    summary: 'Multi-task plot progression scheduler, stage execution order, tag extraction, and time recall integration.',
    content: [
      'Plot Progression runs a configurable multi-task pipeline before or alongside generation to plan narrative beats and extract structured tags.',
      '- Stage ordering: Tasks execute in deterministic stage order with dependency checks and cancellation support.',
      '- Tag extraction: Extracts XML/custom tags from plot outputs and maps them cleanly into prompt slots or downstream tasks.',
      '- Time Recall: Supplies recent chronological anchors from the summary timeline so plot tasks stay temporally consistent across long chats.',
      '- Per-role API routing: Plot tasks resolve their API preset via the `plot` feature role, falling back to the active API preset if unpinned.',
    ].join('\n'),
  },
  {
    id: 'decision-recall',
    title: 'Local & Decision Chronicle Recall',
    category: 'features',
    keywords: ['recall', 'chronicle', 'decision', 'local recall', 'plot task', 'replacement', 'memory'],
    summary: 'Zero-cost local recall vs decision-model chronicle scoring, plus replacing plot progression tasks with the recall task.',
    content: [
      'Chronicle Recall retrieves relevant past events from the summary/chronicle table and injects them cleanly into the active prompt.',
      '- Local recall: Performs fast, zero-API-cost lexical scoring and recency balancing directly inside the client.',
      '- Decision model recall: Uses a dedicated LLM/decision API preset (role `recall`) to score and select the most plot-relevant chronicle entries.',
      '- Recall plot task replacement: When bridged with Plot Progression, a `recall` task can replace a legacy plot recall task slot automatically so only the active recall engine runs without duplicate token spend.',
    ].join('\n'),
  },
  {
    id: 'worldbook-agent-skill',
    title: 'Worldbook & Agent / Skill Takeover',
    category: 'features',
    keywords: ['worldbook', 'lorebook', 'agent', 'skill', 'takeover', 'blue', 'green', 'constant', 'injection'],
    summary: 'Separating read-side vs write-side worldbooks, Agent takeover routing, and converting static lore into dynamic Skills.',
    content: [
      'Worldbook management strictly separates read-side sources (context feeding table/plot AI) from write-side target books (injected database tables and indexes).',
      '- Agent takeover: Allows an Agent model (role `agent`) to inspect available worldbook entries/skills and activate only what is relevant to the current scene, respecting a token budget.',
      '- Skill conversion: One-click conversion transforms always-on (constant/blue-light) lore entries into selective skill-triggered entries to lower baseline prompt tokens.',
      '- Graceful degradation: When the host worldbook bridge is unavailable, read/write operations fail gracefully without crashing table workflows.',
    ].join('\n'),
  },
  {
    id: 'vector-crossfire',
    title: 'Vector / Crossfire Hybrid Retrieval',
    category: 'features',
    keywords: ['vector', 'crossfire', 'embedding', 'rerank', 'bm25', 'hybrid', 'topK', 'index', 'mirror'],
    summary: 'Hybrid Embedding + BM25 + Rerank chronicle indexing, floor-synced vector mirrors, and pause cascade with recall.',
    content: [
      'Vector / Crossfire mode augments chronicle lookup with semantic embeddings combined with lexical (BM25) scoring and optional reranking.',
      '- Hybrid scoring: Merges weighted vector similarity and lexical overlap, then optionally reranks top candidates using a rerank endpoint.',
      '- Floor-synced mirrors: Vector pack references (`UdbV3VectorMirrorRef`) are attached to `udb_v3` slot frames so rollbacks stay aligned with table state.',
      '- Recall pause cascade: When Recall explicitly pauses indexing for the current turn, vector sync/search reports `pausedByRecall: true` cleanly instead of racing.',
    ].join('\n'),
  },
  {
    id: 'content-optimization',
    title: 'Content Optimization & Token Savings',
    category: 'features',
    keywords: ['optimization', 'polish', 'replace', 'decision gate', 'token savings', 'compress', 'audit', 'restore'],
    summary: 'Decision-gated parallel response optimization with original restore cache, plus audited chronicle compression for token savings.',
    content: [
      'UnbirthDB separates narrative polishing (`Content Optimization`) from context shrinking (`Token Savings`).',
      '- Content optimization: Optionally runs a fast Decision Gate before generating `parallelCount` rewrite candidates; caches the original text per `messageId` so users can restore the original at any time.',
      '- Token savings: Compresses chronicle entries in batches with an optional independent audit step (`auditPassed`) and tracks total `savedChars`.',
      '- Cancellation: Both workflows accept `AbortSignal` and provide explicit stop controls for auto-compression.',
    ].join('\n'),
  },
  {
    id: 'smart-continuation',
    title: 'Smart Continuation Workflow',
    category: 'features',
    keywords: ['continuation', 'auto write', 'outline', 'stage', 'resume', 'stop reason', 'materials'],
    summary: 'Multi-stage outline review, turn execution logs, materials management, and resumable vs terminal stop reasons.',
    content: [
      'Smart Continuation automates multi-turn writing through structured stage outlines and explicit review gates.',
      '- Lifecycle: Sessions move through `drafting` -> `awaiting_outline_review` -> `running` -> `paused` / `stopping_after_inflight` / `completed` / `failed`.',
      '- Materials: Local reference snippets (`ContinuationMaterial`) can be upserted by module key and shared with outline planning.',
      '- Resumability: Only `manual`, `state_invalid`, `host_input_unavailable`, and `generation_retry_exhausted` stop reasons are marked resumable; duration/stage limits and `chat_changed` halt safely.',
    ].join('\n'),
  },

  // ─── Tools ────────────────────────────────────────────────────────────────
  {
    id: 'api-presets-opencode',
    title: 'API Presets & OpenCode Go Usage',
    category: 'tools',
    keywords: ['api', 'preset', 'protocol', 'openai', 'anthropic', 'gemini', 'opencode', 'usage', 'rate limit', 'rpm'],
    summary: 'Configuring API presets, per-feature role routing, concurrency/rate limits, connection tests, and OpenCode Go quota meters.',
    content: [
      'API presets centralize endpoint, protocol (`openai`, `anthropic`, `gemini`, `custom`), model, streaming, reasoning effort, temperature, maxTokens, concurrency, and RPM rate limits.',
      '- Feature routing: Assign distinct presets to roles (`table`, `plot`, `recall`, `agent`, `optimization`, `continuation`, `templateAssistant`, `supportAssistant`); unassigned roles inherit the active preset.',
      '- Connection testing: `testConnection` measures latency and reports model availability without polluting functional namespace call logs.',
      '- OpenCode Go usage: `fetchOpencodeGoUsage` queries rolling, weekly, and monthly quota percentages and reset timestamps when supported by the endpoint.',
    ].join('\n'),
  },
  {
    id: 'sql-console',
    title: 'SQL Console & Read-Only Queries',
    category: 'tools',
    keywords: ['sql console', 'query', 'read only', 'pragma', 'query_only', 'select', 'inspect'],
    summary: 'Safe read-only SQL inspection enforced by single-statement validation and SQLite PRAGMA query_only = ON.',
    content: [
      'The SQL Console lets power users inspect live SQLite tables directly.',
      '- Read-only safety gate: `queryReadOnly` validates that input is a single statement AND executes with `PRAGMA query_only = ON`, preventing accidental or injected writes.',
      '- Readiness check: Verify `isSqlReadReady()` before running ad-hoc queries after switching chats or rolling back floors.',
      '- Write operations: Structural or data edits should go through the Visualizer CRUD APIs, Template Assistant, or locked `executeRawSql` so `udb_v3` persistence stays synchronized.',
    ].join('\n'),
  },
  {
    id: 'debug-diagnostics',
    title: 'Debug Export & Redacted Diagnostics',
    category: 'tools',
    keywords: ['debug', 'diagnostics', 'redact', 'apikey', 'secret', 'token', 'cookie', 'call logs', 'export'],
    summary: 'How Support Assistant redacts sensitive credentials from diagnostics snapshots and how AI call logs aid debugging.',
    content: [
      'Diagnostics snapshots summarize active configuration, table counts, revision counters, and recent error summaries.',
      '- Opt-in attachment: Support Assistant attaches diagnostics ONLY when `includeDiagnostics` is explicitly enabled (`true`).',
      '- Recursive redaction: Before any diagnostics payload leaves the client, keys matching `apiKey`, `authorization`, `token`, `cookie`, `secret`, `password`, and related credential patterns are recursively stripped.',
      '- AI call logs: Inspect namespace, preset, protocol, endpoint host, status, duration, usage tokens, and error messages without exposing raw API keys.',
    ].join('\n'),
  },
  {
    id: 'tauritavern-troubleshooting',
    title: 'TauriTavern Installation & Troubleshooting',
    category: 'tools',
    keywords: ['tauritavern', 'install', 'troubleshoot', 'http', '401', '403', '429', '500', 'cors', 'blank', 'error'],
    summary: 'Runtime prerequisites, HTTP status diagnostics (401/403/429/5xx), CORS tips, and chat-switch recovery steps.',
    content: [
      'UnbirthDB targets TauriTavern (with zero dependency on TavernHelper for core SQL table functionality).',
      '- HTTP 401 / 403: Check API key validity, endpoint URL path, and provider permissions.',
      '- HTTP 404: Verify the protocol format (`openai` / `anthropic` / `gemini` / `custom`) and model name.',
      '- HTTP 429: Lower preset `maxConcurrency` or configure `rateLimitRpm` to smooth request bursts.',
      '- HTTP 5xx / stream interruption: Retry with streaming disabled or switch to a backup preset.',
      '- Table not updating: Confirm auto-fill is enabled, check `skipFloors` / `minResponseLength`, and verify no locks or stale-epoch errors blocked the commit.',
    ].join('\n'),
  },
];

const ARTICLE_BY_ID: ReadonlyMap<string, SupportKbArticle> = new Map(
  SUPPORT_KB_ARTICLES.map(article => [article.id, article]),
);

function toTopicMeta(article: SupportKbArticle): SupportKbTopicMeta {
  return {
    id: article.id,
    title: article.title,
    category: article.category,
    keywords: article.keywords.slice(),
    summary: article.summary,
  };
}

/** Returns the compact topic index without full article bodies. */
export function listSupportKbTopics(): readonly SupportKbTopicMeta[] {
  return SUPPORT_KB_ARTICLES.map(toTopicMeta);
}

/** Returns a single full KB article by ID (case-insensitive), or null if unknown. */
export function getSupportKbArticle(topicId: string): SupportKbArticle | null {
  const key = String(topicId ?? '').trim().toLowerCase();
  if (!key) return null;
  const article = ARTICLE_BY_ID.get(key);
  if (!article) return null;
  return {
    ...toTopicMeta(article),
    content: article.content,
  };
}

/** Searches KB topics by id, title, keywords, category, and summary. Returns compact metadata only. */
export function searchSupportKbTopics(query: string, limit = 5): readonly SupportKbTopicMeta[] {
  const cappedLimit = Math.max(1, Math.min(SUPPORT_KB_ARTICLES.length, Math.trunc(limit)));
  const normalizedQuery = String(query ?? '').trim().toLowerCase();
  if (!normalizedQuery) {
    return SUPPORT_KB_ARTICLES.slice(0, cappedLimit).map(toTopicMeta);
  }

  const terms = normalizedQuery.split(/\s+/).filter(Boolean);
  const scored: Array<{ article: SupportKbArticle; score: number }> = [];

  for (const article of SUPPORT_KB_ARTICLES) {
    const idLower = article.id.toLowerCase();
    const titleLower = article.title.toLowerCase();
    const categoryLower = article.category.toLowerCase();
    const summaryLower = article.summary.toLowerCase();
    const keywordsLower = article.keywords.map(k => k.toLowerCase());

    let score = 0;
    if (idLower === normalizedQuery) score += 100;
    else if (idLower.includes(normalizedQuery)) score += 30;
    if (titleLower.includes(normalizedQuery)) score += 25;
    if (summaryLower.includes(normalizedQuery)) score += 12;

    for (const term of terms) {
      if (idLower.includes(term)) score += 12;
      if (titleLower.includes(term)) score += 10;
      if (categoryLower === term) score += 6;
      if (keywordsLower.some(kw => kw === term)) score += 14;
      else if (keywordsLower.some(kw => kw.includes(term))) score += 7;
      if (summaryLower.includes(term)) score += 4;
    }

    if (score > 0) {
      scored.push({ article, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.article.id.localeCompare(b.article.id));
  return scored.slice(0, cappedLimit).map(entry => toTopicMeta(entry.article));
}
