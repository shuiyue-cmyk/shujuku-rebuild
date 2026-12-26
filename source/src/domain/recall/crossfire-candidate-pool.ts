/**
 * domain/recall/crossfire-candidate-pool.ts — Crossfire (summary vector index)
 * candidate-pool narrowing for decision recall.
 *
 * When crossfire is enabled (`summaryVectorIndexModeGlobal`), the vector
 * domain publishes a `TavernDB-ACU-CustomExport-纪要索引` worldbook entry whose
 * markdown table lists the chronicle index codes it kept. Recall should score
 * only those rows. A failure to load/parse the index (missing/unreadable/no
 * codes at all) falls back to the full pool — narrowing must never fail the
 * recall itself. But once the index DID yield codes, narrowing is active:
 * if those codes only match fixed rows, the model engine's narrowed pool is
 * empty and scoring is skipped entirely (legacy `planDecisionRecall_ACU`),
 * never a fallback to scoring all rows.
 *
 * Zero global mutable state, zero `any`, zero legacy imports.
 */

export interface CrossfireCandidatePoolDeps {
  /** True when crossfire/vector summary indexing is enabled. */
  readonly isEnabled: () => boolean | Promise<boolean>;
  /** Loads the crossfire index entry content, or null when unavailable. */
  readonly loadIndexContent: () => Promise<string | null | undefined> | string | null | undefined;
}

export type CrossfireCandidatePoolProvider = (
  userInput: string,
) => Promise<ReadonlySet<string> | undefined>;

/**
 * Splits one crossfire index table row on unescaped pipes only.
 * Legacy semantics (`collectIndexedCodes_ACU`): the index writer escapes
 * literal `|` inside cells as `\|`, so `/(?<!\\)\|/` keeps those inside their
 * cell instead of inventing extra columns.
 */
export function splitEscapeAwarePipeCells(rowContent: string): string[] {
  return String(rowContent ?? '').split(/(?<!\\)\|/);
}

/**
 * Extracts index codes from the crossfire index markdown table.
 * Legacy semantics: only `| … |` rows count; the last cell is the code
 * (with `\|` unescaped back to `|`), and for two-cell rows the cell may
 * itself be a comma-separated code list.
 */
export function parseCrossfireIndexCodes(content: string | null | undefined): Set<string> {
  const codes = new Set<string>();
  if (!content) return codes;
  for (const line of String(content).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) continue;
    const cells = splitEscapeAwarePipeCells(trimmed.slice(1, -1))
      .map(cell => cell.trim().replace(/\\\|/g, '|'));
    if (cells.length < 2) continue;
    const last = cells[cells.length - 1] ?? '';
    if (!last) continue;
    codes.add(last);
    if (cells.length === 2) {
      for (const code of last.split(/[,，、;；]/)) {
        const trimmedCode = code.trim();
        if (trimmedCode) codes.add(trimmedCode);
      }
    }
  }
  return codes;
}

export interface CrossfireRowKeySource {
  readonly rowId: string;
  readonly indexCode: string;
}

/**
 * Maps crossfire index content onto recall rows. Returns both rowIds and
 * index codes of matched rows (the model engine accepts either), or null
 * when the content matches no row — callers then fall back to all rows.
 */
export function collectCrossfireCandidateKeys(
  content: string | null | undefined,
  rows: readonly CrossfireRowKeySource[],
): Set<string> | null {
  if (!content || rows.length === 0) return null;
  const indexed = parseCrossfireIndexCodes(content);
  if (indexed.size === 0) return null;
  const keys = new Set<string>();
  for (const row of rows) {
    if (indexed.has(row.indexCode)) {
      keys.add(row.indexCode);
      if (row.rowId) keys.add(row.rowId);
    }
  }
  return keys.size > 0 ? keys : null;
}

/**
 * Builds a `candidatePoolProvider` for `RecallDomainService` from crossfire
 * index sources. The returned provider never throws: disabled crossfire,
 * missing content, or any load error yields `undefined` (full pool).
 */
export function createCrossfireCandidatePoolProvider(
  deps: CrossfireCandidatePoolDeps,
): CrossfireCandidatePoolProvider {
  return async (): Promise<ReadonlySet<string> | undefined> => {
    try {
      if (!(await deps.isEnabled())) return undefined;
      const content = await deps.loadIndexContent();
      if (!content) return undefined;
      const codes = parseCrossfireIndexCodes(content);
      return codes.size > 0 ? codes : undefined;
    } catch {
      return undefined;
    }
  };
}
