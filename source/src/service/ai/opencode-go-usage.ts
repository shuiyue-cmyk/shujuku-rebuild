
import { isOpencodeGoEndpoint_ACU } from './api-call';

export interface OpencodeGoUsageMeter_ACU {
    percent: number;
    limited: boolean;
    resetsAt: number;
}

export interface OpencodeGoUsage_ACU {
    rolling: OpencodeGoUsageMeter_ACU;
    weekly: OpencodeGoUsageMeter_ACU;
    monthly: OpencodeGoUsageMeter_ACU;
}

export function opencodeGoUsageUrl_ACU(endpointUrl: unknown): string | null {
    if (!isOpencodeGoEndpoint_ACU(endpointUrl)) return null;
    const parsed = new URL(String(endpointUrl));
    if (parsed.protocol !== 'https:') return null;
    return `${parsed.origin}/inference/go/v1/usage`;
}

function parseMeter_ACU(raw: any): OpencodeGoUsageMeter_ACU | null {
    const percent = Number(raw?.percent);
    const resetsAt = Date.parse(String(raw?.resetsAt ?? ''));
    if (!Number.isFinite(percent) || !Number.isFinite(resetsAt)) return null;
    return { percent, limited: raw?.status === 'rate-limited', resetsAt };
}

export async function fetchOpencodeGoUsage_ACU(endpointUrl: string, apiKey: string): Promise<OpencodeGoUsage_ACU> {
    const url = opencodeGoUsageUrl_ACU(endpointUrl);
    if (!url) throw new Error('不是 OpenCode Go 端点');
    const response = await fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    });
    if (response.status === 401) throw new Error('API 密钥无效');
    if (response.status === 403) throw new Error('这个密钥所在的账号没有订阅 OpenCode Go');
    if (!response.ok) throw new Error(`查询失败（HTTP ${response.status}）`);
    const body: any = await response.json().catch((): null => null);
    const rolling = parseMeter_ACU(body?.usage?.rolling);
    const weekly = parseMeter_ACU(body?.usage?.weekly);
    const monthly = parseMeter_ACU(body?.usage?.monthly);
    if (!rolling || !weekly || !monthly) throw new Error('返回格式无法识别，接口可能已变更');
    return { rolling, weekly, monthly };
}
