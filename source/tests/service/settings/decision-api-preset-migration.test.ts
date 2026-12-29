/**
 * tests/service/settings/decision-api-preset-migration.test.ts
 * 旧决策连接自动迁移：固定回归样例（3 条预设）、共享摘要不含密钥、幂等重启、空白档案 0 条、
 * 待补全/异常保留、写入失败/仅存内存不标记迁移成功并兼容回读。
 */
import { describe, expect, it } from 'vitest';
import {
  buildDecisionApiPresetMigrationPlan_ACU,
} from '../../../src/service/settings/decision-api-preset-migration';
import {
  DECISION_API_PRESETS_MIGRATION_VERSION_ACU,
} from '../../../src/service/settings/decision-api-preset-service';
import {
  DEFAULT_DECISION_MODEL_ACU,
  DEFAULT_SILICONFLOW_DECISION_MODEL_ACU,
} from '../../../src/shared/decision-gate-defaults';
import { DEFAULT_AIHUBMIX_DECISION_MODEL_ACU } from '../../../src/shared/decision-recall-defaults';
import { sanitizeSettingsForProfileSave_ACU } from '../../../src/data/repositories/profile-repo';

describe('buildDecisionApiPresetMigrationPlan_ACU', () => {
  it('固定回归样例：Agent 与纪要召回共用一条、替换判定独用一条、未选中的免密本地接口保留 → 共 3 条预设', () => {
    const raw = {
      agentChoiceSettings: {
        provider: 'openrouter',
        openrouterApiKey: 'sk-shared-key',
        openrouterModel: 'typesafe/jev-1.14',
        siliconflowApiKey: '',
        siliconflowModel: DEFAULT_SILICONFLOW_DECISION_MODEL_ACU,
        aihubmixApiKey: '',
        aihubmixModel: DEFAULT_AIHUBMIX_DECISION_MODEL_ACU,
        customUrl: '',
        customApiKey: '',
        customModel: '',
        threshold: 3.5,
      },
      decisionRecallSettings: {
        enabled: true,
        provider: 'openrouter',
        openrouterApiKey: 'sk-shared-key',
        openrouterModel: 'typesafe/jev-1.14',
        siliconflowApiKey: '',
        siliconflowModel: DEFAULT_SILICONFLOW_DECISION_MODEL_ACU,
        aihubmixApiKey: '',
        aihubmixModel: DEFAULT_AIHUBMIX_DECISION_MODEL_ACU,
        customUrl: 'http://127.0.0.1:8080/v1/systemone',
        customApiKey: '',
        customModel: 'local-recall',
        recallCount: 20,
      },
      contentOptimizationSettings: {
        enabled: false,
        decisionGate: {
          enabled: false,
          provider: 'openrouter',
          apiKey: 'sk-gate-other-key',
          model: 'typesafe/jev-1.14',
          siliconflowApiKey: '',
          siliconflowModel: DEFAULT_SILICONFLOW_DECISION_MODEL_ACU,
          threshold: 65,
        },
      },
    };

    const plan = buildDecisionApiPresetMigrationPlan_ACU(raw, 'profile-a');
    expect(plan.alreadyMigrated).toBe(false);
    expect(plan.verified).toBe(true);

    const presets = plan.migratedSettings.decisionApiPresets;
    expect(presets).toHaveLength(3);
    expect(plan.migratedSettings.decisionApiPresetsMigrationVersion).toBe(DECISION_API_PRESETS_MIGRATION_VERSION_ACU);

    // Agent 与纪要召回共用一条
    const agentId = plan.migratedSettings.agentChoiceSettings.decisionPresetId;
    const recallId = plan.migratedSettings.decisionRecallSettings.decisionPresetId;
    const gateId = plan.migratedSettings.contentOptimizationSettings.decisionGate.decisionPresetId;
    expect(agentId).toBeTruthy();
    expect(recallId).toBe(agentId);
    expect(gateId).toBeTruthy();
    expect(gateId).not.toBe(agentId);

    // 未选中的免密本地接口已保留，但未自动绑定
    const localPreset = presets.find((p: any) => p.provider === 'custom');
    expect(localPreset).toMatchObject({
      customUrl: 'http://127.0.0.1:8080/v1/systemone',
      apiKey: '',
      model: 'local-recall',
    });
    expect([agentId, recallId, gateId]).not.toContain(localPreset.id);

    // 共享摘要列出 Agent & 纪要召回，绝不含密钥
    expect(plan.summary.sharedGroups).toHaveLength(1);
    expect(plan.summary.sharedGroups[0].features).toEqual(['世界书 Agent', '纪要召回']);
    expect(JSON.stringify(plan.summary)).not.toContain('sk-shared-key');
    expect(JSON.stringify(plan.summary)).not.toContain('sk-gate-other-key');

    // 旧连接字段已从迁移副本清除，业务参数保留
    expect(plan.migratedSettings.agentChoiceSettings.openrouterApiKey).toBeUndefined();
    expect(plan.migratedSettings.agentChoiceSettings.threshold).toBe(3.5);
    expect(plan.migratedSettings.decisionRecallSettings.customUrl).toBeUndefined();
    expect(plan.migratedSettings.decisionRecallSettings.recallCount).toBe(20);
    expect(plan.migratedSettings.contentOptimizationSettings.decisionGate.apiKey).toBeUndefined();
    expect(plan.migratedSettings.contentOptimizationSettings.decisionGate.threshold).toBe(65);

    // 重复加载/重启：不再重复创建，删掉的预设不会复活
    plan.migratedSettings.decisionApiPresets = plan.migratedSettings.decisionApiPresets.filter((p: any) => p.id !== localPreset.id);
    const secondRun = buildDecisionApiPresetMigrationPlan_ACU(plan.migratedSettings, 'profile-a');
    expect(secondRun.alreadyMigrated).toBe(true);
    expect(secondRun.migratedSettings.decisionApiPresets).toHaveLength(2);
  });

  it('空白默认档案只有内置默认值时创建 0 条预设，且不拿备用槽位顶替空选中项', () => {
    const blank = {
      agentChoiceSettings: {
        provider: 'custom',
        openrouterModel: DEFAULT_DECISION_MODEL_ACU,
        siliconflowModel: DEFAULT_SILICONFLOW_DECISION_MODEL_ACU,
        aihubmixModel: DEFAULT_AIHUBMIX_DECISION_MODEL_ACU,
      },
      decisionRecallSettings: {
        provider: 'custom',
        openrouterModel: DEFAULT_DECISION_MODEL_ACU,
        siliconflowModel: DEFAULT_SILICONFLOW_DECISION_MODEL_ACU,
        aihubmixModel: DEFAULT_AIHUBMIX_DECISION_MODEL_ACU,
      },
      contentOptimizationSettings: {
        decisionGate: {
          provider: 'openrouter',
          apiKey: '',
          model: DEFAULT_DECISION_MODEL_ACU,
          siliconflowApiKey: 'sk-backup-only',
          siliconflowModel: DEFAULT_SILICONFLOW_DECISION_MODEL_ACU,
        },
      },
    };
    const plan = buildDecisionApiPresetMigrationPlan_ACU(blank, '');
    expect(plan.verified).toBe(true);
    // 只有 gate 的备用硅基流动槽位有 key，应创建 1 条但 gate 仍未选择（因为原选的是空的 openrouter）
    expect(plan.migratedSettings.decisionApiPresets).toHaveLength(1);
    expect(plan.migratedSettings.contentOptimizationSettings.decisionGate.decisionPresetId).toBe('');

    const trulyBlank = {
      agentChoiceSettings: { provider: 'custom', openrouterModel: DEFAULT_DECISION_MODEL_ACU },
      decisionRecallSettings: { provider: 'custom', siliconflowModel: DEFAULT_SILICONFLOW_DECISION_MODEL_ACU },
      contentOptimizationSettings: { decisionGate: { provider: 'openrouter', apiKey: '', model: DEFAULT_DECISION_MODEL_ACU } },
    };
    const blankPlan = buildDecisionApiPresetMigrationPlan_ACU(trulyBlank, '');
    expect(blankPlan.migratedSettings.decisionApiPresets).toHaveLength(0);
  });

  it('部分填写的自定义连接保留为待补全；异常字段类型阻止标记迁移成功并保留原数据', () => {
    const partial = {
      agentChoiceSettings: {
        provider: 'custom',
        customUrl: 'https://relay.example.com/v1/systemone',
        customApiKey: '',
        customModel: '',
      },
    };
    const partialPlan = buildDecisionApiPresetMigrationPlan_ACU(partial, '');
    expect(partialPlan.verified).toBe(true);
    expect(partialPlan.migratedSettings.decisionApiPresets).toHaveLength(1);
    expect(partialPlan.summary.incompleteNames).toHaveLength(1);

    const anomaly = {
      agentChoiceSettings: {
        provider: 'unknown_provider',
        customUrl: { bad: true },
      },
    };
    const anomalyPlan = buildDecisionApiPresetMigrationPlan_ACU(anomaly, '');
    expect(anomalyPlan.verified).toBe(false);
    expect(anomalyPlan.summary.anomalies.length).toBeGreaterThan(0);
    expect(anomalyPlan.migratedSettings.decisionApiPresetsMigrationVersion).toBeUndefined();
    expect(anomalyPlan.migratedSettings.agentChoiceSettings.provider).toBe('unknown_provider');
  });

  it('sanitizeSettingsForProfileSave_ACU 对已迁移档案剥离残留旧连接字段，未迁移档案保留旧字段', () => {
    const migrated = sanitizeSettingsForProfileSave_ACU({
      decisionApiPresetsMigrationVersion: 1,
      agentChoiceSettings: { decisionPresetId: 'dp_1', openrouterApiKey: 'stale-secret', threshold: 4 },
      decisionRecallSettings: { decisionPresetId: 'dp_1', customUrl: 'http://stale', recallCount: 15 },
      contentOptimizationSettings: { decisionGate: { decisionPresetId: 'dp_1', apiKey: 'stale-key', threshold: 60 } },
    });
    expect(migrated.agentChoiceSettings.openrouterApiKey).toBeUndefined();
    expect(migrated.agentChoiceSettings.threshold).toBe(4);
    expect(migrated.decisionRecallSettings.customUrl).toBeUndefined();
    expect(migrated.contentOptimizationSettings.decisionGate.apiKey).toBeUndefined();

    const unmigrated = sanitizeSettingsForProfileSave_ACU({
      decisionApiPresetsMigrationVersion: 0,
      agentChoiceSettings: { openrouterApiKey: 'keep-during-retry' },
    });
    expect(unmigrated.agentChoiceSettings.openrouterApiKey).toBe('keep-during-retry');
  });
});
