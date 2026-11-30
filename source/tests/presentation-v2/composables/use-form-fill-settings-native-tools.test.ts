// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

const { mockSettings, mockSaveSettings, mockSetCharCardPrompt } = vi.hoisted(() => {
    const settings: any = {
        tableApiPreset: '',
        charCardPrompt: [],
        tableEditLastPairOnly: true,
        discardUnauthorizedTableEditsEnabled: true,
        tableFillNativeToolsEnabled: false,
        tableContextExtractTags: '',
        tableContextExcludeTags: '',
        tableContextExtractRules: [],
        tableContextExcludeRules: [],
        promptTemplateSettings: { enabled: false },
    };
    return {
        mockSettings: settings,
        mockSaveSettings: vi.fn(() => ({ saved: true })),
        mockSetCharCardPrompt: vi.fn(() => ({ ok: true })),
    };
});

vi.mock('../../../src/service/runtime/state-manager', () => ({
    get settings_ACU() { return mockSettings; },
}));

vi.mock('../../../src/service/settings/settings-service', () => ({
    saveSettings_ACU: mockSaveSettings,
}));

vi.mock('../../../src/service/settings/settings-write-service', () => ({
    setUpdateNumberFields_ACU: vi.fn(() => ({ ok: true })),
    setTableContextRules_ACU: vi.fn(() => ({ ok: true })),
    setCharCardPrompt_ACU: mockSetCharCardPrompt,
}));

vi.mock('../../../src/service/settings/feature-preset-reference-service', () => ({
    setFeatureApiPreset_ACU: vi.fn(() => ({ ok: true })),
}));

vi.mock('../../../src/service/table/storage-mode', () => ({
    getCurrentStorageMode: () => 'sqlite',
}));

import { useFormFillSettings } from '../../../src/presentation-v2/composables/useFormFillSettings';
import { buildTableFillDefaultPromptSegments_ACU } from '../../../src/service/ai/prompt-builder/table-fill-tools';
import { DEFAULT_CHAR_CARD_PROMPT_SQL_ACU } from '../../../src/shared/defaults-json.js';

function mainTextOf(segments: any[]): string {
    const main = segments.find(segment => segment?.mainSlot === 'A' || segment?.isMain === true);
    return String(main?.content ?? '');
}

function defaultMainText(toolEnabled: boolean): string {
    return mainTextOf(buildTableFillDefaultPromptSegments_ACU(
        DEFAULT_CHAR_CARD_PROMPT_SQL_ACU as any[],
        toolEnabled,
    ));
}

beforeEach(() => {
    setActivePinia(createPinia());
    mockSettings.charCardPrompt = [];
    mockSettings.tableFillNativeToolsEnabled = false;
    mockSaveSettings.mockClear();
    mockSetCharCardPrompt.mockClear();
});

