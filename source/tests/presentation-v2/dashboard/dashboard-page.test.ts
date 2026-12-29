/**
 * DashboardPage 集成 — 基础/高级开关、SQL 存储模式选择、开发者总开关
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const STORAGE_KEY = "acu_v2_ui_state";

const m = vi.hoisted(() => ({
  parseTableTemplateJson_ACU: vi.fn(),
  fillRunEndedListeners: new Set<() => void>(),
  historyResolveCount: 0,
}));

function createSettings() {
  return {
    apiMode: "custom",
    apiConfig: {
      url: "https://api.example.com",
      apiKey: "",
      model: "gpt-4",
      max_tokens: 60000,
      temperature: 1,
    },
    tavernProfile: "",
    streamingEnabled: false,
    apiPresets: [
      {
        name: "table-fast",
        apiMode: "custom",
        apiConfig: {
          url: "https://api.example.com",
          apiKey: "",
          model: "gpt-4",
          max_tokens: 1000,
          temperature: 1,
        },
        tavernProfile: "",
      },
    ],
    defaultApiPresetName: "table-fast",
    apiPresetBindingsByChat: {},
    tableApiPreset: "",
    tableApiPresetOverridesByName: {},
    autoUpdateEnabled: true,
    continuationPageEnabled: true,
    toastMuteEnabled: false,
    promptTemplateSettings: { enabled: true },
    zeroTkOccupyModeDefault: false,
    summaryVectorIndexModeDefault: false,
    vectorMemoryConfig: {
      embeddingEndpoint: "",
      embeddingModel: "",
      rerankEndpoint: "",
      rerankModel: "",
    },
    autoUpdateFrequency: 2,
    skipUpdateFloors: 0,
    updateBatchSize: 2,
    manualSelectedTables: [],
    hasManualSelection: false,
    storageMode: "native",
    contentOptimizationSettings: { apiPreset: "" },
    plotSettings: {
      enabled: false,
      plotTasks: [],
      promptPresets: [],
      plotWorldbookConfig: { worldbookName: "", enabledEntries: [] },
    },
    plotApiPreset: "",
    plotTaskApiPresetOverridesById: {},
  } as any;
}

function createTableData() {
  return {
    sheet_a: {
      name: "角色状态",
      content: [["id"], ["1"]],
      updateConfig: { updateFrequency: -1, skipFloors: -1 },
    },
    sheet_b: {
      name: "事件记录",
      content: [["id"], ["1"], ["2"]],
      updateConfig: { updateFrequency: 0, skipFloors: -1 },
    },
  };
}

function createSqlTableData() {
  return {
    sheet_a: {
      name: "角色状态",
      content: [
        ["row_id", "姓名"],
        ["1", "角色A"],
      ],
      sourceData: {
        ddl: "CREATE TABLE character_status (\n  row_id INTEGER PRIMARY KEY, -- 行号\n  name TEXT -- 姓名\n);",
      },
      updateConfig: { updateFrequency: -1, skipFloors: -1 },
    },
    sheet_b: {
      name: "事件记录",
      content: [
        ["row_id", "事件"],
        ["1", "抵达城门"],
      ],
      sourceData: {
        ddl: "CREATE TABLE event_log (\n  row_id INTEGER PRIMARY KEY, -- 行号\n  event_text TEXT -- 事件\n);",
      },
      updateConfig: { updateFrequency: 0, skipFloors: -1 },
    },
  };
}

async function mountDashboardPage(
  settings = createSettings(),
  tableData = createTableData(),
  options: {
    chatFileIdentifier?: string;
    developerOptionsEnabled?: boolean;
    warnLogEnabled?: boolean;
    historyState?: Record<string, unknown>;
    templateData?: Record<string, unknown> | null;
    failHistory?: boolean;
    breakLogCopy?: boolean;
  } = {},
) {
  vi.resetModules();
  document.body.innerHTML = "";
  document.head.innerHTML = "";
  m.parseTableTemplateJson_ACU.mockReset();
  m.parseTableTemplateJson_ACU.mockImplementation(() => {
    // 默认注入可被 Dashboard 展示的确定性模板 fixture（含 seed row）
    return {
      sheet_purge: {
        name: "PurgeFallbackTable",
        content: [
          ["row_id", "值"],
          ["seed_row_1", "不应被视为聊天数据"],
        ],
        updateConfig: { updateFrequency: 7, skipFloors: 2 },
      },
    };
  });
  vi.doMock("../../../src/shared/utils", async () => {
    const actual = await vi.importActual<typeof import("../../../src/shared/utils")>("src/shared/utils");
    return {
      ...actual,
      parseTableTemplateJson_ACU: m.parseTableTemplateJson_ACU,
    };
  });

  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({
      router: { activePageId: "dashboard" },
      devOptions: {
        developerOptionsEnabled: options.developerOptionsEnabled === true,
        warnLogEnabled: options.warnLogEnabled === true,
      },
    }),
  );

  const saveSettings = vi.fn(() => ({ saved: true, storageType: "memory" }));
  const enableFlightMode = vi.fn(async () => ({ ok: true, visibleChronicleRowCount: 2 }));
  const disableFlightMode = vi.fn(async () => ({ ok: true }));

  vi.doMock("../../../src/service/runtime/state-manager", () => ({
    settings_ACU: settings,
    currentChatFileIdentifier_ACU:
      options.chatFileIdentifier ?? "chat-dashboard",
    currentJsonTableData_ACU: tableData,
    coreApisAreReady_ACU: true,
    getCurrentIsolationKey_ACU: () => "",
    onTableFillRunEnded_ACU: (listener: () => void) => {
      m.fillRunEndedListeners.add(listener);
      return () => m.fillRunEndedListeners.delete(listener);
    },
  }));
  vi.doMock("../../../src/service/settings/settings-service", () => ({
    saveSettings_ACU: saveSettings,
    setGlobalPlotEnabled_ACU: vi.fn((enabled: boolean) => {
      settings.plotSettings.enabled = enabled;
    }),
    setSummaryVectorIndexMode_ACU: vi.fn((enabled: boolean) => {
      settings.summaryVectorIndexModeDefault = enabled;
    }),
  }));
  vi.doMock("../../../src/service/chat/chat-service", () => ({
    getChatArray_ACU: () => [
      { is_user: true, mes: "u1" },
      { is_user: false, mes: "a1" },
      { is_user: true, mes: "u2" },
      { is_user: false, mes: "a2" },
      { is_user: false, mes: "a3" },
    ],
  }));
  vi.doMock("../../../src/service/template/chat-scope", () => ({
    getSortedSheetKeys_ACU: (data: any) =>
      Object.keys(data).filter((k) => k.startsWith("sheet_")),
    getCurrentChatPlotScopeState_ACU: () => null,
    setCurrentChatPlotScopeState_ACU: vi.fn(),
  }));
  vi.doMock("../../../src/service/template/template-preset-service", () => ({
    getActiveTemplatePresetMeta_ACU: () => ({
      displayName: "默认预设",
      scopeLabel: "全局",
    }),
  }));
  vi.doMock("../../../src/service/table/table-history", () => ({
    resolveTableHistoryStatesFromChat_ACU: (_chat: any[], optsList: any[]) => {
      m.historyResolveCount += 1;
      if (options.failHistory) throw new Error("history boom");
      const map = new Map<string, any>();
      for (const opts of optsList || []) {
        map.set(opts.sheetKey, {
          latestAiMessageIndex: 4,
          latestDataMessageIndex: 3,
          lastTrackedUpdateMessageIndex: opts.sheetKey === "sheet_a" ? 1 : -1,
          latestDataAiFloor: 2,
          lastTrackedUpdateAiFloor: opts.sheetKey === "sheet_a" ? 1 : 0,
          hasAnyData: opts.sheetKey === "sheet_a",
          hasTrackedUpdate: opts.sheetKey === "sheet_a",
          ...(options.historyState || {}),
        });
      }
      return map;
    },
  }));
  vi.doMock("../../../src/presentation-v2/copy/dashboard-copy", async () => {
    const actual = await vi.importActual<typeof import("../../../src/presentation-v2/copy/dashboard-copy")>("../../../src/presentation-v2/copy/dashboard-copy");
    if (!options.breakLogCopy) return actual;
    return {
      ...actual,
      dashboardCopy: {
        ...actual.dashboardCopy,
        logs: {
          ...actual.dashboardCopy.logs,
          errorSummary: () => { throw new Error("copy boom"); },
        },
      },
    };
  });
  vi.doMock("../../../src/service/table/storage-mode", () => ({
    getCurrentStorageMode: () => settings.storageMode,
    isSqliteMode: () => settings.storageMode === "sqlite",
  }));
  vi.doMock("../../../src/service/vector/vector-memory-config", () => ({
    getCurrentVectorMemoryConfig_ACU: () => settings.vectorMemoryConfig || {},
    validateSummaryVectorIndexConfig_ACU: (config: any) => {
      const errors: string[] = [];
      if (!String(config?.embeddingEndpoint || "").trim())
        errors.push("缺少 embeddingEndpoint");
      if (!String(config?.embeddingModel || "").trim())
        errors.push("缺少 embeddingModel");
      const hasRerankEndpoint = !!String(config?.rerankEndpoint || "").trim();
      const hasRerankModel = !!String(config?.rerankModel || "").trim();
      if (hasRerankEndpoint !== hasRerankModel)
        errors.push("rerankEndpoint 和 rerankModel 必须同时填写或同时留空");
      return { valid: errors.length === 0, errors };
    },
  }));
  vi.doMock("../../../src/service/ai/ai-service", () => ({
    getConnectionManagerProfiles_ACU: () => [],
    fetchAvailableModels_ACU: vi.fn(async () => ({
      success: true,
      models: [],
    })),
  }));
  vi.doMock("../../../src/service/flight-mode/flight-mode-state", () => ({
    getCurrentFlightModeState_ACU: () => ({ enabled: false, hiddenRowIds: [], bigSummarySheetKey: "" }),
  }));
  vi.doMock("../../../src/service/flight-mode/flight-mode-transition", () => ({
    enableFlightMode_ACU: enableFlightMode,
    disableFlightMode_ACU: disableFlightMode,
  }));

  vi.spyOn(window, "confirm").mockReturnValue(false);

  const mount = await import("../../../src/presentation-v2/bootstrap/mount");
  await mount.openAcuV2App();
  await new Promise((r) => setTimeout(r, 0));
  const { useDashboardPage } = await import("../../../src/presentation-v2/composables/useDashboardPage");
  const dashboard = useDashboardPage();
  return { mount, settings, saveSettings, enableFlightMode, disableFlightMode, dashboard };
}

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("DashboardPage", () => {
  it("runtime 为 null 时展示全局模板表名与配置，不把 seed rows 当作已有聊天数据", async () => {
    const { dashboard } = await mountDashboardPage(createSettings(), null);

    expect(dashboard.hasTables.value).toBe(true);
    const rows = dashboard.tableRows.value;
    expect(rows.length).toBe(1);
    expect(rows[0].name).toBe("PurgeFallbackTable");
    // updateConfig 来自模板 fixture（updateFrequency=7, skipFloors=2），
    // 且模板 fixture 内含 seed row，不得被当作已初始化的聊天数据。
    expect(rows[0].frequency).toBe(7);
    expect(rows[0].skip).toBe(2);
    expect(rows[0].hasTrackedUpdate).toBe(false);
    expect(rows[0].hasAnyData).toBe(false);
    expect(rows[0].lastUpdatedLabel).toBe("未初始");
    // 3 条 AI 回复跳过 2 条只剩 1 条，没到频率 7：不标就绪，下次触发仍显示「待初始」。
    expect(rows[0].unrecordedLabel).toBe("3");
    expect(rows[0].ready).toBe(false);
    expect(rows[0].nextTriggerLabel).toBe("待初始");
  });

  it("还没填过的表到了频率也标「就绪」（下一轮自动填表会把它补上），健康卡只算一次", async () => {
    const tableData = {
      ...createTableData(),
      sheet_c: {
        name: "新开聊天的表",
        content: [["id"]],
        updateConfig: { updateFrequency: -1, skipFloors: -1 },
      },
    };
    const { mount, dashboard } = await mountDashboardPage(createSettings(), tableData);

    const row = dashboard.tableRows.value.find((item) => item.key === "sheet_c")!;
    expect(row.hasTrackedUpdate).toBe(false);
    expect(row.lastUpdatedLabel).toBe("未初始");
    expect(row.unrecordedLabel).toBe("3");
    expect(row.ready).toBe(true);

    const tableHealth = Array.from(document.querySelectorAll<HTMLElement>(".ub-health"))
      .find((item) => (item.textContent || "").includes("表格更新"));
    expect(tableHealth?.textContent || "").toContain("2 张表已经满足自动更新条件");
    expect(tableHealth?.textContent || "").toContain("1 张表满足首次更新条件");

    mount.__resetAcuV2MountForTests();
  });

  it("没打开聊天时不标「就绪」，未记录仍显示「—」（宿主欢迎页消息不算待填楼层）", async () => {
    const tableData = {
      ...createTableData(),
      sheet_c: {
        name: "新开聊天的表",
        content: [["id"]],
        updateConfig: { updateFrequency: -1, skipFloors: -1 },
      },
    };
    const { mount, dashboard } = await mountDashboardPage(createSettings(), tableData, {
      chatFileIdentifier: "unknown_chat_init",
    });

    const row = dashboard.tableRows.value.find((item) => item.key === "sheet_c")!;
    expect(row.ready).toBe(false);
    expect(row.unrecordedLabel).toBe("—");
    expect(dashboard.tableRows.value.some((item) => item.ready)).toBe(false);

    mount.__resetAcuV2MountForTests();
  });

  it("页面开着时一轮填表结束会重算表格状态，不用切走再切回来", async () => {
    m.fillRunEndedListeners.clear();
    // 订阅的是挂载出来的仪表盘页面（组件内 onMounted 注册），它在下一次渲染时重算。
    const { mount } = await mountDashboardPage();
    const before = m.historyResolveCount;
    expect(m.fillRunEndedListeners.size).toBeGreaterThan(0);

    for (const listener of [...m.fillRunEndedListeners]) listener();
    await new Promise((r) => setTimeout(r, 0));
    expect(m.historyResolveCount).toBeGreaterThan(before);

    mount.__resetAcuV2MountForTests();
  });

  it("默认渲染运行概览和基础开关；header 不再有 subtitle / 刷新按钮 / API 三件套", async () => {
    const { mount } = await mountDashboardPage();

    const page = document.querySelector("[data-ub-main]");
    expect(page).not.toBeNull();
    const text = page!.textContent || "";

    // 配置状态面板已移除，新的运行概览面板保留概览提醒
    expect(text).not.toContain("配置状态");
    expect(text).not.toContain("当前使用 table-fast");
    expect(text).not.toContain("默认预设（全局）");
    expect(text).not.toContain("存储模式原生SQL");
    expect(text).not.toContain("下一次");
    expect(text).not.toContain("[ERROR]");
    expect(page!.querySelector('section[aria-label="运行概览"]')).not.toBeNull();
    expect(text).toContain("API");
    expect(text).toContain("表格更新");
    expect(text).toContain("SQL 模式");
    expect(text).toContain("交火向量");
    expect(text).toContain("运行日志");

    const vectorHealth = Array.from(
      page!.querySelectorAll<HTMLElement>(
        ".ub-health",
      ),
    ).find((item) => (item.textContent || "").includes("交火向量"));
    expect(vectorHealth).toBeDefined();
    expect(vectorHealth!.textContent || "").toContain("未启用");
    expect(
      vectorHealth!.classList.contains(
        "is-info",
      ),
    ).toBe(true);
    expect(vectorHealth!.querySelector(".ub-badge--neutral")).not.toBeNull();

    // 常用开关、已开启与可选功能及管理功能入口常显
    expect(text).toContain("常用开关");
    expect(text).not.toContain("功能开关");
    expect(text).toContain("已开启与可选功能");
    expect(text).toContain("管理功能");
    expect(text).toContain("自动更新");
    expect(text).toContain("静默提示框");
    expect(text).not.toContain("开启流式输出"); // 已移至 API 页

    const visibleToggleKeys = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        "#dash-basic-toggles button[data-acu-toggle-key]",
      ),
    ).map((button) => button.dataset.acuToggleKey);
    expect(visibleToggleKeys).toEqual([
      "flightMode",
      "autoUpdateEnabled",
      "toastMuteEnabled",
    ]);

    // 高级字段收在「管理功能」内，不混进常用开关
    expect(
      document.querySelector('#dash-basic-toggles button[data-acu-toggle-key="plotEnabled"]'),
    ).toBeNull();
    document.querySelector<HTMLButtonElement>("#dash-manage-features > button.ub-disc__head")!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(
      document.querySelector('#dash-advanced-toggles button[data-acu-toggle-key="plotEnabled"]'),
    ).not.toBeNull();
    expect(text).not.toContain("启用条件模板功能");
    expect(text).not.toContain("启用SQL存储");
    // 旧存储模式 radio 不再由配置状态面板承载
    expect(text).not.toContain("决定表格数据如何持久化");
    expect(
      document.querySelector('div[role="radiogroup"][aria-label="存储模式"]'),
    ).toBeNull();
    expect(text).not.toContain("原生 JSON");
    expect(text).not.toContain("SQLite 模式 (SQL)");

    // 旧设计已删除：subtitle / 刷新按钮 / API 三件套面板 / 规范填表 toggle
    expect(text).not.toContain("数据库运行态");
    expect(text).not.toContain("当前 API");
    expect(text).not.toContain("规范填表");
    expect(
      document.querySelector(
        'button[data-acu-toggle-key="standardizedTableFillEnabled"]',
      ),
    ).toBeNull();

    mount.__resetAcuV2MountForTests();
  });

  it("未加载聊天时表格更新和 SQL 模式使用白色提示，不显示黄色警告", async () => {
    const settings = createSettings();
    settings.storageMode = "sqlite";
    const { mount } = await mountDashboardPage(settings, createSqlTableData(), {
      chatFileIdentifier: "unknown_chat_init",
    });

    const healthItems = Array.from(
      document.querySelectorAll<HTMLElement>(
        ".ub-health",
      ),
    );
    const tableHealth = healthItems.find((item) =>
      (item.textContent || "").includes("表格更新"),
    );
    const sqlHealth = healthItems.find((item) =>
      (item.textContent || "").includes("SQL 模式"),
    );

    expect(tableHealth).toBeDefined();
    expect(sqlHealth).toBeDefined();
    for (const item of [tableHealth!, sqlHealth!]) {
      expect(item.textContent || "").toContain("未加载聊天");
      expect(
        item.classList.contains("is-info"),
      ).toBe(true);
      expect(
        item.classList.contains("is-warning"),
      ).toBe(false);
      expect(item.querySelector(".ub-badge--neutral")).not.toBeNull();
      expect(item.querySelector("button")).toBeNull();
    }
    expect(tableHealth!.textContent || "").toContain("无法读取对应数据库表格");
    expect(sqlHealth!.textContent || "").toContain(
      "无法检查当前聊天的表格模板是否适配",
    );

    mount.__resetAcuV2MountForTests();
  });

  it("SQLite 存储开启但表格模板不完整时提示去表格模板补齐", async () => {
    const settings = createSettings();
    settings.storageMode = "sqlite";
    const tableData = createSqlTableData() as any;
    delete tableData.sheet_b.sourceData.ddl;
    const { mount } = await mountDashboardPage(settings, tableData);

    const sqlHealth = Array.from(
      document.querySelectorAll<HTMLElement>(
        ".ub-health",
      ),
    ).find((item) => (item.textContent || "").includes("SQL 模式"));

    expect(sqlHealth).toBeDefined();
    expect(sqlHealth!.textContent || "").toContain("模板未适配");
    expect(sqlHealth!.textContent || "").toContain("事件记录");
    expect(sqlHealth!.textContent || "").toContain("补齐 SQL 表结构信息");
    expect(sqlHealth!.textContent || "").toContain("查看表格模板");

    const action = Array.from(
      sqlHealth!.querySelectorAll<HTMLButtonElement>("button"),
    ).find((button) => (button.textContent || "").includes("查看表格模板"));
    expect(action).toBeDefined();

    mount.__resetAcuV2MountForTests();
  });

  it("API 未配置时健康面板第一项给出最高优先级提醒并可跳到 API 页", async () => {
    const settings = createSettings();
    settings.apiPresets = [];
    settings.defaultApiPresetName = "";
    settings.apiConfig = { url: "", model: "" };
    const { mount } = await mountDashboardPage(settings);

    const healthItems = Array.from(
      document.querySelectorAll<HTMLElement>(
        ".ub-health",
      ),
    );
    expect(healthItems.length).toBeGreaterThanOrEqual(4);
    expect(healthItems[0].textContent || "").toContain("API");
    expect(healthItems[0].textContent || "").toContain("未配置");
    expect(healthItems[0].textContent || "").toContain(
      "API 页当前没有可用预设",
    );
    expect(healthItems[0].textContent || "").toContain("缺少端点、模型");

    const action = Array.from(
      healthItems[0].querySelectorAll<HTMLButtonElement>("button"),
    ).find((button) => (button.textContent || "").includes("配置 API"));
    expect(action).toBeDefined();
    action!.click();
    await Promise.resolve();

    const { useRouterStore } =
      await import("../../../src/presentation-v2/stores/router-store");
    expect(useRouterStore().activePageId).toBe("api");

    mount.__resetAcuV2MountForTests();
  });

  it("运行日志报错会在健康面板解释并统一跳转高级工具", async () => {
    const { mount } = await mountDashboardPage();
    const { pushLog } = await import("../../../src/shared/log-buffer");

    pushLog("error", ["[ACU]", "API请求失败: 500 bad gateway"]);
    await Promise.resolve();

    const page = document.querySelector(
      "[data-ub-main]",
    ) as HTMLElement;
    expect(page.textContent || "").toContain("最近日志指向 API 配置或连接问题");
    expect(page.textContent || "").toContain("查看运行日志");

    const logAction = Array.from(
      page.querySelectorAll<HTMLButtonElement>("button"),
    ).find((button) => (button.textContent || "").includes("查看运行日志"));
    expect(logAction).toBeDefined();
    logAction!.click();
    await Promise.resolve();

    const { useRouterStore } =
      await import("../../../src/presentation-v2/stores/router-store");
    expect(useRouterStore().activePageId).toBe("advanced-tools");

    mount.__resetAcuV2MountForTests();
  });

  it("日志卡独立 tick：推日志只更新 logHealthItem，不重算其余健康卡", async () => {
    const { mount, dashboard } = await mountDashboardPage();
    expect(dashboard.healthItems.value.length).toBe(4);
    expect(dashboard.logHealthItem.value.kind).toBe('ok');
    const { pushLog } = await import("../../../src/shared/log-buffer");
    pushLog("error", ["[ACU]", "API请求失败: 500"]);
    await Promise.resolve();
    // 挂载页面的日志卡已更新（订阅生效），其余四卡不受影响
    const text = document.querySelector("[data-ub-main]")?.textContent || "";
    expect(text).toContain("最近日志指向 API 配置或连接问题");
    expect(document.querySelectorAll(".ub-health").length).toBe(5);
    expect(dashboard.healthItems.value.length).toBe(4);

    mount.__resetAcuV2MountForTests();
  });

  it("运行日志 Warn 计数默认隐藏，仅开发者模式显示", async () => {
    const normal = await mountDashboardPage();
    let logBuffer = await import("../../../src/shared/log-buffer");

    logBuffer.pushLog("warn", ["[ACU]", "普通警告"]);
    await Promise.resolve();

    let pageText =
      document.querySelector("[data-ub-main]")?.textContent || "";
    expect(pageText).toContain("本次前端会话没有记录到 Error 级别日志。");
    expect(pageText).not.toContain("Warn");

    normal.mount.__resetAcuV2MountForTests();

    const developer = await mountDashboardPage(createSettings(), createTableData(), {
      developerOptionsEnabled: true,
      warnLogEnabled: true,
    });
    logBuffer = await import("../../../src/shared/log-buffer");
    logBuffer.pushLog("warn", ["[ACU]", "开发者警告"]);
    await Promise.resolve();

    pageText =
      document.querySelector("[data-ub-main]")?.textContent || "";
    expect(pageText).toContain("开发者模式下可见");
    expect(pageText).toContain("条 Warn");

    developer.mount.__resetAcuV2MountForTests();
  });

  it("交火模式开启但向量模型缺失时显示独立提醒", async () => {
    const settings = createSettings();
    settings.summaryVectorIndexModeDefault = true;
    const { mount } = await mountDashboardPage(settings);

    const text =
      document.querySelector("[data-ub-main]")?.textContent || "";
    expect(text).toContain("交火向量");
    expect(text).toContain("配置不完整");
    expect(text).toContain("缺少“向量化URL”");
    expect(text).toContain("缺少“向量化模型名”");
    expect(text).not.toContain("embeddingEndpoint");
    expect(text).not.toContain("embeddingModel");
    expect(text).not.toContain(`服务${"地址"}`);
    expect(text).not.toContain(`模型${"名称"}`);
    expect(text).toContain("配置交火模式");

    mount.__resetAcuV2MountForTests();
  });

  it("飞行模式开关调用会话级入口，并在失败时展示可见错误", async () => {
    const { mount, enableFlightMode } = await mountDashboardPage();
    const toggle = document.querySelector('button[data-acu-toggle-key="flightMode"]') as HTMLButtonElement;

    expect(toggle).not.toBeNull();
    toggle.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(enableFlightMode).toHaveBeenCalledOnce();
    expect(document.body.textContent || "").toContain("已开启当前会话的飞行模式。");

    mount.__resetAcuV2MountForTests();
  });

  // 关闭飞行模式会硬删大总结表；确认针对的是弹窗时的聊天，且执行期间不能重复触发。
  it("R10A-04：飞行模式切换进行中再次触发不会重复执行", async () => {
    const { mount, dashboard, disableFlightMode } = await mountDashboardPage();
    let release!: () => void;
    disableFlightMode.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ ok: true }); }));

    const first = dashboard.setFlightMode(false);
    await new Promise((r) => setTimeout(r, 0));
    const second = await dashboard.setFlightMode(false);
    release();
    await first;

    expect(second).toMatchObject({ ok: false, reason: "busy" });
    expect(disableFlightMode).toHaveBeenCalledOnce();
    mount.__resetAcuV2MountForTests();
  });

  it("R10A-04：确认期间聊天已切换时不关闭飞行模式", async () => {
    const { mount, dashboard, disableFlightMode } = await mountDashboardPage();

    const result = await dashboard.setFlightMode(false, {
      scope: { chatIdentity: "chat-previous", isolationKey: "" },
    });

    expect(result).toMatchObject({ ok: false, reason: "context_changed" });
    expect(String(result.error)).toContain("切换");
    expect(disableFlightMode).not.toHaveBeenCalled();
    mount.__resetAcuV2MountForTests();
  });

  it("修改自动填表开关会保存 settings", async () => {
    const { mount, settings, saveSettings } = await mountDashboardPage();

    const toggle = document.querySelector(
      'button[data-acu-toggle-key="autoUpdateEnabled"]',
    ) as HTMLButtonElement;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    toggle.click();
    await new Promise((r) => setTimeout(r, 0));

    expect(settings.autoUpdateEnabled).toBe(false);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(saveSettings).toHaveBeenCalled();

    mount.__resetAcuV2MountForTests();
  });

  it("管理功能节显示可选功能开关，开发者选项独立放在末尾，不再有存储模式开关（SQLite 固定）", async () => {
    const { mount } = await mountDashboardPage();

    document.querySelector<HTMLButtonElement>("#dash-manage-features > button.ub-disc__head")!.click();
    await new Promise((r) => setTimeout(r, 0));

    const text =
      document.querySelector("[data-ub-main]")?.textContent || "";
    expect(text).toContain("剧情推进");
    expect(text).toContain("交火模式");
    expect(text).toContain("启用开发者选项");
    expect(text).not.toContain("启用SQL存储");
    expect(text).not.toContain("启用条件模板功能");

    const visibleToggleKeys = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        "#dash-advanced-toggles button[data-acu-toggle-key]",
      ),
    ).map((button) => button.dataset.acuToggleKey);
    expect(visibleToggleKeys).toEqual([
      "plotEnabled",
      "decisionRecallEnabled",
      "continuationPageEnabled",
      "contentReplaceEnabled",
      "summaryVectorIndexModeEnabled",
      "tokenSavingsEnabled",
    ]);
    expect(
      document.querySelector('#dash-developer button[data-acu-toggle-key="developerOptionsEnabled"]'),
    ).not.toBeNull();

    mount.__resetAcuV2MountForTests();
  });

  it("管理功能节承载功能页开关，并控制对应一级页可见性", async () => {
    const { mount, settings } = await mountDashboardPage();

    document.querySelector<HTMLButtonElement>("#dash-manage-features > button.ub-disc__head")!.click();
    await new Promise((r) => setTimeout(r, 0));

    let text =
      document.querySelector("[data-ub-main]")?.textContent || "";
    expect(text).toContain("剧情推进");
    expect(text).toContain("交火模式");
    expect(text).not.toContain("启用正文替换");

    expect(
      document.querySelector(".ub-rail")?.textContent || "",
    ).not.toContain("剧情推进");
    expect(
      document.querySelector(".ub-rail")?.textContent || "",
    ).not.toContain("交火模式");

    const plotToggle = document.querySelector(
      'button[data-acu-toggle-key="plotEnabled"]',
    ) as HTMLButtonElement;
    const vectorToggle = document.querySelector(
      'button[data-acu-toggle-key="summaryVectorIndexModeEnabled"]',
    ) as HTMLButtonElement;
    expect(plotToggle).not.toBeNull();
    expect(vectorToggle).not.toBeNull();

    plotToggle.click();
    vectorToggle.click();
    await Promise.resolve();

    expect(settings.plotSettings.enabled).toBe(true);
    expect(settings.summaryVectorIndexModeDefault).toBe(true);
    text = document.querySelector(".ub-rail")?.textContent || "";
    expect(text).toContain("剧情推进");
    expect(text).toContain("交火模式");
    expect(text).toContain("功能");

    mount.__resetAcuV2MountForTests();
  });

  it("正文替换开关在管理功能节显示，开启后才显示页面并启用功能", async () => {
    const settings = createSettings();
    settings.contentOptimizationSettings.enabled = false;
    const { mount } = await mountDashboardPage(settings);

    document.querySelector<HTMLButtonElement>("#dash-manage-features > button.ub-disc__head")!.click();
    await new Promise((r) => setTimeout(r, 0));

    const text =
      document.querySelector("[data-ub-main]")?.textContent || "";
    expect(text).not.toContain("功能开关");
    expect(text).toContain("正文替换");
    expect(
      document.querySelector(".ub-rail")?.textContent || "",
    ).not.toContain("正文替换");
    expect(settings.contentOptimizationSettings.enabled).toBe(false);

    const visibleToggleKeys = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        "#dash-advanced-toggles button[data-acu-toggle-key]",
      ),
    ).map((button) => button.dataset.acuToggleKey);
    expect(visibleToggleKeys).toEqual([
      "plotEnabled",
      "decisionRecallEnabled",
      "continuationPageEnabled",
      "contentReplaceEnabled",
      "summaryVectorIndexModeEnabled",
      "tokenSavingsEnabled",
    ]);

    const toggle = document.querySelector(
      'button[data-acu-toggle-key="contentReplaceEnabled"]',
    ) as HTMLButtonElement;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    toggle.click();
    await new Promise((r) => setTimeout(r, 0));

    expect(settings.contentOptimizationSettings.enabled).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(
      document.querySelector(".ub-rail")?.textContent || "",
    ).toContain("正文替换");

    mount.__resetAcuV2MountForTests();
  });

  it("Token 节省总开关控制侧栏入口，开启时自动压缩保持关闭", async () => {
    const { mount, settings } = await mountDashboardPage();
    document.querySelector<HTMLButtonElement>("#dash-manage-features > button.ub-disc__head")!.click();
    await new Promise((r) => setTimeout(r, 0));
    const toggle = document.querySelector<HTMLButtonElement>('button[data-acu-toggle-key="tokenSavingsEnabled"]')!;
    const rail = () => document.querySelector(".ub-rail")?.textContent;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(rail()).not.toContain("Token 节省");

    toggle.click();
    await vi.waitFor(() => expect(rail()).toContain("Token 节省"));
    expect(settings.tokenSavings).toMatchObject({ enabled: true, autoChronicle: false });

    toggle.click();
    await vi.waitFor(() => expect(rail()).not.toContain("Token 节省"));
    expect(settings.tokenSavings).toMatchObject({ enabled: false, autoChronicle: false });
    mount.__resetAcuV2MountForTests();
  });

  it("条件模板功能不再显示开关；刷新是只读路径，不改写设置（R10A-23：恒开启改在加载设置时归一）", async () => {
    const settings = createSettings();
    settings.promptTemplateSettings.enabled = false;
    const { mount, saveSettings } = await mountDashboardPage(settings);

    const text =
      document.querySelector("[data-ub-main]")?.textContent || "";
    expect(text).not.toContain("启用条件模板功能");
    expect(
      document.querySelector(
        'button[data-acu-toggle-key="promptTemplateEnabled"]',
      ),
    ).toBeNull();
    expect(settings.promptTemplateSettings.enabled).toBe(false);
    expect(saveSettings).not.toHaveBeenCalled();

    mount.__resetAcuV2MountForTests();
  });

  it("开发者总开关会写入 dev-options 持久化", async () => {
    const { mount } = await mountDashboardPage();


    const devToggle = document.querySelector(
      'button[data-acu-toggle-key="developerOptionsEnabled"]',
    ) as HTMLButtonElement;
    expect(devToggle).not.toBeNull();
    devToggle.click();
    await Promise.resolve();

    const persisted = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    expect(persisted?.devOptions?.developerOptionsEnabled).toBe(true);

    mount.__resetAcuV2MountForTests();
  });

  it("历史解析抛错时表格行降级为空且页面照常渲染", async () => {
    const { mount, dashboard } = await mountDashboardPage(createSettings(), createTableData(), {
      failHistory: true,
    });

    expect(dashboard.tableRows.value).toEqual([]);
    expect(dashboard.healthItems.value.length).toBeGreaterThanOrEqual(1);
    expect(document.querySelector("[data-ub-main]")).not.toBeNull();

    mount.__resetAcuV2MountForTests();
  });

  it("运行概览装配抛错时给降级卡而非整页空白", async () => {
    const { mount, dashboard } = await mountDashboardPage(createSettings(), createTableData(), {
      breakLogCopy: true,
    });
    const { pushLog } = await import("../../../src/shared/log-buffer");

    pushLog("error", ["[ACU]", "API请求失败: 500 bad gateway"]);
    await Promise.resolve();

    // 装配错落在独立的 logHealthItem：其余四卡正常，日志卡降级
    expect(dashboard.healthItems.value.length).toBe(4);
    expect(dashboard.logHealthItem.value.key).toBe("dashboard-log-fallback");
    const text = document.querySelector("[data-ub-main]")?.textContent || "";
    expect(text).toContain("运行日志卡暂不可用");

    mount.__resetAcuV2MountForTests();
  });


});

