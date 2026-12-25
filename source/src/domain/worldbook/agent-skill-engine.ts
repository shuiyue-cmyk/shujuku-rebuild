/**
 * domain/worldbook/agent-skill-engine.ts — Agent worldbook takeover/restore,
 * skill metadata CRUD, AI skillification, and agent decision evaluation.
 *
 * Serializes takeover/restore and metadata writes per book via KeyedAsyncQueue.
 * Zero global mutable state, zero legacy imports.
 */

import { KeyedAsyncQueue, mapWithBoundedConcurrency } from '../../core/concurrency';
import {
  NOOP_LOGGER,
  SYSTEM_CLOCK,
  type Clock,
  type IHostGateway,
  type Logger,
  type WorldbookEntryRecord,
} from '../../core/contracts';
import type { AiChatMessage, IAiGateway, ISettingsDomain } from '../contracts';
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
  readonly settings?: ISettingsDomain;
  readonly aiGateway?: IAiGateway;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

export interface TemporaryGreenlightSnapshot {
  readonly bookName: string;
  readonly uid: number | string;
  readonly previousEnabled: boolean;
  readonly previousConstant: boolean;
}

interface ResolvedAgentControlConfig {
  readonly agentApiPreset?: string;
  readonly agentSkillApiPreset?: string;
  readonly agentDecisionConcurrency: number;
  readonly maxSkillifyConcurrency: number;
  readonly decisionWorldbookCandidateLimit?: number;
  readonly decisionRecentContextCharLimit?: number;
  readonly decisionPromptSegments?: readonly AiChatMessage[];
  readonly skillifyPromptSegments?: readonly AiChatMessage[];
}

export const AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY = 'agentWorldbookControlSnapshot';

export interface AgentWorldbookControlSnapshotEntry {
  readonly uid: number | string;
  readonly takeoverStatus: 'applied';
  readonly previousEnabled: boolean;
  readonly previousKeys: string[];
  readonly previousType: 'constant' | 'selective';
}

export interface AgentWorldbookControlSnapshotRecord {
  readonly active: boolean;
  readonly selectionSignature: string;
  readonly updatedAt: number;
  readonly books: Record<string, AgentWorldbookControlSnapshotEntry[]>;
}

function toSnapshotEntryRecord(uid: number | string, meta: AgentTakeoverMeta): AgentWorldbookControlSnapshotEntry {
  return {
    uid,
    takeoverStatus: 'applied',
    previousEnabled: meta.originalEnabled,
    previousKeys: meta.originalKeys.slice(),
    previousType: meta.originalConstant ? 'constant' : 'selective',
  };
}

function readExistingSnapshotBooks(raw: unknown): {
  selectionSignature: string;
  books: Record<string, AgentWorldbookControlSnapshotEntry[]>;
} {
  if (!isPlainRecord(raw)) {
    return { selectionSignature: '', books: {} };
  }
  const selectionSignature = typeof raw['selectionSignature'] === 'string' ? raw['selectionSignature'] : '';
  const books: Record<string, AgentWorldbookControlSnapshotEntry[]> = {};
  const rawBooks = raw['books'];
  if (isPlainRecord(rawBooks)) {
    for (const [bookName, entries] of Object.entries(rawBooks)) {
      if (!Array.isArray(entries)) continue;
      const valid: AgentWorldbookControlSnapshotEntry[] = [];
      for (const item of entries) {
        if (!isPlainRecord(item)) continue;
        const uid = item['uid'];
        if (typeof uid !== 'number' && typeof uid !== 'string') continue;
        const previousTypeRaw = item['previousType'];
        const previousType: 'constant' | 'selective' =
          typeof previousTypeRaw === 'string' && previousTypeRaw.trim().toLowerCase() === 'constant'
            ? 'constant'
            : 'selective';
        valid.push({
          uid,
          takeoverStatus: 'applied',
          previousEnabled: item['previousEnabled'] !== false,
          previousKeys: toStringArray(item['previousKeys']),
          previousType,
        });
      }
      if (valid.length > 0) {
        books[bookName] = valid;
      }
    }
  }
  return { selectionSignature, books };
}

