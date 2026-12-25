import { describe, expect, it, vi } from 'vitest';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '../../../src/domain/contracts';
import { resolveScopeGuardTarget } from '../../../src/domain/ai/scope-guard';
import {
  OutlineValidationError,
  parseOutlineFromAiResponse,
  planContinuationStageOutline,
  validateStageOutline,
} from '../../../src/domain/continuation';
import type { StageOutline } from '../../../src/domain/m5-contracts';

function createMockAiGateway(
  handler: (req: AiCompletionRequest) => Promise<AiCompletionResult> | AiCompletionResult,
): IAiGateway {
  return {
    complete: vi.fn(async (req: AiCompletionRequest) => handler(req)),
    testConnection: vi.fn(async () => ({ ok: true, latencyMs: 1, model: 'mock' })),
    fetchOpencodeGoUsage: vi.fn(async () => null),
    getCallLogs: vi.fn(() => []),
    clearCallLogs: vi.fn(),
    dispose: vi.fn(),
  };
}

function makeCompletion(content: string): AiCompletionResult {
  return {
    content,
    model: 'mock-model',
    protocol: 'openai',
    durationMs: 10,
    logId: 'log-1',
  };
}

describe('outline-planner', () => {
  describe('validateStageOutline', () => {
    it('accepts a valid stage outline', () => {
      const outline: StageOutline = {
        stageIndex: 0,
        title: 'Arrival at the Gate',
        goal: 'Introduce the city tensions',
        beats: ['Enter market', 'Overhear guards'],
        targetTurns: 2,
        status: 'awaiting_review',
      };
      expect(validateStageOutline(outline)).toEqual({ valid: true, errors: [] });
    });

    it('reports all validation errors for invalid outlines', () => {
      const invalid: StageOutline = {
        stageIndex: -1,
        title: '   ',
        goal: '',
        beats: ['  ', ''],
        targetTurns: 0,
        status: 'awaiting_review',
      };
      const result = validateStageOutline(invalid);
      expect(result.valid).toBe(false);
      expect(result.errors.length).toBe(5);
      expect(result.errors.some((e) => e.includes('stageIndex'))).toBe(true);
      expect(result.errors.some((e) => e.includes('title'))).toBe(true);
      expect(result.errors.some((e) => e.includes('goal'))).toBe(true);
      expect(result.errors.some((e) => e.includes('beats'))).toBe(true);
      expect(result.errors.some((e) => e.includes('targetTurns'))).toBe(true);
    });
  });

  describe('parseOutlineFromAiResponse', () => {
    it('parses fenced JSON outlines cleanly', () => {
      const raw = [
        'Here is your stage plan:',
        '```json',
        JSON.stringify({
          title: 'The Archive Break-In',
          goal: 'Recover the ledger before dawn',
          beats: ['Scout courtyard', 'Disable lantern lock', 'Extract ledger'],
          target_turns: 3,
        }),
        '```',
      ].join('\n');

      const parsed = parseOutlineFromAiResponse(raw, 1);
      expect(parsed).toEqual({
        stageIndex: 1,
        title: 'The Archive Break-In',
        goal: 'Recover the ledger before dawn',
        beats: ['Scout courtyard', 'Disable lantern lock', 'Extract ledger'],
        targetTurns: 3,
        status: 'awaiting_review',
      });
    });

    it('parses raw JSON object and preserves invalid targetTurns for validator', () => {
      const raw = JSON.stringify({
        title: 'Broken Turn Count',
        goal: 'Test validator catching bad count',
        beats: ['Beat A'],
        targetTurns: 0,
      });

      const parsed = parseOutlineFromAiResponse(raw, 0);
      expect(parsed).not.toBeNull();
      expect(parsed?.targetTurns).toBe(0);
      expect(validateStageOutline(parsed!).valid).toBe(false);
    });

    it('parses structured English markdown outlines', () => {
      const raw = [
        '## Stage 2: Harbor Confrontation',
        '**Goal**: Force the smuggler to reveal the buyer',
        'Target Turns: 4',
        '### Beats',
        '- Corner the skiff at pier 7',
        '- Confrontation on the dock',
        '- Escape alarm sounds',
      ].join('\n');

      const parsed = parseOutlineFromAiResponse(raw, 2);
      expect(parsed).toEqual({
        stageIndex: 2,
        title: 'Harbor Confrontation',
        goal: 'Force the smuggler to reveal the buyer',
        beats: [
          'Corner the skiff at pier 7',
          'Confrontation on the dock',
          'Escape alarm sounds',
        ],
        targetTurns: 4,
        status: 'awaiting_review',
      });
    });

    it('parses structured Chinese markdown outlines', () => {
      const raw = [
        '标题：古塔夜探',
        '目标：查明钟声异响的来源',
        '预计轮数：2',
        '剧情节拍：',
        '1. 潜入塔底暗门',
        '2. 发现残破星象仪',
      ].join('\n');

      const parsed = parseOutlineFromAiResponse(raw, 0);
      expect(parsed).toEqual({
        stageIndex: 0,
        title: '古塔夜探',
        goal: '查明钟声异响的来源',
        beats: ['潜入塔底暗门', '发现残破星象仪'],
        targetTurns: 2,
        status: 'awaiting_review',
      });
    });

    it('returns null for empty or unstructured responses', () => {
      expect(parseOutlineFromAiResponse('', 0)).toBeNull();
      expect(parseOutlineFromAiResponse('   \n  ', 0)).toBeNull();
      expect(parseOutlineFromAiResponse('Just chatting without any outline.', 0)).toBeNull();
    });
  });

  describe('planContinuationStageOutline', () => {
    it('calls aiGateway with cont-<sessionId> namespace and role continuation', async () => {
      let capturedReq: AiCompletionRequest | undefined;
      const aiGateway = createMockAiGateway((req) => {
        capturedReq = req;
        return makeCompletion(
          JSON.stringify({
            title: 'Opening Investigation',
            goal: 'Establish the clue trail',
            beats: ['Inspect room', 'Interview witness'],
            targetTurns: 2,
          }),
        );
      });

      const controller = new AbortController();
      const outline = await planContinuationStageOutline({
        sessionId: 'sess-42',
        stageIndex: 0,
        prompt: 'Plan the opening investigation stage.',
        materialsText: '### Clue\nBroken seal',
        aiGateway,
        signal: controller.signal,
      });

      expect(capturedReq?.namespace).toBe('cont-sess-42');
      expect(resolveScopeGuardTarget(capturedReq?.namespace)).toBe('continuation');
      expect(capturedReq?.role).toBe('continuation');
      expect(capturedReq?.signal).toBe(controller.signal);
      expect(capturedReq?.messages.some((m) => m.content.includes('Broken seal'))).toBe(true);

      expect(outline).toEqual({
        stageIndex: 0,
        title: 'Opening Investigation',
        goal: 'Establish the clue trail',
        beats: ['Inspect room', 'Interview witness'],
        targetTurns: 2,
        status: 'awaiting_review',
      });
    });

    it('throws OutlineValidationError on unparseable or invalid AI response', async () => {
      const unparseableGateway = createMockAiGateway(() => makeCompletion('no structure here'));
      await expect(
        planContinuationStageOutline({
          sessionId: 's1',
          stageIndex: 0,
          prompt: 'Plan',
          aiGateway: unparseableGateway,
        }),
      ).rejects.toBeInstanceOf(OutlineValidationError);

      const invalidGateway = createMockAiGateway(() =>
        makeCompletion(
          JSON.stringify({
            title: 'Missing Goal',
            goal: '',
            beats: ['Only beat'],
            targetTurns: 1,
          }),
        ),
      );
      await expect(
        planContinuationStageOutline({
          sessionId: 's2',
          stageIndex: 0,
          prompt: 'Plan',
          aiGateway: invalidGateway,
        }),
      ).rejects.toThrow(/goal/i);
    });

    it('parses d681465c XML outline tags and forwards presetId & custom outlinePrompt', async () => {
      let capturedReq: AiCompletionRequest | undefined;
      const aiGateway = createMockAiGateway((req) => {
        capturedReq = req;
        return makeCompletion([
          '<thinking>先规划两个节点</thinking>',
          '<stage_title>暗夜潜行</stage_title>',
          '<stage_goal>潜入档案馆取出密信</stage_goal>',
          '<node>',
          '  <node_title>外围渗透</node_title>',
          '  <node_goal>避开守卫</node_goal>',
          '  <turn pacing="setup" function="preparation" mainline="step" time="same_day">翻越西侧矮墙</turn>',
          '  <turn pacing="pressure" function="conflict" mainline="step" time="continuous">撬开侧门暗锁</turn>',
          '</node>',
        ].join('\n'));
      });

      const outline = await planContinuationStageOutline({
        sessionId: 'xml-1',
        stageIndex: 0,
        prompt: '规划阶段',
        outlinePrompt: '自定义大纲系统提示词',
        presetId: 'preset-outline-1',
        aiGateway,
      });

      expect(capturedReq?.presetId).toBe('preset-outline-1');
      expect(capturedReq?.messages[0]?.content).toBe('自定义大纲系统提示词');
      expect(outline.title).toBe('暗夜潜行');
      expect(outline.goal).toBe('潜入档案馆取出密信');
      expect(outline.beats).toEqual(['外围渗透: 翻越西侧矮墙', '外围渗透: 撬开侧门暗锁']);
      expect(outline.targetTurns).toBe(2);
    });
  });
});
