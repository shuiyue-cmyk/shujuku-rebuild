/**
 * domain/worldbook/agent-skill-engine.ts — Agent worldbook takeover/restore,
 * skill metadata CRUD, AI skillification, and agent decision evaluation.
 *
 * Serializes takeover/restore and metadata writes per book via KeyedAsyncQueue.
 * Zero global mutable state, zero legacy imports.
 */

import { KeyedAsyncQueue } from '../../core/concurrency';
import {
  NOOP_LOGGER,
  SYSTEM_CLOCK,
  type Clock,
  type IHostGateway,
  type Logger,
  type WorldbookEntryRecord,
} from '../../core/contracts';
import type { IAiGateway } from '../contracts';
import type {
  AgentDecisionRequest,
  AgentDecisionResult,
  AgentSkillMeta,
  AgentTakeoverMeta,
  AgentTakeoverResult,
  CollectedWorldbookEntry,
} from '../m4-contracts';
import {
  buildWorldbookEntryDisplayLabel,
  embedSkillMeta,
  embedTakeoverMeta,
  isDatabaseGeneratedEntry,
  parseSkillMeta,
  parseTakeoverMeta,
  stripSkillMeta,
  stripTakeoverMetaStrict,
} from './comment-meta';

export interface AgentWorldbookEngineDeps {
  readonly host: IHostGateway;
  readonly aiGateway?: IAiGateway;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

function dedupeBookNames(bookNames: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const name of bookNames) {
    const trimmed = name.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractJsonObject(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch && fencedMatch[1] ? fencedMatch[1].trim() : trimmed;

  try {
    const parsed: unknown = JSON.parse(candidate);
    if (isPlainRecord(parsed)) return parsed;
  } catch {
    // Fallback to scanning outermost braces.
  }

  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed: unknown = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
      if (isPlainRecord(parsed)) return parsed;
    } catch {
      return null;
    }
  }

