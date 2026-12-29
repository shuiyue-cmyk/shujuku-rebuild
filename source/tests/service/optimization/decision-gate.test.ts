/**
 * tests/service/optimization/decision-gate.test.ts
 * 正文替换「替换前判定」：统一决策模型 API 预设的请求、免密自定义、结果解读与失败兜底。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  settings: {
    dataIsolationCode: '',
    decisionApiPresets: [] as any[],
    decisionApiPresetsMigrationVersion: 1,
    contentOptimizationSettings: {} as any,
  },
}));
vi.mock('../../../src/service/runtime/state-manager', () => ({ settings_ACU: h.settings }));

import {
  DECISION_API_URL_ACU,
  DEFAULT_DECISION_MODEL_ACU,
  DEFAULT_SILICONFLOW_DECISION_MODEL_ACU,
  SILICONFLOW_DECISION_API_URL_ACU,
  SILICONFLOW_DECISION_MODELS_ACU,
  hasActiveDecisionKey_ACU,
  buildDecisionRequestBody_ACU,
  fetchDecisionModels_ACU,
  interpretDecisionResponse_ACU,
  judgeContentForAutoReplace_ACU,
  normalizeDecisionGateSettings_ACU,
  requestContentDecision_ACU,
} from '../../../src/service/optimization/decision-gate';

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as any;
}

function choiceAnswer(choice: string, good: number) {
  return {
    model: 'typesafe/jev-1.13-20260917',
    answers: { quality: { type: 'choice', choice, confidence: 0.5, probabilities: { 好: good, 不好: 1 - good } } },
    usage: { input_tokens: 10, output_tokens: 0, cost: 0 },
  };
}

function setPresets(presets: any[]) {
  h.settings.decisionApiPresets = presets;
}

beforeEach(() => {
  h.settings.dataIsolationCode = '';
  h.settings.decisionApiPresets = [];
  h.settings.decisionApiPresetsMigrationVersion = 1;
  h.settings.contentOptimizationSettings = {};
});

describe('normalizeDecisionGateSettings_ACU', () => {
  it('缺省时关闭、未绑定预设、门槛 50', () => {
    expect(normalizeDecisionGateSettings_ACU(undefined)).toEqual({
      enabled: false,
      decisionPresetId: '',
      threshold: 50,
    });
  });

  it('门槛夹到 0–100 并取整，decisionPresetId 去首尾空白', () => {
    expect(normalizeDecisionGateSettings_ACU({ enabled: true, decisionPresetId: ' dp_1 ', threshold: 140 }))
      .toEqual({ enabled: true, decisionPresetId: 'dp_1', threshold: 100 });
    expect(normalizeDecisionGateSettings_ACU({ threshold: -3 }).threshold).toBe(0);
    expect(normalizeDecisionGateSettings_ACU({ threshold: '72.6' }).threshold).toBe(73);
  });
});

describe('buildDecisionRequestBody_ACU', () => {
  it('问「这篇文章写得好不好」，选项只有「好」「不好」', () => {
    const body = buildDecisionRequestBody_ACU('typesafe/jev-1.13', '正文');
    expect(body.model).toBe('typesafe/jev-1.13');
    expect(body.state).toBe('正文');
    const question = body.questions.quality;
    expect(question.type).toBe('choice');
    expect(question.instructions).toContain('这篇文章写得好不好');
    expect(Object.keys(question.criteria)).toEqual(['好', '不好']);
  });
});

describe('interpretDecisionResponse_ACU', () => {
  it('「好」的概率达到门槛才替换', () => {
    expect(interpretDecisionResponse_ACU(choiceAnswer('好', 0.8), 50))
      .toMatchObject({ kind: 'decided', replace: true, choice: '好', goodProbability: 0.8 });
    expect(interpretDecisionResponse_ACU(choiceAnswer('好', 0.6), 70))
      .toMatchObject({ kind: 'decided', replace: false, goodProbability: 0.6 });
    expect(interpretDecisionResponse_ACU(choiceAnswer('不好', 0.2), 50))
      .toMatchObject({ kind: 'decided', replace: false, choice: '不好' });
  });

  it('没给概率时按所选项计 0 / 1', () => {
    const payload = { answers: { quality: { type: 'choice', choice: '好' } } };
    expect(interpretDecisionResponse_ACU(payload, 50)).toMatchObject({ kind: 'decided', replace: true, goodProbability: 1 });
  });

  it('概率以数组形式返回也能读取', () => {
    const payload = { answers: { quality: { type: 'choice', choice: '不好', probabilities: [
      { choice: '好', probability: 0.45 }, { choice: '不好', probability: 0.55 },
    ] } } };
    expect(interpretDecisionResponse_ACU(payload, 40)).toMatchObject({ kind: 'decided', replace: true, goodProbability: 0.45 });
  });

  it('答非所问时报错，而不是当成「不好」', () => {
    expect(interpretDecisionResponse_ACU({ answers: {} }, 50).kind).toBe('error');
    expect(interpretDecisionResponse_ACU({ answers: { quality: { choice: 'maybe' } } }, 50).kind).toBe('error');
  });
});

describe('requestContentDecision_ACU', () => {
  const orPreset = { id: 'dp_or', name: 'OR判定', provider: 'openrouter', apiKey: 'sk-or-test', model: 'm/x' };
  const settings = normalizeDecisionGateSettings_ACU({ enabled: true, decisionPresetId: 'dp_or', threshold: 50 });

  it('直连 OpenRouter 决策接口并带上 key', async () => {
    setPresets([orPreset]);
    const fetchImpl = vi.fn(async () => jsonResponse(200, choiceAnswer('好', 0.9)));
    const verdict = await requestContentDecision_ACU('一段正文', settings, { fetch: fetchImpl });

    expect(verdict).toMatchObject({ kind: 'decided', replace: true });
    const [url, init] = fetchImpl.mock.calls[0] as any[];
    expect(url).toBe(DECISION_API_URL_ACU);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.credentials).toBe('omit');
    expect(init.headers.Authorization).toBe('Bearer sk-or-test');
    expect(JSON.parse(init.body)).toMatchObject({ model: 'm/x', state: '一段正文' });
  });

  it('免密合法自定义接口能发请求且不发送认证头', async () => {
    setPresets([{ id: 'dp_local', name: '本地判定', provider: 'custom', customUrl: 'http://127.0.0.1:8080/v1/systemone', apiKey: '', model: 'local-m' }]);
    const fetchImpl = vi.fn(async () => jsonResponse(200, choiceAnswer('好', 0.8)));
    const verdict = await requestContentDecision_ACU('一段正文', { enabled: true, decisionPresetId: 'dp_local', threshold: 50 }, { fetch: fetchImpl });
    expect(verdict).toMatchObject({ kind: 'decided', replace: true });
    const [url, init] = fetchImpl.mock.calls[0] as any[];
    expect(url).toBe('http://127.0.0.1:8080/v1/systemone');
    expect(init.headers.Authorization).toBeUndefined();
    expect(hasActiveDecisionKey_ACU({ decisionPresetId: 'dp_local' })).toBe(true);
  });

  it('未绑定或预设缺失时不发请求，直接报错', async () => {
    const fetchImpl = vi.fn();
    expect((await requestContentDecision_ACU('正文', { enabled: true, decisionPresetId: '', threshold: 50 }, { fetch: fetchImpl })).kind).toBe('error');
    expect((await requestContentDecision_ACU('正文', { enabled: true, decisionPresetId: 'missing', threshold: 50 }, { fetch: fetchImpl })).kind).toBe('error');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('接口报错时带回状态码与原因，并去掉回显的 Key', async () => {
    setPresets([orPreset]);
    const fetchImpl = vi.fn(async () => jsonResponse(401, { error: { code: 401, message: 'invalid api key sk-abcdefghijklmnopqrstuvwxyz123456' } }));
    const verdict = await requestContentDecision_ACU('正文', settings, { fetch: fetchImpl });
    expect((verdict as any).message).toContain('HTTP 401');
    expect((verdict as any).message).not.toContain('abcdefghijklmnopqrstuvwxyz123456');

    const failing = vi.fn(async () => { throw new Error('proxy rejected key sk-abcdefghijklmnopqrstuvwxyz123456'); });
    const failed = await requestContentDecision_ACU('正文', settings, { fetch: failing });
    expect((failed as any).message).not.toContain('abcdefghijklmnopqrstuvwxyz123456');
  });

  it('网络异常与超时都返回错误，不抛出', async () => {
    setPresets([orPreset]);
    const failing = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    expect((await requestContentDecision_ACU('正文', settings, { fetch: failing })).kind).toBe('error');

    const hanging = vi.fn((_url: string, init: any) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const verdict = await requestContentDecision_ACU('正文', settings, { fetch: hanging as any, timeoutMs: 5 });
    expect(verdict.kind).toBe('error');
    expect((verdict as any).message).toContain('超时');
  });
});

describe('fetchDecisionModels_ACU', () => {
  it('只取决策类模型，标出免费版', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { data: [
      { id: 'typesafe/jev-1.13', name: 'TypeSafe: Jev 1.13', architecture: { output_modalities: ['decisions'] }, pricing: { prompt: '0.000000042' } },
      { id: 'inception/mercury-decide:free', name: 'Inception: Mercury Decide (free)', architecture: { output_modalities: ['decisions'] }, pricing: { prompt: '0' } },
      { id: 'some/chat-model', name: 'Chat', architecture: { output_modalities: ['text'] }, pricing: { prompt: '0.000001' } },
    ] }));

    const models = await fetchDecisionModels_ACU({ fetch: fetchImpl });

    expect(models).toEqual([
      { id: 'typesafe/jev-1.13', name: 'TypeSafe: Jev 1.13', free: false },
      { id: 'inception/mercury-decide:free', name: 'Inception: Mercury Decide (free)', free: true },
    ]);
  });

  it('只有价格明确全为 0 才标免费；价格缺失或按次收费都不算', async () => {
    const decisions = { output_modalities: ['decisions'] };
    const fetchImpl = vi.fn(async () => jsonResponse(200, { data: [
      { id: 'a/free', name: 'A', architecture: decisions, pricing: { prompt: '0', completion: '0' } },
      { id: 'b/unknown', name: 'B', architecture: decisions, pricing: { prompt: null } },
      { id: 'c/empty', name: 'C', architecture: decisions, pricing: { prompt: '' } },
      { id: 'd/per-request', name: 'D', architecture: decisions, pricing: { prompt: '0', request: '0.001' } },
      { id: 'e/none', name: 'E', architecture: decisions },
    ] }));
    const models = await fetchDecisionModels_ACU({ fetch: fetchImpl });
    expect(models.filter(model => model.free).map(model => model.id)).toEqual(['a/free']);
  });
});

describe('judgeContentForAutoReplace_ACU', () => {
  it('开关关闭或预设未就绪时不发请求', async () => {
    setPresets([{ id: 'dp_or', name: 'OR', provider: 'openrouter', apiKey: 'sk-or-x', model: DEFAULT_DECISION_MODEL_ACU }]);
    h.settings.contentOptimizationSettings = { decisionGate: { enabled: false, decisionPresetId: 'dp_or' } };
    const fetchImpl = vi.fn();
    expect(await judgeContentForAutoReplace_ACU('正文', { fetch: fetchImpl })).toEqual({ kind: 'disabled' });

    h.settings.contentOptimizationSettings = { decisionGate: { enabled: true, decisionPresetId: '' } };
    expect(await judgeContentForAutoReplace_ACU('正文', { fetch: fetchImpl })).toEqual({ kind: 'disabled' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('送去判定的正文去掉 MVU 变量块，免得变量数据干扰判断', async () => {
    setPresets([{ id: 'dp_or', name: 'OR', provider: 'openrouter', apiKey: 'sk-or-x', model: DEFAULT_DECISION_MODEL_ACU }]);
    h.settings.contentOptimizationSettings = { decisionGate: { enabled: true, decisionPresetId: 'dp_or', threshold: 50 } };
    const fetchImpl = vi.fn(async () => jsonResponse(200, choiceAnswer('好', 0.7)));

    const verdict = await judgeContentForAutoReplace_ACU('她推开门。\n\n<UpdateVariable>_.set("a", 1, 2);</UpdateVariable>', { fetch: fetchImpl });

    expect(verdict).toMatchObject({ kind: 'decided', replace: true });
    const body = JSON.parse((fetchImpl.mock.calls[0] as any[])[1].body);
    expect(body.state).toBe('她推开门。');
    expect(body.model).toBe(DEFAULT_DECISION_MODEL_ACU);
  });

  it('外部取消返回 cancelled', async () => {
    setPresets([{ id: 'dp_or', name: 'OR', provider: 'openrouter', apiKey: 'sk-or-x', model: DEFAULT_DECISION_MODEL_ACU }]);
    h.settings.contentOptimizationSettings = { decisionGate: { enabled: true, decisionPresetId: 'dp_or', threshold: 50 } };
    const hanging = vi.fn((_url: string, init: any) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const controller = new AbortController();
    const pending = judgeContentForAutoReplace_ACU('正文内容', { fetch: hanging as any, signal: controller.signal });
    controller.abort();
    expect(await pending).toEqual({ kind: 'cancelled' });
  });

  it('硅基流动预设直连硅基流动接口且默认模型在内置列表里', async () => {
    expect(SILICONFLOW_DECISION_MODELS_ACU.map(model => model.id)).toContain(DEFAULT_SILICONFLOW_DECISION_MODEL_ACU);
    setPresets([{ id: 'dp_sf', name: 'SF', provider: 'siliconflow', apiKey: 'sk-sf', model: DEFAULT_SILICONFLOW_DECISION_MODEL_ACU }]);
    h.settings.contentOptimizationSettings = { decisionGate: { enabled: true, decisionPresetId: 'dp_sf', threshold: 50 } };
    const fetchImpl = vi.fn(async () => jsonResponse(200, choiceAnswer('不好', 0.2)));
    expect(await judgeContentForAutoReplace_ACU('正文内容', { fetch: fetchImpl })).toMatchObject({ kind: 'decided', replace: false });
    expect((fetchImpl.mock.calls[0] as any[])[0]).toBe(SILICONFLOW_DECISION_API_URL_ACU);
  });
});

describe('复审修正：边界、超时与响应体', () => {
  const stalledBody = () => ({ ok: true, status: 200, json: () => new Promise(() => {}) } as any);

  it('门槛清空 / 为 null 时回到 50', () => {
    expect(normalizeDecisionGateSettings_ACU({ threshold: '' }).threshold).toBe(50);
    expect(normalizeDecisionGateSettings_ACU({ threshold: null }).threshold).toBe(50);
    expect(normalizeDecisionGateSettings_ACU({ threshold: '  ' }).threshold).toBe(50);
  });

  it('概率恰好等于门槛时算达到', () => {
    expect(interpretDecisionResponse_ACU(choiceAnswer('好', 0.57), 57)).toMatchObject({ replace: true });
    expect(interpretDecisionResponse_ACU(choiceAnswer('不好', 0.29), 29)).toMatchObject({ replace: true });
    expect(interpretDecisionResponse_ACU(choiceAnswer('不好', 0.28), 29)).toMatchObject({ replace: false });
  });

  it('响应头到了、响应体卡住：按超时报错', async () => {
    setPresets([{ id: 'dp_or', name: 'OR', provider: 'openrouter', apiKey: 'sk-or-x', model: 'm' }]);
    const settings = normalizeDecisionGateSettings_ACU({ enabled: true, decisionPresetId: 'dp_or' });
    const verdict = await requestContentDecision_ACU('正文', settings, { fetch: vi.fn(async () => stalledBody()), timeoutMs: 5 });
    expect(verdict.kind).toBe('error');
    expect((verdict as any).message).toContain('超时');
  });

  it('读响应体期间取消返回已取消', async () => {
    setPresets([{ id: 'dp_or', name: 'OR', provider: 'openrouter', apiKey: 'sk-or-x', model: 'm' }]);
    const settings = normalizeDecisionGateSettings_ACU({ enabled: true, decisionPresetId: 'dp_or' });
    const controller = new AbortController();
    const pending = requestContentDecision_ACU('正文', settings, { fetch: vi.fn(async () => stalledBody()), signal: controller.signal });
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect((await pending as any).message).toContain('取消');
  });
});
