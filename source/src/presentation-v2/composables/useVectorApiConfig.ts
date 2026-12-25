import { reactive, ref } from "vue";
import {
  DEFAULT_RERANK_BATCH_SIZE,
  MAX_RERANK_BATCH_SIZE,
  MIN_RERANK_BATCH_SIZE,
  normalizeVectorMemoryConfig,
} from "../../domain/vector/vector-config";
import { assertSafeHttpEndpoint, getUiBridge, getUiLogger } from "../../ui-bridge";
import { useToastStore } from "../stores/toast-store";

export interface VectorApiForm {
  embeddingEndpoint: string;
  embeddingModel: string;
  embeddingApiKey: string;
  rerankEndpoint: string;
  rerankModel: string;
  rerankApiKey: string;
  rerankInstruction: string;
  rerankBatchSize: number;
}

export const RERANK_BATCH_SIZE_LIMITS = {
  min: MIN_RERANK_BATCH_SIZE,
  max: MAX_RERANK_BATCH_SIZE,
  default: DEFAULT_RERANK_BATCH_SIZE,
} as const;

// Runtime-scoped pending overlay so synchronous refresh()/save() chains observe
// the just-validated patch immediately while ISettingsDomain.withWrite persists async.
const pendingVectorConfigByRuntime = new WeakMap<object, Record<string, unknown>>();

export function readPendingVectorConfigOverlay(runtime: object): Record<string, unknown> | null {
  const pending = pendingVectorConfigByRuntime.get(runtime);
  return pending ? { ...pending } : null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeRerankBatchSize(value: unknown): number {
  const num = Math.floor(Number(value));
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_RERANK_BATCH_SIZE;
  return Math.min(MAX_RERANK_BATCH_SIZE, Math.max(MIN_RERANK_BATCH_SIZE, num));
}

function readRawGlobalVectorConfig(): Record<string, unknown> {
  const bridge = getUiBridge();
  if (!bridge) return {};
  const pending = pendingVectorConfigByRuntime.get(bridge.runtime);
  if (pending) return { ...pending };
  const raw = bridge.runtime.services.settings.getSnapshot().globalMeta.vectorMemoryConfigGlobal;
  return isPlainRecord(raw) ? { ...raw } : {};
}

interface VectorApiConfigView {
  embeddingEndpoint: string;
  embeddingModel: string;
  embeddingApiKey: string;
  rerankEndpoint: string;
  rerankModel: string;
  rerankApiKey: string;
  rerankInstruction: string;
  rerankBatchSize: number;
}

function readCurrentVectorApiConfig(): VectorApiConfigView {
  const raw = readRawGlobalVectorConfig();
  const normalized = normalizeVectorMemoryConfig(raw);
  return {
    embeddingEndpoint: normalized.embeddingEndpoint,
    embeddingModel: normalized.embeddingModel,
    embeddingApiKey: normalized.embeddingApiKey,
    rerankEndpoint: normalized.rerankEndpoint,
    rerankModel: normalized.rerankModel,
    rerankApiKey: normalized.rerankApiKey,
    rerankInstruction: typeof raw["rerankInstruction"] === "string" ? raw["rerankInstruction"] : "",
    rerankBatchSize: normalizeRerankBatchSize(raw["rerankBatchSize"]),
  };
}

function validateVectorApiConfig(candidate: VectorApiConfigView): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!candidate.embeddingEndpoint) {
    errors.push("缺少 embeddingEndpoint");
  } else {
    try {
      assertSafeHttpEndpoint(candidate.embeddingEndpoint);
    } catch (endpointError: unknown) {
      const msg = endpointError instanceof Error ? endpointError.message : String(endpointError);
      errors.push(`embeddingEndpoint 不安全：${msg}`);
    }
  }
  if (!candidate.embeddingModel) {
    errors.push("缺少 embeddingModel");
  }
  if (Boolean(candidate.rerankEndpoint) !== Boolean(candidate.rerankModel)) {
    errors.push("rerankEndpoint 和 rerankModel 必须同时填写或同时留空");
  }
  return {
    valid: errors.length === 0,
    errors,
  };
}