  return null;
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
    } else if (typeof item === 'number' && Number.isFinite(item)) {
      out.push(String(item));
    }
  }
  return out;
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class AgentWorldbookEngine {
  private readonly host: IHostGateway;
  private readonly aiGateway: IAiGateway | undefined;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly queue = new KeyedAsyncQueue();

  constructor(deps: AgentWorldbookEngineDeps) {
    this.host = deps.host;
    this.aiGateway = deps.aiGateway;
    this.clock = deps.clock ?? SYSTEM_CLOCK;
    this.logger = deps.logger ?? NOOP_LOGGER;
  }

  /**
   * Takes over eligible enabled non-DB entries across `bookNames`: embeds
   * `AgentTakeoverMeta` recording original `enabled`, `constant`, `keys`, and
   * disables the entries in-place.
   */
  async takeoverWorldbooks(bookNames: readonly string[]): Promise<AgentTakeoverResult> {
    const targets = dedupeBookNames(bookNames);
    if (targets.length === 0) {
      return { ok: true, updated: 0, skipped: 0, failed: 0, errors: [] };
    }

    let updated = 0;
    let skipped = 0;
    let failed = 0;
    const errors: string[] = [];

    for (const bookName of targets) {
      const outcome = await this.queue.enqueue(`book:${bookName}`, async () => {
        if (!this.host.isWorldbookAvailable()) {
          return { updated: 0, skipped: 0, failed: 1, error: `Worldbook unavailable: ${bookName}` };
        }

        const rawBookName = await this.host.resolveRawWorldbookName(bookName);
        if (!rawBookName) {
          return { updated: 0, skipped: 0, failed: 1, error: `Worldbook not found: ${bookName}` };
        }

        const entries = await this.host.getWorldbookEntries(rawBookName);
        const toUpdate: WorldbookEntryRecord[] = [];
        let localSkipped = 0;

        for (const entry of entries) {
          if (isDatabaseGeneratedEntry(entry)) {
            localSkipped += 1;
            continue;
          }

          const parsed = parseTakeoverMeta(entry.comment);
          if (parsed.unsupportedVersion || parsed.meta !== null) {
            localSkipped += 1;
            continue;
          }

          if (!entry.enabled) {
            localSkipped += 1;
            continue;
          }

          const meta: AgentTakeoverMeta = {
            version: 1,
            kind: 'agent_worldbook_takeover',
            originalEnabled: entry.enabled,
            originalConstant: entry.constant,
            originalKeys: entry.keys.slice(),
            takenOverAt: this.clock.now(),
          };

          toUpdate.push({
            ...entry,
            comment: embedTakeoverMeta(entry.comment, meta),
            enabled: false,
          });
        }

        if (toUpdate.length === 0) {
          return { updated: 0, skipped: localSkipped, failed: 0, error: undefined };
        }

        const saved = await this.host.setWorldbookEntries(rawBookName, toUpdate);
        if (!saved) {
          return {
            updated: 0,
            skipped: localSkipped,
            failed: toUpdate.length,
            error: `Failed to save takeover updates for ${rawBookName}`,
          };
        }

        return { updated: toUpdate.length, skipped: localSkipped, failed: 0, error: undefined };
      });

      updated += outcome.updated;
      skipped += outcome.skipped;
      failed += outcome.failed;
      if (outcome.error) errors.push(outcome.error);
    }

    return { ok: failed === 0, updated, skipped, failed, errors };
  }

  /**
   * Restores entries taken over with valid v1 `AgentTakeoverMeta`.
   * Unsupported versions and malformed takeover blocks are skipped untouched.
   */
  async restoreWorldbooks(bookNames: readonly string[]): Promise<AgentTakeoverResult> {
    const targets = dedupeBookNames(bookNames);
    if (targets.length === 0) {
      return { ok: true, updated: 0, skipped: 0, failed: 0, errors: [] };
    }

    let updated = 0;
    let skipped = 0;
    let failed = 0;
    const errors: string[] = [];

    for (const bookName of targets) {
      const outcome = await this.queue.enqueue(`book:${bookName}`, async () => {
        if (!this.host.isWorldbookAvailable()) {
          return { updated: 0, skipped: 0, failed: 1, error: `Worldbook unavailable: ${bookName}` };
        }

        const rawBookName = await this.host.resolveRawWorldbookName(bookName);
        if (!rawBookName) {
          return { updated: 0, skipped: 0, failed: 1, error: `Worldbook not found: ${bookName}` };
        }

        const entries = await this.host.getWorldbookEntries(rawBookName);
        const toUpdate: WorldbookEntryRecord[] = [];
        let localSkipped = 0;

        for (const entry of entries) {
          const parsed = parseTakeoverMeta(entry.comment);
          if (parsed.unsupportedVersion) {
            this.logger.warn('[worldbook] Skipping entry with unsupported takeover meta version:', entry.uid);
            localSkipped += 1;
            continue;
          }
          if (!parsed.meta) {
            localSkipped += 1;
            continue;
          }

          toUpdate.push({
            ...entry,
            comment: stripTakeoverMetaStrict(entry.comment),
            enabled: parsed.meta.originalEnabled,
            constant: parsed.meta.originalConstant,
            keys: parsed.meta.originalKeys.slice(),
          });
        }

        if (toUpdate.length === 0) {
          return { updated: 0, skipped: localSkipped, failed: 0, error: undefined };
        }

        const saved = await this.host.setWorldbookEntries(rawBookName, toUpdate);
        if (!saved) {
          return {
            updated: 0,
            skipped: localSkipped,
            failed: toUpdate.length,
            error: `Failed to restore takeover entries for ${rawBookName}`,
          };
        }

        return { updated: toUpdate.length, skipped: localSkipped, failed: 0, error: undefined };
      });

      updated += outcome.updated;
      skipped += outcome.skipped;
      failed += outcome.failed;
      if (outcome.error) errors.push(outcome.error);
    }

    return { ok: failed === 0, updated, skipped, failed, errors };
  }

  /**
   * Embeds or updates `AgentSkillMeta` on a single entry.
   */
  async saveSkillMeta(bookName: string, uid: number | string, meta: AgentSkillMeta): Promise<boolean> {
    return this.queue.enqueue(`book:${bookName}`, async () => {
      if (!this.host.isWorldbookAvailable()) return false;
      const rawBookName = await this.host.resolveRawWorldbookName(bookName);
      if (!rawBookName) return false;

      const entries = await this.host.getWorldbookEntries(rawBookName);
      const target = entries.find(entry => String(entry.uid) === String(uid));
      if (!target) return false;

      const updated: WorldbookEntryRecord = {
        ...target,
        comment: embedSkillMeta(target.comment, meta),
      };
      return this.host.setWorldbookEntries(rawBookName, [updated]);
    });
  }

  /**
   * Removes `AgentSkillMeta` from a single entry.
   */
  async deleteSkillMeta(bookName: string, uid: number | string): Promise<boolean> {
    return this.queue.enqueue(`book:${bookName}`, async () => {
      if (!this.host.isWorldbookAvailable()) return false;
      const rawBookName = await this.host.resolveRawWorldbookName(bookName);
      if (!rawBookName) return false;

      const entries = await this.host.getWorldbookEntries(rawBookName);
      const target = entries.find(entry => String(entry.uid) === String(uid));
      if (!target) return false;

      const stripped = stripSkillMeta(target.comment);
      if (stripped === target.comment) return true;

      const updated: WorldbookEntryRecord = {
        ...target,
        comment: stripped,
      };
      return this.host.setWorldbookEntries(rawBookName, [updated]);
    });
  }

  /**
   * Removes `AgentSkillMeta` from all entries across `bookNames`.
   * Returns the total number of entries modified.
   */
  async clearSkillMetas(bookNames: readonly string[]): Promise<number> {
    const targets = dedupeBookNames(bookNames);
    let totalCleared = 0;

    for (const bookName of targets) {
      const cleared = await this.queue.enqueue(`book:${bookName}`, async () => {
        if (!this.host.isWorldbookAvailable()) return 0;
        const rawBookName = await this.host.resolveRawWorldbookName(bookName);
        if (!rawBookName) return 0;

        const entries = await this.host.getWorldbookEntries(rawBookName);
        const updates: WorldbookEntryRecord[] = [];
        for (const entry of entries) {
          const stripped = stripSkillMeta(entry.comment);
          if (stripped !== entry.comment) {
            updates.push({
              ...entry,
              comment: stripped,
            });
          }
        }
        if (updates.length === 0) return 0;
        const ok = await this.host.setWorldbookEntries(rawBookName, updates);
        return ok ? updates.length : 0;
      });
      totalCleared += cleared;
    }

    return totalCleared;
  }

  /**
   * Uses `aiGateway` to generate structured `{ skillName, summary, triggers }`
   * metadata and embeds it into each target entry's comment.
   */
  async skillifyEntries(
    bookName: string,
    uids?: readonly (number | string)[],
    signal?: AbortSignal,
  ): Promise<{ updated: number; failed: number; errors: readonly string[] }> {
    if (!this.aiGateway) {
      return { updated: 0, failed: uids ? uids.length : 1, errors: ['AI gateway is not configured'] };
    }
    if (!this.host.isWorldbookAvailable()) {
      return { updated: 0, failed: uids ? uids.length : 1, errors: [`Worldbook unavailable: ${bookName}`] };
    }

    const rawBookName = await this.host.resolveRawWorldbookName(bookName);
    if (!rawBookName) {
      return { updated: 0, failed: uids ? uids.length : 1, errors: [`Worldbook not found: ${bookName}`] };
    }

    const entries = await this.host.getWorldbookEntries(rawBookName);
    const uidFilter = uids ? new Set(uids.map(id => String(id))) : null;
    const targets = entries.filter(entry => {
      if (isDatabaseGeneratedEntry(entry)) return false;
      if (uidFilter) return uidFilter.has(String(entry.uid));
      return true;
    });

    let updated = 0;
    let failed = 0;
    const errors: string[] = [];

    for (const entry of targets) {
      if (signal?.aborted) {
        failed += 1;
        errors.push(`Aborted before skillifying entry ${entry.uid}`);
        break;
      }

      try {
        const displayLabel = buildWorldbookEntryDisplayLabel(entry);
        const completion = await this.aiGateway.complete({
          namespace: 'agent-skillify',
          role: 'agent',
          signal,
          messages: [
            {
              role: 'system',
              content:
                'Convert the worldbook entry into a concise skill descriptor. Respond ONLY with a JSON object: {"skillName": string, "summary": string, "triggers": string[]}.',
            },
            {
              role: 'user',
              content: `Entry UID: ${entry.uid}\nTitle: ${displayLabel}\nKeys: ${entry.keys.join(', ')}\nContent:\n${entry.content}`,
            },
          ],
        });

        const parsed = extractJsonObject(completion.content);
        if (!parsed) {
          failed += 1;
          errors.push(`Invalid JSON response for entry ${entry.uid}`);
          continue;
        }

        const skillName =
          typeof parsed.skillName === 'string' && parsed.skillName.trim().length > 0
            ? parsed.skillName.trim()
            : displayLabel;
        const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
        const triggers = toStringArray(parsed.triggers);

        const meta: AgentSkillMeta = {
          version: 1,
          skillName,
          summary,
          triggers,
          updatedAt: this.clock.now(),
          updatedBy: 'ai',
        };

        const saved = await this.saveSkillMeta(rawBookName, entry.uid, meta);
        if (saved) {
          updated += 1;
        } else {
          failed += 1;
          errors.push(`Failed to persist skill meta for entry ${entry.uid}`);
        }
      } catch (error) {
        failed += 1;
        errors.push(`Entry ${entry.uid}: ${formatErrorMessage(error)}`);
      }
    }

    return { updated, failed, errors };
  }

  /**
   * Lists Skillified entries across requested books (or bound character books),
   * queries `aiGateway` (`namespace: 'agent-decision'`, `role: 'agent'`) to
   * choose relevant UIDs and grant/deny greenlight, and returns matched entries.
   */
  async evaluateAgentDecision(request: AgentDecisionRequest): Promise<AgentDecisionResult> {
    if (!this.aiGateway) {
      return {
        ok: false,
        selectedEntries: [],
        greenlightGranted: false,
        error: 'AI gateway is not configured',
      };
    }

    if (!this.host.isWorldbookAvailable()) {
      return {
        ok: false,
        selectedEntries: [],
        greenlightGranted: false,
        error: 'Worldbook is unavailable',
      };
    }

    const candidateBooks: string[] = [];
    const seenBooks = new Set<string>();

    if (request.bookNames && request.bookNames.length > 0) {
      for (const name of request.bookNames) {
        const trimmed = name.trim();
        if (!trimmed) continue;
        const raw = await this.host.resolveRawWorldbookName(trimmed);
        if (raw && !seenBooks.has(raw)) {
          seenBooks.add(raw);
          candidateBooks.push(raw);
        }
      }
    } else {
      const binding = await this.host.getCharacterWorldbookBinding();
      if (binding.primary && binding.primary.trim()) {
        const primary = binding.primary.trim();
        seenBooks.add(primary);
        candidateBooks.push(primary);
      }
      for (const extra of binding.additional) {
        const trimmed = extra.trim();
        if (trimmed && !seenBooks.has(trimmed)) {
          seenBooks.add(trimmed);
          candidateBooks.push(trimmed);
        }
      }
    }

    interface SkillCandidate {
      readonly bookName: string;
      readonly entry: WorldbookEntryRecord;
      readonly meta: AgentSkillMeta;
      readonly displayLabel: string;
    }

    const skillCandidates: SkillCandidate[] = [];
    for (const bookName of candidateBooks) {
      const entries = await this.host.getWorldbookEntries(bookName);
      for (const entry of entries) {
        if (isDatabaseGeneratedEntry(entry)) continue;
        const meta = parseSkillMeta(entry.comment);
        if (!meta) continue;
        skillCandidates.push({
          bookName,
          entry,
          meta,
          displayLabel: buildWorldbookEntryDisplayLabel(entry),
        });
      }
    }

    if (skillCandidates.length === 0) {
      return {
        ok: true,
        selectedEntries: [],
        greenlightGranted: true,
        reasoning: 'No skillified entries available',
      };
    }

    const catalogLines = skillCandidates.map(item =>
      `- uid="${item.entry.uid}" | book="${item.bookName}" | skill="${item.meta.skillName}" | triggers=[${item.meta.triggers.join(', ')}] | summary="${item.meta.summary}"`,
    );

    try {
      const completion = await this.aiGateway.complete({
        namespace: 'agent-decision',
        role: 'agent',
        signal: request.signal,
        messages: [
          {
            role: 'system',
            content:
              'You decide which skillified worldbook entries are relevant and whether generation should proceed (greenlight). Respond ONLY with JSON: {"selectedUids": string[], "greenlight": boolean, "reasoning": string}.',
          },
          {
            role: 'user',
            content: [
              `User input:\n${request.userInput}`,
              request.recentContext ? `Recent context:\n${request.recentContext}` : '',
              `Available skills:\n${catalogLines.join('\n')}`,
            ]
              .filter(Boolean)
              .join('\n\n'),
          },
        ],
      });

      const parsed = extractJsonObject(completion.content);
      if (!parsed) {
        return {
          ok: false,
          selectedEntries: [],
          greenlightGranted: false,
          error: 'Invalid JSON response from agent decision model',
        };
      }

      const rawUids = parsed.selectedUids !== undefined ? parsed.selectedUids : parsed.selected_uids;
      const selectedUidSet = new Set(toStringArray(rawUids));
      const greenlightGranted =
        typeof parsed.greenlight === 'boolean'
          ? parsed.greenlight
          : typeof parsed.greenlightGranted === 'boolean'
            ? parsed.greenlightGranted
            : false;
      const reasoning = typeof parsed.reasoning === 'string' ? parsed.reasoning.trim() : undefined;

      const selectedEntries: CollectedWorldbookEntry[] = skillCandidates
        .filter(item => selectedUidSet.has(String(item.entry.uid)))
        .map(item => ({
          bookName: item.bookName,
          entry: item.entry,
          displayLabel: item.displayLabel,
          matchedBy: 'agent_skill' as const,
        }));

      const result: AgentDecisionResult = {
        ok: true,
        selectedEntries,
        greenlightGranted,
      };
      if (reasoning !== undefined) {
        return { ...result, reasoning };
      }
      return result;
    } catch (error) {
      return {
        ok: false,
        selectedEntries: [],
        greenlightGranted: false,
        error: formatErrorMessage(error),
      };
    }
  }
}
