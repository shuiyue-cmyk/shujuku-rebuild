import { settings_ACU } from '../runtime/state-manager';
import { saveSettings_ACU, type SaveSettingsResult_ACU } from '../settings/settings-service';
import { getLorebookEntries_ACU } from '../../data/gateways/worldbook-gateway';
import {
  addAuxWorldbookToCurrentCharacter_ACU,
  getCurrentSingleCharacter_ACU,
  listWorldbookNamesLive_ACU,
  loadWorldbookFile_ACU,
  saveWorldbookFile_ACU,
  type AuxWorldbookBindResult_ACU,
} from '../../data/gateways/worldbook-file-gateway';
import { isWorldbookEntrySkillifyCandidate_ACU } from './agent-skillify-service';
import { hasUsableWorldbookSkillMeta_ACU } from './agent-worldbook-skill-meta';
import { isDatabaseGeneratedLorebookEntry_ACU } from '../worldbook/worldbook-placeholder-classification';
import { createAgentTakeoverMetaPattern_ACU, stripAgentTakeoverMetaBlockLoose_ACU } from '../../shared/agent-worldbook-comment';

const FAVORITE_WORLDBOOKS_KEY_ACU = 'agentFavoriteWorldbooks';

export interface FavoriteWorldbookSkillStatus_ACU {
  bookName: string;
  exists: boolean;
  candidateCount: number;
  skilledCount: number;
}

export type FavoriteExistingCopyDecision_ACU = 'keep' | 'overwrite' | 'skip';

export interface FavoriteMountItemResult_ACU {
  sourceName: string;
  targetName: string;
  copy: 'created' | 'overwritten' | 'kept' | 'skipped' | 'failed';
  binding: AuxWorldbookBindResult_ACU | 'failed' | 'not_attempted';
  reason?: string;
}

export type FavoriteMountResult_ACU =
  | { ok: true; characterName: string; results: FavoriteMountItemResult_ACU[] }
  | { ok: false; reason: 'no_character' };

export function normalizeFavoriteWorldbookNames_ACU(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw
    .filter((name): name is string => typeof name === 'string')
    .map(name => name.trim())
    .filter(Boolean))];
}

export function readFavoriteWorldbookNames_ACU(): string[] {
  return normalizeFavoriteWorldbookNames_ACU((settings_ACU as any)?.[FAVORITE_WORLDBOOKS_KEY_ACU]);
}

export interface FavoriteWorldbookWriteResult_ACU {
  names: string[];
  saved: boolean;
  error?: string;
}

export function writeFavoriteWorldbookNames_ACU(names: unknown): FavoriteWorldbookWriteResult_ACU {
  const normalized = normalizeFavoriteWorldbookNames_ACU(names);
  const previous = readFavoriteWorldbookNames_ACU();
  (settings_ACU as any)[FAVORITE_WORLDBOOKS_KEY_ACU] = normalized;
  const rollback_ACU = (): void => { (settings_ACU as any)[FAVORITE_WORLDBOOKS_KEY_ACU] = previous; };
  let saveResult: SaveSettingsResult_ACU;
  try {
    saveResult = saveSettings_ACU();
  } catch (error) {
    rollback_ACU();
    return { names: previous, saved: false, error: errorText_ACU(error) };
  }
  if (!saveResult.saved) {
    rollback_ACU();
    return { names: previous, saved: false, error: saveResult.error || saveResult.warning || '保存设置失败。' };
  }
  return { names: normalized, saved: true };
}