function parseCustomPromptMessages(raw: unknown): AiChatMessage[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: AiChatMessage[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const content = typeof item['content'] === 'string' ? item['content'].trim() : '';
    if (!content) continue;
    const roleRaw = typeof item['role'] === 'string' ? item['role'].trim().toLowerCase() : 'user';
    const role: AiChatMessage['role'] =
      roleRaw === 'system' ? 'system' : roleRaw === 'assistant' ? 'assistant' : 'user';
    out.push({ role, content });
  }
  return out.length > 0 ? out : undefined;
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
  private readonly settings: ISettingsDomain | undefined;
  private readonly aiGateway: IAiGateway | undefined;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly queue = new KeyedAsyncQueue();

  constructor(deps: AgentWorldbookEngineDeps) {
    this.host = deps.host;
    this.settings = deps.settings;
    this.aiGateway = deps.aiGateway;
    this.clock = deps.clock ?? SYSTEM_CLOCK;
    this.logger = deps.logger ?? NOOP_LOGGER;
  }

  private readControlConfig(): ResolvedAgentControlConfig {
    const section = this.settings?.getActiveProfile().sections['agentWorldbookControl'];
    if (!isPlainRecord(section)) {
      return {
        agentDecisionConcurrency: 1,
        maxSkillifyConcurrency: 1,
      };
    }

    const matchPresetId = (raw: unknown): string | undefined => {
      if (typeof raw !== 'string') return undefined;
      const trimmed = raw.trim();
      if (!trimmed) return undefined;
      const presets = this.settings?.listApiPresets() ?? [];
      const found = presets.find(p => p.id === trimmed || p.name === trimmed);
      return found ? found.id : trimmed;
    };

    const rawDecisionConc = Number(section['agentDecisionConcurrency']);
    const rawSkillifyConc = Number(section['maxSkillifyConcurrency']);
    const ctx = isPlainRecord(section['contextSettings']) ? section['contextSettings'] : null;
    const rawCandLimit = ctx ? Number(ctx['decisionWorldbookCandidateLimit']) : NaN;
    const rawRecentLimit = ctx ? Number(ctx['decisionRecentContextCharLimit']) : NaN;

    const prompts = isPlainRecord(section['promptTemplates']) ? section['promptTemplates'] : null;
    const decisionPromptSegments = parseCustomPromptMessages(
      section['decisionPromptSegments'] ?? prompts?.['decision'],
    );
    const skillifyPromptSegments = parseCustomPromptMessages(
      section['skillifyPromptSegments'] ?? prompts?.['skillify'],
    );

    const agentApiPreset = matchPresetId(section['agentApiPreset']);
    const agentSkillApiPreset = matchPresetId(section['agentSkillApiPreset']);

    return {
      ...(agentApiPreset ? { agentApiPreset } : {}),
      ...(agentSkillApiPreset ? { agentSkillApiPreset } : {}),
      agentDecisionConcurrency: Number.isFinite(rawDecisionConc) && rawDecisionConc > 0 ? Math.floor(rawDecisionConc) : 1,
      maxSkillifyConcurrency: Number.isFinite(rawSkillifyConc) && rawSkillifyConc > 0 ? Math.floor(rawSkillifyConc) : 1,
      ...(Number.isFinite(rawCandLimit) && rawCandLimit > 0 ? { decisionWorldbookCandidateLimit: Math.floor(rawCandLimit) } : {}),
      ...(Number.isFinite(rawRecentLimit) && rawRecentLimit > 0 ? { decisionRecentContextCharLimit: Math.floor(rawRecentLimit) } : {}),
      ...(decisionPromptSegments ? { decisionPromptSegments } : {}),
      ...(skillifyPromptSegments ? { skillifyPromptSegments } : {}),
    };
  }

  /**
   * Formats agent-selected skill worldbook entries into a clean prompt block
   * ready to inject into the main model request.
   */
  buildSelectedEntriesPromptBlock(selectedEntries: readonly CollectedWorldbookEntry[]): string {
    if (!selectedEntries || selectedEntries.length === 0) return '';
    const chunks: string[] = [];
    for (const item of selectedEntries) {
      const content = item.entry.content.trim();
      if (!content) continue;
      chunks.push(`[${item.bookName} | ${item.displayLabel}]\n${content}`);
    }
    if (chunks.length === 0) return '';
    return `<agentSelectedWorldbook>\n${chunks.join('\n\n')}\n</agentSelectedWorldbook>`;
  }

  /**
   * Temporarily enables selected entries as constant (blue-light) so the host
   * injects them for the upcoming main-model generation. Returns snapshots that
   * must be passed to `restoreTemporaryGreenlights()` afterwards.
   */
  async grantTemporaryGreenlights(
    selectedEntries: readonly CollectedWorldbookEntry[],
  ): Promise<TemporaryGreenlightSnapshot[]> {
    if (!this.host.isWorldbookAvailable() || selectedEntries.length === 0) {
      return [];
    }

    const byBook = new Map<string, CollectedWorldbookEntry[]>();
    for (const item of selectedEntries) {
      const list = byBook.get(item.bookName) ?? [];
      list.push(item);
      byBook.set(item.bookName, list);
    }

    const snapshots: TemporaryGreenlightSnapshot[] = [];
    for (const [bookName, items] of byBook.entries()) {
      await this.queue.enqueue(`book:${bookName}`, async () => {
        const rawBookName = await this.host.resolveRawWorldbookName(bookName);
        if (!rawBookName) return;
        const entries = await this.host.getWorldbookEntries(rawBookName);
        const uidSet = new Set(items.map(i => String(i.entry.uid)));
        const updates: WorldbookEntryRecord[] = [];
        for (const entry of entries) {
          if (!uidSet.has(String(entry.uid))) continue;
          snapshots.push({
            bookName: rawBookName,
            uid: entry.uid,
            previousEnabled: entry.enabled,
            previousConstant: entry.constant,
          });
          updates.push({
            ...entry,
            enabled: true,
            constant: true,
          });
        }
        if (updates.length > 0) {
          await this.host.setWorldbookEntries(rawBookName, updates);
        }
      });
    }
    return snapshots;
  }

  /**
   * Reverts entries previously enabled by `grantTemporaryGreenlights()`.
   */
  async restoreTemporaryGreenlights(
    snapshots: readonly TemporaryGreenlightSnapshot[],
  ): Promise<number> {
    if (!this.host.isWorldbookAvailable() || snapshots.length === 0) {
      return 0;
    }

    const byBook = new Map<string, TemporaryGreenlightSnapshot[]>();
    for (const snap of snapshots) {
      const list = byBook.get(snap.bookName) ?? [];
      list.push(snap);
      byBook.set(snap.bookName, list);
    }

    let restored = 0;
    for (const [bookName, items] of byBook.entries()) {
      restored += await this.queue.enqueue(`book:${bookName}`, async () => {
        const entries = await this.host.getWorldbookEntries(bookName);
        const snapByUid = new Map(items.map(s => [String(s.uid), s]));
        const updates: WorldbookEntryRecord[] = [];
        for (const entry of entries) {
          const snap = snapByUid.get(String(entry.uid));
          if (!snap) continue;
          updates.push({
            ...entry,
            enabled: snap.previousEnabled,
            constant: snap.previousConstant,
          });
        }
        if (updates.length === 0) return 0;
        const ok = await this.host.setWorldbookEntries(bookName, updates);
        return ok ? updates.length : 0;
      });
    }
    return restored;
  }

  /**
   * Takes over eligible enabled, non-constant, skillified, non-DB entries
   * across `bookNames`: embeds `AgentTakeoverMeta` recording original `enabled`,
   * `constant`, `keys`, disables the entries in-place, and persists the active
   * `agentWorldbookControlSnapshot` into settings.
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
    const snapshotUpdates: Array<{
      readonly requestedName: string;
      readonly resolvedName: string;
      readonly entries: AgentWorldbookControlSnapshotEntry[];
    }> = [];

    for (const bookName of targets) {
      const outcome = await this.queue.enqueue(`book:${bookName}`, async () => {
        if (!this.host.isWorldbookAvailable()) {
          return {
            updated: 0,
            skipped: 0,
            failed: 1,
            error: `Worldbook unavailable: ${bookName}`,
            resolvedName: undefined as string | undefined,
            snapshotEntries: undefined as AgentWorldbookControlSnapshotEntry[] | undefined,
          };
        }

        const rawBookName = await this.host.resolveRawWorldbookName(bookName);
        if (!rawBookName) {
          return {
            updated: 0,
            skipped: 0,
            failed: 1,
            error: `Worldbook not found: ${bookName}`,
            resolvedName: undefined as string | undefined,
            snapshotEntries: undefined as AgentWorldbookControlSnapshotEntry[] | undefined,
          };
        }

        const entries = await this.host.getWorldbookEntries(rawBookName);
        const toUpdate: WorldbookEntryRecord[] = [];
        const existingTakenOver: AgentWorldbookControlSnapshotEntry[] = [];
        const newlyTakenOver: AgentWorldbookControlSnapshotEntry[] = [];
        let localSkipped = 0;

        for (const entry of entries) {
          if (isDatabaseGeneratedEntry(entry)) {
            localSkipped += 1;
            continue;
          }

          const parsed = parseTakeoverMeta(entry.comment);
          if (parsed.unsupportedVersion) {
            localSkipped += 1;
            continue;
          }
          if (parsed.meta !== null) {
            existingTakenOver.push(toSnapshotEntryRecord(entry.uid, parsed.meta));
            localSkipped += 1;
            continue;
          }

          if (entry.enabled === false) {
            localSkipped += 1;
            continue;
          }

          // Only take over enabled non-constant (non-blue-light) entries that already have valid skill metadata.
          if (entry.constant === true) {
            localSkipped += 1;
            continue;
          }

          if (parseSkillMeta(entry.comment) === null) {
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
          newlyTakenOver.push(toSnapshotEntryRecord(entry.uid, meta));
        }

        if (toUpdate.length === 0) {
          return {
            updated: 0,
            skipped: localSkipped,
            failed: 0,
            error: undefined,
            resolvedName: rawBookName,
            snapshotEntries: existingTakenOver,
          };
        }

        const saved = await this.host.setWorldbookEntries(rawBookName, toUpdate);
        if (!saved) {
          return {
            updated: 0,
            skipped: localSkipped,
            failed: toUpdate.length,
            error: `Failed to save takeover updates for ${rawBookName}`,
            resolvedName: rawBookName,
            snapshotEntries: existingTakenOver,
          };
        }

        return {
          updated: toUpdate.length,
          skipped: localSkipped,
          failed: 0,
          error: undefined,
          resolvedName: rawBookName,
          snapshotEntries: [...existingTakenOver, ...newlyTakenOver],
        };
      });

      updated += outcome.updated;
      skipped += outcome.skipped;
      failed += outcome.failed;
      if (outcome.error) errors.push(outcome.error);
      if (outcome.resolvedName !== undefined && outcome.snapshotEntries !== undefined) {
        snapshotUpdates.push({
          requestedName: bookName,
          resolvedName: outcome.resolvedName,
          entries: outcome.snapshotEntries,
        });
      }
    }

    if (this.settings && snapshotUpdates.length > 0) {
      const isolationCode = this.settings.getActiveIsolationCode();
      const signature = [...targets].sort().join('|');
      const now = this.clock.now();
      await this.settings.withWrite(draft => {
        const profile = draft.profiles[isolationCode];
        if (!profile) return;
        const existing = readExistingSnapshotBooks(
          profile.sections[AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY],
        );
        const nextBooks: Record<string, AgentWorldbookControlSnapshotEntry[]> = {
          ...existing.books,
        };
        for (const item of snapshotUpdates) {
          if (item.requestedName !== item.resolvedName) {
            delete nextBooks[item.requestedName];
          }
          if (item.entries.length > 0) {
            nextBooks[item.resolvedName] = item.entries;
          } else {
            delete nextBooks[item.resolvedName];
          }
        }
        const hasAnyEntries = Object.values(nextBooks).some(list => list.length > 0);
        const snapshotRecord: AgentWorldbookControlSnapshotRecord = hasAnyEntries
          ? {
              active: true,
              selectionSignature: signature,
              updatedAt: now,
              books: nextBooks,
            }
          : {
              active: false,
              selectionSignature: '',
              updatedAt: now,
              books: {},
            };
        profile.sections[AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY] = snapshotRecord;
      });
    }

    return { ok: failed === 0, updated, skipped, failed, errors };
  }

  /**
   * Restores entries taken over with valid v1 `AgentTakeoverMeta`.
   * Unsupported versions and malformed takeover blocks are skipped untouched.
   * Removes restored entries from `agentWorldbookControlSnapshot`.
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
    const restoredUpdates: Array<{
      readonly requestedName: string;
      readonly resolvedName: string;
      readonly restoredUidSet: ReadonlySet<string>;
      readonly remainingEntries: AgentWorldbookControlSnapshotEntry[];
    }> = [];

    for (const bookName of targets) {
      const outcome = await this.queue.enqueue(`book:${bookName}`, async () => {
        if (!this.host.isWorldbookAvailable()) {
          return {
            updated: 0,
            skipped: 0,
            failed: 1,
            error: `Worldbook unavailable: ${bookName}`,
            resolvedName: undefined as string | undefined,
            restoredUidSet: undefined as ReadonlySet<string> | undefined,
            remainingEntries: undefined as AgentWorldbookControlSnapshotEntry[] | undefined,
          };
        }

        const rawBookName = await this.host.resolveRawWorldbookName(bookName);
        if (!rawBookName) {
          return {
            updated: 0,
            skipped: 0,
            failed: 1,
            error: `Worldbook not found: ${bookName}`,
            resolvedName: undefined as string | undefined,
            restoredUidSet: undefined as ReadonlySet<string> | undefined,
            remainingEntries: undefined as AgentWorldbookControlSnapshotEntry[] | undefined,
          };
        }

        const entries = await this.host.getWorldbookEntries(rawBookName);
        const toUpdate: WorldbookEntryRecord[] = [];
        const restoredUidSet = new Set<string>();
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
          restoredUidSet.add(String(entry.uid));
        }

        if (toUpdate.length === 0) {
          return {
            updated: 0,
            skipped: localSkipped,
            failed: 0,
            error: undefined,
            resolvedName: rawBookName,
            restoredUidSet: new Set<string>(),
            remainingEntries: [] as AgentWorldbookControlSnapshotEntry[],
          };
        }

        const saved = await this.host.setWorldbookEntries(rawBookName, toUpdate);
        if (!saved) {
          return {
            updated: 0,
            skipped: localSkipped,
            failed: toUpdate.length,
            error: `Failed to restore takeover entries for ${rawBookName}`,
            resolvedName: undefined as string | undefined,
            restoredUidSet: undefined as ReadonlySet<string> | undefined,
            remainingEntries: undefined as AgentWorldbookControlSnapshotEntry[] | undefined,
          };
        }

        return {
          updated: toUpdate.length,
          skipped: localSkipped,
          failed: 0,
          error: undefined,
          resolvedName: rawBookName,
          restoredUidSet,
          remainingEntries: [] as AgentWorldbookControlSnapshotEntry[],
        };
      });

      updated += outcome.updated;
      skipped += outcome.skipped;
      failed += outcome.failed;
      if (outcome.error) errors.push(outcome.error);
      if (outcome.resolvedName !== undefined && outcome.restoredUidSet !== undefined) {
        restoredUpdates.push({
          requestedName: bookName,
          resolvedName: outcome.resolvedName,
          restoredUidSet: outcome.restoredUidSet,
          remainingEntries: outcome.remainingEntries ?? [],
        });
      }
    }

    if (this.settings && restoredUpdates.length > 0) {
      const isolationCode = this.settings.getActiveIsolationCode();
      const now = this.clock.now();
      await this.settings.withWrite(draft => {
        const profile = draft.profiles[isolationCode];
        if (!profile) return;
        const existing = readExistingSnapshotBooks(
          profile.sections[AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY],
        );
        const nextBooks: Record<string, AgentWorldbookControlSnapshotEntry[]> = {
          ...existing.books,
        };
        for (const item of restoredUpdates) {
          for (const key of [item.requestedName, item.resolvedName]) {
            const currentList = nextBooks[key];
            if (!currentList) continue;
            const remaining =
              item.restoredUidSet.size > 0
                ? currentList.filter(e => !item.restoredUidSet.has(String(e.uid)))
                : item.remainingEntries;
            if (remaining.length > 0) {
              nextBooks[key] = remaining;
            } else {
              delete nextBooks[key];
            }
          }
        }
        const hasRemaining = Object.values(nextBooks).some(list => list.length > 0);
        const snapshotRecord: AgentWorldbookControlSnapshotRecord = hasRemaining
          ? {
              active: true,
              selectionSignature: existing.selectionSignature,
              updatedAt: now,
              books: nextBooks,
            }
          : {
              active: false,
              selectionSignature: '',
              updatedAt: now,
              books: {},
            };
        profile.sections[AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY] = snapshotRecord;
      });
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

    const controlCfg = this.readControlConfig();
    let updated = 0;
    let failed = 0;
    const errors: string[] = [];

    const outcomes = await mapWithBoundedConcurrency(
      targets,
      controlCfg.maxSkillifyConcurrency,
      async (entry, _idx, activeSignal) => {
        if (activeSignal?.aborted) {
          return { ok: false, error: `Aborted before skillifying entry ${entry.uid}` };
        }

        try {
          const displayLabel = buildWorldbookEntryDisplayLabel(entry);
          const userPayload = `Entry UID: ${entry.uid}\nTitle: ${displayLabel}\nKeys: ${entry.keys.join(', ')}\nContent:\n${entry.content}`;
          const messages: AiChatMessage[] = controlCfg.skillifyPromptSegments
            ? [
                ...controlCfg.skillifyPromptSegments,
                { role: 'user', content: userPayload },
              ]
            : [
                {
                  role: 'system',
                  content:
                    'Convert the worldbook entry into a concise skill descriptor. Respond ONLY with a JSON object: {"skillName": string, "summary": string, "triggers": string[]}.',
                },
                {
                  role: 'user',
                  content: userPayload,
                },
              ];

          const completion = await this.aiGateway!.complete({
            namespace: 'agent-skillify',
            role: 'agent',
            presetId: controlCfg.agentSkillApiPreset ?? controlCfg.agentApiPreset,
            signal: activeSignal,
            messages,
          });

          const parsed = extractJsonObject(completion.content);
          if (!parsed) {
            return { ok: false, error: `Invalid JSON response for entry ${entry.uid}` };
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
            return { ok: true, error: undefined };
          }
          return { ok: false, error: `Failed to persist skill meta for entry ${entry.uid}` };
        } catch (error) {
          return { ok: false, error: `Entry ${entry.uid}: ${formatErrorMessage(error)}` };
        }
      },
      signal,
    );

    for (const outcome of outcomes) {
      if (outcome.ok) {
        updated += 1;
      } else {
        failed += 1;
        if (outcome.error) errors.push(outcome.error);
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

    const controlCfg = this.readControlConfig();
    const limitedCandidates =
      controlCfg.decisionWorldbookCandidateLimit !== undefined
        ? skillCandidates.slice(0, controlCfg.decisionWorldbookCandidateLimit)
        : skillCandidates;

    const recentContextText = request.recentContext
      ? controlCfg.decisionRecentContextCharLimit !== undefined
        ? request.recentContext.slice(-controlCfg.decisionRecentContextCharLimit)
        : request.recentContext
      : '';

    const catalogLines = limitedCandidates.map(item =>
      `- uid="${item.entry.uid}" | book="${item.bookName}" | skill="${item.meta.skillName}" | triggers=[${item.meta.triggers.join(', ')}] | summary="${item.meta.summary}"`,
    );

    const userMessageContent = [
      `User input:\n${request.userInput}`,
      recentContextText ? `Recent context:\n${recentContextText}` : '',
      `Available skills:\n${catalogLines.join('\n')}`,
    ]
      .filter(Boolean)
      .join('\n\n');

    const messages: AiChatMessage[] = controlCfg.decisionPromptSegments
      ? [
          ...controlCfg.decisionPromptSegments,
          { role: 'user', content: userMessageContent },
        ]
      : [
          {
            role: 'system',
            content:
              'You decide which skillified worldbook entries are relevant and whether generation should proceed (greenlight). Respond ONLY with JSON: {"selectedUids": string[], "greenlight": boolean, "reasoning": string}.',
          },
          {
            role: 'user',
            content: userMessageContent,
          },
        ];

    try {
      const completion = await this.aiGateway.complete({
        namespace: 'agent-decision',
        role: 'agent',
        presetId: controlCfg.agentApiPreset,
        signal: request.signal,
        messages,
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