describe('填表工具开关与默认主段', () => {
    it('开关开启但设置里存着正文版默认主段（关闭时保存的）时，仍判定为「使用默认」', () => {
        mockSettings.tableFillNativeToolsEnabled = true;
        mockSettings.charCardPrompt = buildTableFillDefaultPromptSegments_ACU(
            DEFAULT_CHAR_CARD_PROMPT_SQL_ACU as any[],
            false,
        );

        const settings = useFormFillSettings();
        expect(settings.promptTemplateMode.value).toBe('default');
        expect(mainTextOf(settings.promptSegments.value)).toContain('必须调用 table_sql');
    });

    it('开关开启时保存提示词：未改写的主段落盘为正文版默认（不得持久化工具版要求）', () => {
        mockSettings.tableFillNativeToolsEnabled = true;
        mockSettings.charCardPrompt = buildTableFillDefaultPromptSegments_ACU(
            DEFAULT_CHAR_CARD_PROMPT_SQL_ACU as any[],
            true,
        );

        const settings = useFormFillSettings();
        settings.savePrompt();

        expect(mockSetCharCardPrompt).toHaveBeenCalledTimes(1);
        const written = mockSetCharCardPrompt.mock.calls[0][0];
        expect(mainTextOf(written)).toBe(defaultMainText(false));
        expect(mainTextOf(written)).not.toContain('必须调用 table_sql');
        expect(mainTextOf(settings.promptSegments.value)).toContain('必须调用 table_sql');
        expect(settings.promptTemplateMode.value).toBe('default');
    });

    it('开关开启时保存：只改过非主段，落盘保留改写、缓冲区也保留（不得被纯默认覆盖）', () => {
        mockSettings.tableFillNativeToolsEnabled = true;
        mockSettings.charCardPrompt = buildTableFillDefaultPromptSegments_ACU(
            DEFAULT_CHAR_CARD_PROMPT_SQL_ACU as any[],
            true,
        );

        const settings = useFormFillSettings();
        settings.addPromptSegment('bottom');
        const last = settings.promptSegments.value.length - 1;
        settings.updatePromptSegment(last, { content: '用户追加段（只改非主段）' });
        settings.savePrompt();

        const written = mockSetCharCardPrompt.mock.calls[0][0];
        expect(written.map((s: any) => String(s.content))).toContain('用户追加段（只改非主段）');
        expect(settings.promptSegments.value.map((s: any) => String(s.content)))
            .toContain('用户追加段（只改非主段）');
        expect(mainTextOf(settings.promptSegments.value)).toContain('必须调用 table_sql');
    });

    it('开关关闭时保存：缓冲区带着工具版主段仍须回落正文版（导出→关开关→导入路径）', async () => {
        mockSettings.tableFillNativeToolsEnabled = true;
        mockSettings.charCardPrompt = buildTableFillDefaultPromptSegments_ACU(
            DEFAULT_CHAR_CARD_PROMPT_SQL_ACU as any[],
            true,
        );
        const settings = useFormFillSettings();
        expect(mainTextOf(settings.promptSegments.value)).toContain('必须调用 table_sql');

        mockSettings.tableFillNativeToolsEnabled = false;
        settings.savePrompt();

        const written = mockSetCharCardPrompt.mock.calls[0][0];
        expect(mainTextOf(written)).toBe(defaultMainText(false));
        expect(mainTextOf(written)).not.toContain('必须调用 table_sql');
    });

    it('保存自定义提示词时自动关闭工具开关（而不是留着开关亮着再灰掉）', () => {
    mockSettings.tableFillNativeToolsEnabled = true;
    mockSettings.charCardPrompt = buildTableFillDefaultPromptSegments_ACU(
        DEFAULT_CHAR_CARD_PROMPT_SQL_ACU as any[],
        true,
    );

    const settings = useFormFillSettings();
    expect(settings.nativeToolsEnabled.value).toBe(true);

    const index = settings.promptSegments.value.findIndex(s => s.mainSlot === 'A' || s.isMain);
    settings.promptSegments.value[index] = {
        ...settings.promptSegments.value[index],
        content: '用户改写的填表主段。',
    };
    settings.savePrompt();

    expect(settings.nativeToolsEnabled.value, '保存自定义提示词后应自动关闭').toBe(false);
    expect(mockSettings.tableFillNativeToolsEnabled).toBe(false);
    expect(settings.nativeToolsDisabled.value, '关闭后应呈灰态').toBe(true);
    expect(mainTextOf(mockSetCharCardPrompt.mock.calls[0][0])).toBe('用户改写的填表主段。');
    expect(settings.promptTemplateMode.value).toBe('custom');
});

it('保存的仍是默认提示词时，工具开关保持原状态', () => {
    mockSettings.tableFillNativeToolsEnabled = true;
    mockSettings.charCardPrompt = buildTableFillDefaultPromptSegments_ACU(
        DEFAULT_CHAR_CARD_PROMPT_SQL_ACU as any[],
        true,
    );

    const settings = useFormFillSettings();
    settings.savePrompt();

    expect(settings.nativeToolsEnabled.value, '默认提示词不得触发自动关闭').toBe(true);
    expect(settings.promptTemplateMode.value).toBe('default');
});

it('锁定文案按开关状态分叉：已开启时说「可关闭」，关闭时说「不可用」', () => {
        mockSettings.tableFillNativeToolsEnabled = false;
        const stored = buildTableFillDefaultPromptSegments_ACU(
            DEFAULT_CHAR_CARD_PROMPT_SQL_ACU as any[],
            false,
        );
        stored[stored.findIndex(s => s.mainSlot === 'A' || s.isMain)].content = '用户自定义主段';
        mockSettings.charCardPrompt = stored;

        const off = useFormFillSettings();
        expect(off.nativeToolsLockedReason.value).toContain('不可用');

        mockSettings.tableFillNativeToolsEnabled = true;
        const on = useFormFillSettings();
        expect(on.nativeToolsLockedReason.value).toContain('可关闭');
    });

    it('提示词已自定义时，程序化开启工具开关也被拒绝（UI 置灰之外的第二道闸）', () => {
        mockSettings.tableFillNativeToolsEnabled = false;
        const stored = buildTableFillDefaultPromptSegments_ACU(
            DEFAULT_CHAR_CARD_PROMPT_SQL_ACU as any[],
            false,
        );
        stored[stored.findIndex(s => s.mainSlot === 'A' || s.isMain)].content = '用户自定义主段';
        mockSettings.charCardPrompt = stored;

        const settings = useFormFillSettings();
        settings.setNativeToolsEnabled(true);

        expect(settings.nativeToolsEnabled.value, '自定义提示词下不得开启').toBe(false);
        expect(mockSettings.tableFillNativeToolsEnabled).toBe(false);
        expect(settings.message.value?.text).toContain('已自定义');
    });

    it('提示词为默认时，工具开关可用且无锁定原因', () => {
        mockSettings.charCardPrompt = buildTableFillDefaultPromptSegments_ACU(
            DEFAULT_CHAR_CARD_PROMPT_SQL_ACU as any[],
            false,
        );

        const settings = useFormFillSettings();
        expect(settings.promptTemplateMode.value).toBe('default');
        expect(settings.nativeToolsLockedReason.value).toBe('');
    });

    it('提示词已自定义但工具已开启时：允许关闭（不得变成关不掉的死角）', () => {
        mockSettings.tableFillNativeToolsEnabled = true;
        const stored = buildTableFillDefaultPromptSegments_ACU(
            DEFAULT_CHAR_CARD_PROMPT_SQL_ACU as any[],
            true,
        );
        stored[stored.findIndex(s => s.mainSlot === 'A' || s.isMain)].content = '用户在工具版上改的主段';
        mockSettings.charCardPrompt = stored;

        const settings = useFormFillSettings();
        expect(settings.promptTemplateMode.value).toBe('custom');
        expect(settings.nativeToolsDisabled.value, '已开启时不得置灰（要留关闭出口）').toBe(false);

        settings.setNativeToolsEnabled(false);
        expect(settings.nativeToolsEnabled.value, '必须能关闭').toBe(false);
        expect(mockSettings.tableFillNativeToolsEnabled).toBe(false);
    });

    it('提示词编辑器载入默认提示词后，锁定解除、开关可重新开启', () => {
    mockSettings.tableFillNativeToolsEnabled = true;
    const stored = buildTableFillDefaultPromptSegments_ACU(
        DEFAULT_CHAR_CARD_PROMPT_SQL_ACU as any[],
        true,
    );
    stored[stored.findIndex(s => s.mainSlot === 'A' || s.isMain)].content = '用户改过的主段';
    mockSettings.charCardPrompt = stored;

    const settings = useFormFillSettings();
    expect(settings.promptTemplateMode.value).toBe('custom');

    settings.resetPrompt();
    expect(settings.promptTemplateMode.value).toBe('default');
    expect(settings.nativeToolsDisabled.value, '恢复默认后不得再置灰').toBe(false);

    settings.setNativeToolsEnabled(false);
    expect(settings.nativeToolsEnabled.value).toBe(false);
    settings.setNativeToolsEnabled(true);
    expect(settings.nativeToolsEnabled.value, '恢复默认后可重新开启').toBe(true);
});

    it('载入归一只在整份等于另一套默认时生效：用户改过 B 段则整份保留', () => {
        mockSettings.tableFillNativeToolsEnabled = true;
        const stored = buildTableFillDefaultPromptSegments_ACU(
            DEFAULT_CHAR_CARD_PROMPT_SQL_ACU as any[],
            false,
        );
        stored.push({ role: 'user', content: '用户追加段', enabled: true, deletable: true });
        mockSettings.charCardPrompt = stored;

        const settings = useFormFillSettings();
        expect(settings.promptTemplateMode.value).toBe('custom');
        const texts = settings.promptSegments.value.map((segment: any) => String(segment.content));
        expect(texts).toContain('用户追加段');
    });

    it('开关开启时保存提示词：用户改写过的主段原样落盘', () => {
        mockSettings.tableFillNativeToolsEnabled = true;
        mockSettings.charCardPrompt = buildTableFillDefaultPromptSegments_ACU(
            DEFAULT_CHAR_CARD_PROMPT_SQL_ACU as any[],
            true,
        );

        const settings = useFormFillSettings();
        const index = settings.promptSegments.value.findIndex(s => s.mainSlot === 'A' || s.isMain);
        settings.promptSegments.value[index] = {
            ...settings.promptSegments.value[index],
            content: `${settings.promptSegments.value[index].content}\n用户补充要求`,
        };
        settings.savePrompt();

        const written = mockSetCharCardPrompt.mock.calls[0][0];
        expect(mainTextOf(written)).toContain('用户补充要求');
    });

    it('开关从关到开：仍用默认提示词时编辑器跟随切到工具版；用户改写过的原样保留', () => {
        mockSettings.tableFillNativeToolsEnabled = false;
        mockSettings.charCardPrompt = buildTableFillDefaultPromptSegments_ACU(
            DEFAULT_CHAR_CARD_PROMPT_SQL_ACU as any[],
            false,
        );

        const settings = useFormFillSettings();
        expect(settings.promptTemplateMode.value).toBe('default');
        settings.setNativeToolsEnabled(true);
        expect(settings.nativeToolsEnabled.value).toBe(true);
        expect(mainTextOf(settings.promptSegments.value)).toContain('必须调用 table_sql');

        const customized = useFormFillSettings();
        const idx = customized.promptSegments.value.findIndex(s => s.mainSlot === 'A' || s.isMain);
        customized.promptSegments.value[idx] = {
            ...customized.promptSegments.value[idx],
            content: '自定义主段：只按正文输出 SQL。',
        };
        customized.setNativeToolsEnabled(false);
        expect(customized.nativeToolsEnabled.value, '关闭方向必须真的生效').toBe(false);
        expect(mainTextOf(customized.promptSegments.value)).toBe('自定义主段：只按正文输出 SQL。');
    });
});

describe('R10A-12 refresh 保留未保存的提示词编辑', () => {
    beforeEach(() => {
        setActivePinia(createPinia());
    });

    it('提示词有未保存修改时 refresh 不重置编辑缓冲与 dirty', () => {
        const settings = useFormFillSettings();
        settings.refresh();
        settings.updatePromptSegment(0, { content: '编辑到一半' });
        expect(settings.promptDirty.value).toBe(true);

        settings.refresh();

        expect(settings.promptDirty.value).toBe(true);
        expect(settings.promptSegments.value[0].content).toBe('编辑到一半');
    });
});