function sanitizeWorldbookNamePart_ACU(text: string): string {
  return String(text || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .trim()
    .replace(/[.\s]+$/, '');
}

export function buildMountedWorldbookName_ACU(characterName: string, bookName: string): string {
  return `${sanitizeWorldbookNamePart_ACU(bookName)}-${sanitizeWorldbookNamePart_ACU(characterName)}`;
}

function isAgentRuntimeEntry_ACU(entry: Record<string, any>): boolean {
  const comment = String(entry?.comment ?? '').trim();
  return comment.startsWith('TavernDB-ACU-') || isDatabaseGeneratedLorebookEntry_ACU(entry);
}

function readTakeoverMeta_ACU(comment: string): { previousEnabled?: unknown; previousType?: unknown } | null {
  const match = createAgentTakeoverMetaPattern_ACU().exec(comment);
  if (!match) return null;
  try {
    const meta = JSON.parse(match[1].trim());
    return meta?.version === 1 && meta?.kind === 'agent_worldbook_takeover' ? meta : null;
  } catch {
    return null;
  }
}

function restoreTakeoverBaseline_ACU(entry: Record<string, any>): void {
  const comment = String(entry.comment ?? '');
  if (!createAgentTakeoverMetaPattern_ACU().test(comment)) return;
  const meta = readTakeoverMeta_ACU(comment);
  entry.comment = stripAgentTakeoverMetaBlockLoose_ACU(comment);
  if (!meta) return;
  entry.disable = meta.previousEnabled === false;
  const previousType = typeof meta.previousType === 'string' ? meta.previousType.trim().toLowerCase() : '';
  if (entry.constant === true && previousType && previousType !== 'constant') {
    entry.constant = false;
    if (previousType === 'vectorized') entry.vectorized = true;
  }
}

export function buildFavoriteWorldbookCopyData_ACU(data: Record<string, any>): Record<string, any> {
  const copy = structuredClone(data);
  const entries = copy?.entries && typeof copy.entries === 'object' ? copy.entries : {};
  copy.entries = Object.fromEntries(Object.entries(entries)
    .filter(([, entry]) => entry && typeof entry === 'object' && !isAgentRuntimeEntry_ACU(entry as Record<string, any>)));
  for (const entry of Object.values<Record<string, any>>(copy.entries)) restoreTakeoverBaseline_ACU(entry);
  return copy;
}

export async function readFavoriteWorldbookSkillStatus_ACU(bookName: string): Promise<FavoriteWorldbookSkillStatus_ACU> {
  const names = await listWorldbookNamesLive_ACU();
  if (!names.includes(bookName)) return { bookName, exists: false, candidateCount: 0, skilledCount: 0 };
  const candidates = (await getLorebookEntries_ACU(bookName)).filter(entry => isWorldbookEntrySkillifyCandidate_ACU(entry));
  return {
    bookName,
    exists: true,
    candidateCount: candidates.length,
    skilledCount: candidates.filter(entry => hasUsableWorldbookSkillMeta_ACU(entry?.comment)).length,
  };
}

function errorText_ACU(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function mountFavoriteWorldbooksToCurrentCharacter_ACU(
  bookNames: string[],
  options: { resolveExisting: (targetName: string, sourceName: string) => Promise<FavoriteExistingCopyDecision_ACU> },
): Promise<FavoriteMountResult_ACU> {
  const character = getCurrentSingleCharacter_ACU();
  if (!character) return { ok: false, reason: 'no_character' };

  const results: FavoriteMountItemResult_ACU[] = [];
  for (const sourceName of normalizeFavoriteWorldbookNames_ACU(bookNames)) {
    const targetName = buildMountedWorldbookName_ACU(character.name, sourceName);
    const item: FavoriteMountItemResult_ACU = { sourceName, targetName, copy: 'failed', binding: 'not_attempted' };
    results.push(item);
    try {
      const existingNames = await listWorldbookNamesLive_ACU();
      let decision: FavoriteExistingCopyDecision_ACU | 'create' = 'create';
      if (existingNames.includes(targetName)) decision = await options.resolveExisting(targetName, sourceName);
      if (decision === 'skip') {
        item.copy = 'skipped';
        continue;
      }
      if (decision === 'keep') {
        item.copy = 'kept';
      } else {
        const source = existingNames.includes(sourceName) ? await loadWorldbookFile_ACU(sourceName) : null;
        if (!source) {
          item.reason = `找不到常用世界书「${sourceName}」，可能已被删除或改名。`;
          continue;
        }
        await saveWorldbookFile_ACU(targetName, buildFavoriteWorldbookCopyData_ACU(source));
        if (!(await listWorldbookNamesLive_ACU()).includes(targetName)) {
          item.reason = `副本「${targetName}」保存后没有出现在世界书列表里。`;
          continue;
        }
        item.copy = decision === 'overwrite' ? 'overwritten' : 'created';
      }
    } catch (error) {
      item.reason = errorText_ACU(error);
      continue;
    }
    try {
      item.binding = await addAuxWorldbookToCurrentCharacter_ACU(character, targetName);
    } catch (error) {
      item.binding = 'failed';
      item.reason = errorText_ACU(error);
    }
  }
  return { ok: true, characterName: character.name, results };
}