function persistVectorApiPatch(patch: Record<string, unknown>): { ok: boolean; message?: string } {
  const bridge = getUiBridge();
  if (!bridge) {
    return { ok: false, message: "运行时未初始化，设置未保存。" };
  }
  const runtimeKey = bridge.runtime;
  const current = readRawGlobalVectorConfig();
  const next: Record<string, unknown> = { ...current, ...patch };
  pendingVectorConfigByRuntime.set(runtimeKey, next);

  void bridge.runtime.services.settings
    .withWrite((draft) => {
      const existing = isPlainRecord(draft.globalMeta.vectorMemoryConfigGlobal)
        ? { ...draft.globalMeta.vectorMemoryConfigGlobal }
        : {};
      draft.globalMeta.vectorMemoryConfigGlobal = { ...existing, ...patch };
    })
    .then((result) => {
      if (!result.ok) {
        getUiLogger().warn("[useVectorApiConfig] 保存向量服务配置失败:", result.error);
      }
    })
    .catch((error: unknown) => {
      getUiLogger().warn("[useVectorApiConfig] 保存向量服务配置异常:", error);
    })
    .finally(() => {
      if (pendingVectorConfigByRuntime.get(runtimeKey) === next) {
        pendingVectorConfigByRuntime.delete(runtimeKey);
      }
    });

  return { ok: true };
}

function createEmptyForm(): VectorApiForm {
  return {
    embeddingEndpoint: "",
    embeddingModel: "",
    embeddingApiKey: "",
    rerankEndpoint: "",
    rerankModel: "",
    rerankApiKey: "",
    rerankInstruction: "",
    rerankBatchSize: DEFAULT_RERANK_BATCH_SIZE,
  };
}

export function useVectorApiConfig() {
  const toast = useToastStore();
  const form = reactive<VectorApiForm>(createEmptyForm());
  const errors = ref<string[]>([]);
  const savedAt = ref<number | null>(null);

  function refresh(): void {
    const config = readCurrentVectorApiConfig();
    form.embeddingEndpoint = config.embeddingEndpoint || "";
    form.embeddingModel = config.embeddingModel || "";
    form.embeddingApiKey = config.embeddingApiKey || "";
    form.rerankEndpoint = config.rerankEndpoint || "";
    form.rerankModel = config.rerankModel || "";
    form.rerankApiKey = config.rerankApiKey || "";
    form.rerankInstruction = config.rerankInstruction ?? "";
    form.rerankBatchSize = normalizeRerankBatchSize(config.rerankBatchSize);
    errors.value = [];
  }

  function save(): boolean {
    // 先在副本上组装并校验；通过后经带回滚的事务式更新写入活配置。
    // 原先先改活引用再校验，校验失败时非法配置已生效，下一次任何保存都会把它落盘。
    const batchSize = normalizeRerankBatchSize(form.rerankBatchSize);
    form.rerankBatchSize = batchSize;
    const rerankEndpoint = form.rerankEndpoint.trim();
    const rerankModel = form.rerankModel.trim();
    const patch = {
      embeddingEndpoint: form.embeddingEndpoint.trim(),
      embeddingModel: form.embeddingModel.trim(),
      embeddingApiKey: form.embeddingApiKey,
      rerankEndpoint,
      rerankModel,
      rerankEnabled: Boolean(rerankEndpoint && rerankModel),
      rerankApiKey: form.rerankApiKey,
      rerankInstruction: form.rerankInstruction.trim(),
      rerankBatchSize: batchSize,
    };

    const validation = validateVectorApiConfig({ ...readCurrentVectorApiConfig(), ...patch });
    if (!validation.valid) {
      errors.value = formatVectorApiErrors(validation.errors);
      return false;
    }

    const result = persistVectorApiPatch(patch);
    if (!result.ok) {
      errors.value = [`保存失败：${result.message || "未知错误"}`];
      return false;
    }
    errors.value = [];
    savedAt.value = Date.now();
    toast.success("向量服务配置已保存。");
    return true;
  }

  refresh();

  return {
    form,
    errors,
    savedAt,
    refresh,
    save,
  };
}

export function formatVectorApiErrors(rawErrors: string[]): string[] {
  return rawErrors.map((error) => {
    const lower = error.toLowerCase();
    if (error.includes("不安全") || lower.includes("unsafe") || lower.includes("http")) {
      return error;
    }
    if (error.includes("embeddingEndpoint")) {
      return "缺少“向量化URL”";
    }
    if (error.includes("embeddingModel")) {
      return "缺少“向量化模型名”";
    }
    if (error.includes("rerankEndpoint") || error.includes("rerankModel")) {
      return "“重排URL”和“重排模型名”需要同时填写，或者同时留空";
    }
    return error;
  });
}
