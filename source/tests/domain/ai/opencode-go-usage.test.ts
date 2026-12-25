import { describe, expect, it, vi } from 'vitest';
import {
  fetchOpencodeGoUsage,
  isOpencodeGoEndpoint,
  resolveOpencodeGoUsageUrl,
} from '@domain/ai';

describe('opencode-go-usage', () => {
  describe('isOpencodeGoEndpoint', () => {
    it('matches opencode.ai with /zen/go/ or /inference/go/ paths', () => {
      expect(isOpencodeGoEndpoint('https://opencode.ai/zen/go/v1')).toBe(true);
      expect(isOpencodeGoEndpoint('https://opencode.ai/inference/go/v1/chat/completions')).toBe(true);
      expect(isOpencodeGoEndpoint('https://sub.opencode.ai/zen/go/v1')).toBe(true);
    });

    it('rejects non-Go paths, lookalike hosts, and invalid URLs', () => {
      expect(isOpencodeGoEndpoint('https://opencode.ai/zen/v1')).toBe(false);
      expect(isOpencodeGoEndpoint('https://evil-opencode.ai/zen/go/v1')).toBe(false);
      expect(isOpencodeGoEndpoint('https://api.openai.com/v1')).toBe(false);
      expect(isOpencodeGoEndpoint('not-a-url')).toBe(false);
      expect(isOpencodeGoEndpoint(null)).toBe(false);
    });
  });

  describe('resolveOpencodeGoUsageUrl', () => {
    it('maps both /zen/go/ and /inference/go/ to HTTPS /inference/go/v1/usage', () => {
      expect(resolveOpencodeGoUsageUrl('https://opencode.ai/zen/go/v1')).toBe(
        'https://opencode.ai/inference/go/v1/usage',
      );
      expect(resolveOpencodeGoUsageUrl('https://opencode.ai/inference/go/v1')).toBe(
        'https://opencode.ai/inference/go/v1/usage',
      );
    });

    it('strictly rejects http, custom port, userinfo, subdomain, and non-Go URLs', () => {
      expect(resolveOpencodeGoUsageUrl('http://opencode.ai/zen/go/v1')).toBeNull();
      expect(resolveOpencodeGoUsageUrl('https://opencode.ai:8443/zen/go/v1')).toBeNull();
      expect(resolveOpencodeGoUsageUrl('https://user:pass@opencode.ai/zen/go/v1')).toBeNull();
      expect(resolveOpencodeGoUsageUrl('https://sub.opencode.ai/zen/go/v1')).toBeNull();
      expect(resolveOpencodeGoUsageUrl('https://api.openai.com/v1')).toBeNull();
    });
  });

  describe('fetchOpencodeGoUsage', () => {
    it('returns null without fetching for non-Go or insecure endpoints', async () => {
      const fetchFn = vi.fn();
      expect(
        await fetchOpencodeGoUsage('https://api.openai.com/v1', 'key', { fetchFn }),
      ).toBeNull();
      expect(
        await fetchOpencodeGoUsage('http://opencode.ai/zen/go/v1', 'key', { fetchFn }),
      ).toBeNull();
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('fetches and parses rolling, weekly, and monthly meters', async () => {
      const fetchFn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        expect(String(url)).toBe('https://opencode.ai/inference/go/v1/usage');
        expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer secret-go-key');
        expect(init?.credentials).toBe('omit');
        expect(init?.redirect).toBe('error');

        return new Response(
          JSON.stringify({
            usage: {
              rolling: { status: 'ok', percent: 25, resetsAt: '2026-12-22T20:00:00.000Z' },
              weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-28T00:00:00.000Z' },
              monthly: { status: 'ok', percent: 42.5, resetsAt: '2027-01-01T00:00:00.000Z' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const usage = await fetchOpencodeGoUsage('https://opencode.ai/zen/go/v1', 'secret-go-key', {
        fetchFn,
      });

      expect(usage).toEqual({
        rolling: {
          percent: 25,
          limited: false,
          resetsAt: Date.parse('2026-12-22T20:00:00.000Z'),
        },
        weekly: {
          percent: 100,
          limited: true,
          resetsAt: Date.parse('2026-12-28T00:00:00.000Z'),
        },
        monthly: {
          percent: 42.5,
          limited: false,
          resetsAt: Date.parse('2027-01-01T00:00:00.000Z'),
        },
      });
    });

    it('throws descriptive errors on 403 or invalid payload', async () => {
      const fetch403 = vi.fn(async () => new Response('Forbidden', { status: 403 }));
      await expect(
        fetchOpencodeGoUsage('https://opencode.ai/zen/go/v1', 'key', { fetchFn: fetch403 }),
      ).rejects.toThrow('没有订阅 OpenCode Go');

      const fetchMalformed = vi.fn(
        async () => new Response(JSON.stringify({ usage: {} }), { status: 200 }),
      );
      await expect(
        fetchOpencodeGoUsage('https://opencode.ai/zen/go/v1', 'key', {
          fetchFn: fetchMalformed,
        }),
      ).rejects.toThrow('返回格式无法识别');
    });
  });
});
