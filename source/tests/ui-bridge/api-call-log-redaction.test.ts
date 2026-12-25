// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NOOP_LOGGER } from '@core/contracts';
import { createUdbAppRuntime } from '@app/runtime';
import { sanitizeProviderErrorText } from '@domain/ai/protocol-adapter';
import { redactEndpointToHost } from '@domain/ai/call-log-buffer';
import {
  UiApiCallLogStore,
  UiLogBuffer,
  bindUiBridge,
  isSensitiveHeaderName,
  isSensitiveSecretKey,
  maskSensitiveLogText,
  sanitizeApiCallLogEntry,
  sanitizeHeaderLinesText,
  sanitizeHeaderValue,
  unbindUiBridge,
} from '@ui-bridge';
import { buildDebugExportPayload_ACU } from '../../src/presentation-v2/composables/useDebugPanel';

const STORAGE_KEY_ENTRIES = 'acu_api_call_log_entries';

const SECRETS = [
  'sk-ant-api03-SUPERSECRETANTHROPIC99999',
  'sk-or-v1-SUPERSECRETOPENROUTER88888',
  'sk-proj-SUPERSECRETOAI77777',
  'sk-PLAINSECRET66666',
  'AIzaSySUPERSECRETGEMINI55555',
  'gsk_SUPERSECRETGROQ44444',
  'nvapi-SUPERSECRETNVIDIA33333',
  'ghp_SUPERSECRETGITHUB22222',
  'xai-SUPERSECRETXAI11111',
  'csk-SUPERSECRETCEREBRAS00000',
  'csrf-secret-token-xyz',
  'opencode-session-uuid-secret',
  'custom-cookie-sid=abc123',
  'my-short',
  'pAssw0rd!',
  'proxy-pw-secret-999',
  'nested-body-secret-456',
  'raw-auth-token-abc',
  'dXNlcjpwYXNzMTIz',
] as const;

function assertNoSecrets(text: string): void {
  for (const secret of SECRETS) {
    expect(text, `leaked secret: ${secret}`).not.toContain(secret);
  }
}

beforeEach(() => {
  localStorage.clear();
  unbindUiBridge();
});

afterEach(() => {
  unbindUiBridge();
  localStorage.clear();
});

describe('log-buffer redaction helpers', () => {
  it('classifies sensitive header names and secret keys accurately without false positives on token counts', () => {
    expect(isSensitiveHeaderName('Authorization')).toBe(true);
    expect(isSensitiveHeaderName('Proxy-Authorization')).toBe(true);
    expect(isSensitiveHeaderName('X-API-Key')).toBe(true);
    expect(isSensitiveHeaderName('x-goog-api-key')).toBe(true);
    expect(isSensitiveHeaderName('x-csrf-token')).toBe(true);
    expect(isSensitiveHeaderName('csrf-token')).toBe(true);
    expect(isSensitiveHeaderName('x-opencode-session')).toBe(true);
    expect(isSensitiveHeaderName('x-auth-token')).toBe(true);
    expect(isSensitiveHeaderName('x-access-token')).toBe(true);
    expect(isSensitiveHeaderName('Cookie')).toBe(true);
    expect(isSensitiveHeaderName('Set-Cookie')).toBe(true);
    expect(isSensitiveHeaderName('X-Custom-Token')).toBe(true);
    expect(isSensitiveHeaderName('Content-Type')).toBe(false);
    expect(isSensitiveHeaderName('anthropic-version')).toBe(false);

    expect(isSensitiveSecretKey('apiKey')).toBe(true);
    expect(isSensitiveSecretKey('api_key')).toBe(true);
    expect(isSensitiveSecretKey('api-key')).toBe(true);
    expect(isSensitiveSecretKey('apikey')).toBe(true);
    expect(isSensitiveSecretKey('proxy_password')).toBe(true);
    expect(isSensitiveSecretKey('proxyPassword')).toBe(true);
    expect(isSensitiveSecretKey('password')).toBe(true);
    expect(isSensitiveSecretKey('passwd')).toBe(true);
    expect(isSensitiveSecretKey('secret')).toBe(true);
    expect(isSensitiveSecretKey('token')).toBe(true);
    expect(isSensitiveSecretKey('access_token')).toBe(true);
    expect(isSensitiveSecretKey('refresh_token')).toBe(true);
    expect(isSensitiveSecretKey('authorization')).toBe(true);
    expect(isSensitiveSecretKey('auth')).toBe(true);
    expect(isSensitiveSecretKey('bearer')).toBe(true);
    expect(isSensitiveSecretKey('cookie')).toBe(true);
    expect(isSensitiveSecretKey('x-api-key')).toBe(true);
    expect(isSensitiveSecretKey('x-goog-api-key')).toBe(true);
    expect(isSensitiveSecretKey('x-csrf-token')).toBe(true);
    expect(isSensitiveSecretKey('x-opencode-session')).toBe(true);
    expect(isSensitiveSecretKey('max_tokens')).toBe(false);
    expect(isSensitiveSecretKey('promptTokens')).toBe(false);
    expect(isSensitiveSecretKey('completionTokens')).toBe(false);
  });

  it('masks header values without leaking any prefix chars and scans non-sensitive headers', () => {
    expect(sanitizeHeaderValue('Authorization', 'Bearer sk-ant-api03-SUPERSECRETANTHROPIC99999')).toBe('Bearer ***');
    expect(sanitizeHeaderValue('Authorization', 'Bearer x')).toBe('Bearer ***');
    expect(sanitizeHeaderValue('Proxy-Authorization', 'Basic dXNlcjpwYXNzMTIz')).toBe('Basic ***');
    expect(sanitizeHeaderValue('Authorization', 'raw-auth-token-abc')).toBe('***');
    expect(sanitizeHeaderValue('x-api-key', 'sk-proj-SUPERSECRETOAI77777')).toBe('***');
    expect(sanitizeHeaderValue('x-custom-note', 'contains sk-or-v1-SUPERSECRETOPENROUTER88888')).toBe('contains sk-or-***');
    expect(sanitizeHeaderValue('Content-Type', 'application/json')).toBe('application/json');

    const maskedLines = sanitizeHeaderLinesText([
      'Authorization: Bearer sk-ant-api03-SUPERSECRETANTHROPIC99999',
      'x-api-key: sk-proj-SUPERSECRETOAI77777',
      'x-goog-api-key: AIzaSySUPERSECRETGEMINI55555',
      'x-csrf-token: csrf-secret-token-xyz',
      'x-opencode-session: opencode-session-uuid-secret',
      'Set-Cookie: custom-cookie-sid=abc123; Path=/; HttpOnly',
      'Content-Type: application/json',
    ].join('\n'));
    expect(maskedLines).toContain('Authorization: Bearer ***');
    expect(maskedLines).toContain('x-api-key: ***');
    expect(maskedLines).toContain('x-goog-api-key: ***');
    expect(maskedLines).toContain('x-csrf-token: ***');
    expect(maskedLines).toContain('x-opencode-session: ***');
    expect(maskedLines).toContain('Set-Cookie: ***');
    expect(maskedLines).toContain('Content-Type: application/json');
    assertNoSecrets(maskedLines);
  });

  it('redacts all secret formats in UiLogBuffer and maskSensitiveLogText', () => {
    const buffer = new UiLogBuffer({ capacity: 20 });
    buffer.info('short bearer', 'Authorization: Bearer my-short');
    buffer.info('basic auth', 'Authorization: Basic dXNlcjpwYXNzMTIz');
    buffer.info('bare auth', 'Authorization: raw-auth-token-abc');
    buffer.info(
      'url creds',
      'https://alice:pAssw0rd!@relay.example.com/v1?key=AIzaSySUPERSECRETGEMINI55555&api_key=sk-PLAINSECRET66666&proxy_password=proxy-pw-secret-999&auth=raw-auth-token-abc',
    );
    buffer.info(
      'vendor prefixes',
      [
        'sk-ant-api03-SUPERSECRETANTHROPIC99999',
        'sk-or-v1-SUPERSECRETOPENROUTER88888',
        'sk-proj-SUPERSECRETOAI77777',
        'sk-PLAINSECRET66666',
        'AIzaSySUPERSECRETGEMINI55555',
        'gsk_SUPERSECRETGROQ44444',
        'nvapi-SUPERSECRETNVIDIA33333',
        'ghp_SUPERSECRETGITHUB22222',
        'xai-SUPERSECRETXAI11111',
        'csk-SUPERSECRETCEREBRAS00000',
      ].join(' '),
    );
    buffer.info('escaped header json', '{"custom_include_headers":"Authorization: Bearer sk-PLAINSECRET66666\\nx-api-key: sk-ant-api03-SUPERSECRETANTHROPIC99999"}');

    const serialized = JSON.stringify(buffer.getEntries());
    assertNoSecrets(serialized);
    expect(serialized).toContain('Bearer ***');
    expect(serialized).toContain('Basic ***');
    expect(serialized).toContain('https://***:***@relay.example.com/v1');
    expect(serialized).toContain('key=***');
    expect(serialized).toContain('sk-ant-***');
    expect(serialized).toContain('sk-or-***');
    expect(serialized).toContain('sk-proj-***');
    expect(serialized).toContain('AIza***');
    expect(serialized).toContain('gsk_***');
    expect(serialized).toContain('nvapi-***');
    expect(serialized).toContain('ghp_***');
    expect(serialized).toContain('xai-***');
    expect(serialized).toContain('csk-***');

    // Token usage counters must remain intact
    expect(maskSensitiveLogText('max_tokens: 2048, prompt_tokens: 100, completion_tokens: 50')).toBe(
      'max_tokens: 2048, prompt_tokens: 100, completion_tokens: 50',
    );
  });
});

describe('UiApiCallLogStore adversarial redaction', () => {
  it('parses string requestHeaders by line and redacts tavern proxy payloads, headers, messages, and URLs', async () => {
    const store = new UiApiCallLogStore(50);
    const includeHeaders = [
      'Authorization: Bearer sk-ant-api03-SUPERSECRETANTHROPIC99999',
      'x-api-key: sk-proj-SUPERSECRETOAI77777',
      'x-goog-api-key: AIzaSySUPERSECRETGEMINI55555',
      'x-csrf-token: csrf-secret-token-xyz',
      'x-opencode-session: opencode-session-uuid-secret',
      'X-Custom-Note: note-ok sk-PLAINSECRET66666',
      'Content-Type: application/json',
    ].join('\n');

    const id = store.start({
      channel: 'tavern',
      kind: 'chat',
      source: '填表',
      presetName: '转接预设',
      model: 'claude-sonnet-4-5',
      format: 'claude_messages',
      url: 'https://alice:pAssw0rd!@relay.example.com/v1?key=AIzaSySUPERSECRETGEMINI55555',
      proxyPath: '/api/backends/chat-completions/generate?token=raw-auth-token-abc',
      requestHeaders: includeHeaders,
      requestMessages: [
        {
          role: 'user',
          content: 'test key sk-or-v1-SUPERSECRETOPENROUTER88888',
          toolCalls: [{ name: 'fetch', arguments: '{"api_key":"sk-PLAINSECRET66666"}' }],
        },
      ],
      requestBody: {
        model: 'claude-sonnet-4-5',
        proxy_password: 'proxy-pw-secret-999',
        reverse_proxy: 'https://alice:pAssw0rd!@relay.example.com/v1?api_key=sk-PLAINSECRET66666',
        custom_url: 'https://relay.example.com/v1?key=AIzaSySUPERSECRETGEMINI55555',
        custom_include_headers: includeHeaders,
        custom_include_body: JSON.stringify({
          secret: 'nested-body-secret-456',
          nested: { token: 'raw-auth-token-abc', note: 'gsk_SUPERSECRETGROQ44444' },
        }),
      },
    });

    // Ensure string requestHeaders was NOT split char-by-char
    const pending = store.getEntries()[0]!;
    expect(pending.requestHeaders.length).toBe(7);
    expect(pending.requestHeaders[0]).toEqual({ name: 'Authorization', value: 'Bearer ***' });
    expect(pending.requestHeaders[1]).toEqual({ name: 'x-api-key', value: '***' });
    expect(pending.requestHeaders[2]).toEqual({ name: 'x-goog-api-key', value: '***' });
    expect(pending.requestHeaders[3]).toEqual({ name: 'x-csrf-token', value: '***' });
    expect(pending.requestHeaders[4]).toEqual({ name: 'x-opencode-session', value: '***' });
    expect(pending.requestHeaders[5]).toEqual({ name: 'X-Custom-Note', value: 'note-ok sk-***' });
    expect(pending.requestHeaders[6]).toEqual({ name: 'Content-Type', value: 'application/json' });
    expect(pending.requestHeaders.every(h => h.name.length > 1)).toBe(true);

    // Finish with echoed secrets in every output field
    store.finish(id, {
      status: 'error',
      httpStatus: 401,
      responseText: 'echo sk-ant-api03-SUPERSECRETANTHROPIC99999',
      reasoningText: 'thinking Bearer my-short',
      responseToolCalls: [{ name: 'debug', arguments: '{"secret":"nested-body-secret-456"}' }],
      responseRawText: '{"error":"invalid Authorization: Bearer sk-proj-SUPERSECRETOAI77777"}',
      error: 'Request failed for https://alice:pAssw0rd!@relay.example.com/v1?key=AIzaSySUPERSECRETGEMINI55555',
    });

    const json = JSON.stringify(store.getEntries());
    assertNoSecrets(json);
    expect(json).toContain('Bearer ***');

    // Persisted after flush (writes are debounced/async), already clean
    await store.flushPersistence();
    const persisted = localStorage.getItem(STORAGE_KEY_ENTRIES) ?? '';
    expect(persisted.length).toBeGreaterThan(0);
    assertNoSecrets(persisted);
  });

  it('handles Record and tuple array requestHeaders and non-JSON requestBodyText', () => {
    const store = new UiApiCallLogStore(20);
    store.start({
      channel: 'direct',
      url: 'https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSySUPERSECRETGEMINI55555',
      requestHeaders: {
        'x-goog-api-key': 'AIzaSySUPERSECRETGEMINI55555',
        'x-opencode-session': 'opencode-session-uuid-secret',
        Cookie: 'custom-cookie-sid=abc123; theme=dark',
      },
      requestBodyText: 'raw non-json body with proxy_password=proxy-pw-secret-999 and nvapi-SUPERSECRETNVIDIA33333',
    });
    store.start({
      channel: 'direct',
      url: 'https://api.example.com/v1',
      requestHeaders: [
        ['x-custom-secret', 'nested-body-secret-456'],
        ['x-api-key', 'ghp_SUPERSECRETGITHUB22222'],
      ],
      requestBodyText: JSON.stringify({
        api_key: 'xai-SUPERSECRETXAI11111',
        custom_include_headers: 'Authorization: Bearer csk-SUPERSECRETCEREBRAS00000',
      }),
    });

    const serialized = JSON.stringify(store.getEntries());
    assertNoSecrets(serialized);
  });

  it('re-sanitizes dirty legacy localStorage entries on construction and overwrites localStorage', async () => {
    const dirtyEntries = [
      {
        id: 7,
        startedAt: Date.now() - 1000,
        status: 'error',
        channel: 'tavern',
        kind: 'chat',
        source: '填表',
        model: 'gpt-4o',
        stream: false,
        method: 'POST',
        url: 'https://alice:pAssw0rd!@relay.example.com/v1?key=AIzaSySUPERSECRETGEMINI55555',
        proxyPath: '/api/backends/chat-completions/generate',
        requestHeaders: [
          { name: 'Authorization', value: 'Bearer sk-ant-api03-SUPERSECRETANTHROPIC99999' },
          { name: 'x-csrf-token', value: 'csrf-secret-token-xyz' },
        ],
        requestMessages: [{ role: 'user', content: 'sk-or-v1-SUPERSECRETOPENROUTER88888' }],
        requestBodyText: JSON.stringify({
          proxy_password: 'proxy-pw-secret-999',
          custom_include_headers: 'Authorization: Bearer sk-proj-SUPERSECRETOAI77777\nx-api-key: sk-PLAINSECRET66666',
        }),
        responseText: 'leak gsk_SUPERSECRETGROQ44444',
        reasoningText: 'leak nvapi-SUPERSECRETNVIDIA33333',
        responseToolCalls: [{ name: 't', arguments: '{"token":"raw-auth-token-abc"}' }],
        responseRawText: '{"key":"xai-SUPERSECRETXAI11111"}',
        error: 'failed ghp_SUPERSECRETGITHUB22222',
      },
    ];
    localStorage.setItem(STORAGE_KEY_ENTRIES, JSON.stringify(dirtyEntries));

    const store = new UiApiCallLogStore(50);
    const inMemory = JSON.stringify(store.getEntries());
    assertNoSecrets(inMemory);
    expect(inMemory).toContain('Bearer ***');

    await store.flushPersistence();
    const overwritten = localStorage.getItem(STORAGE_KEY_ENTRIES) ?? '';
    assertNoSecrets(overwritten);
    expect(overwritten).toContain('Bearer ***');

    // Also verify direct helper idempotency
    const entry = store.getEntries()[0]!;
    expect(sanitizeApiCallLogEntry(entry)).toEqual(entry);
  });
});

describe('protocol-adapter & call-log-buffer sanitization', () => {
  it('redacts URL userinfo, extra headers, and all vendor key prefixes in sanitizeProviderErrorText', () => {
    const raw = [
      'Failed at https://alice:pAssw0rd!@relay.example.com/v1?key=AIzaSySUPERSECRETGEMINI55555',
      'x-goog-api-key: AIzaSySUPERSECRETGEMINI55555',
      'x-csrf-token: csrf-secret-token-xyz',
      'x-opencode-session: opencode-session-uuid-secret',
      'sk-ant-api03-SUPERSECRETANTHROPIC99999',
      'sk-or-v1-SUPERSECRETOPENROUTER88888',
      'sk-proj-SUPERSECRETOAI77777',
      'sk-PLAINSECRET66666',
      'gsk_SUPERSECRETGROQ44444',
      'nvapi-SUPERSECRETNVIDIA33333',
      'ghp_SUPERSECRETGITHUB22222',
      'xai-SUPERSECRETXAI11111',
      'csk-SUPERSECRETCEREBRAS00000',
    ].join('\n');

    const sanitized = sanitizeProviderErrorText(raw);
    assertNoSecrets(sanitized);
    expect(sanitized).toContain('https://***:***@relay.example.com/v1');
    expect(redactEndpointToHost('https://alice:pAssw0rd!@relay.example.com/v1?key=AIzaSySUPERSECRETGEMINI55555')).toBe(
      'https://relay.example.com',
    );
  });
});

describe('useDebugPanel full export redaction', () => {
  it('redacts settingsSnapshot (including requestHeadersRaw, decisionRecallSettings, vectorMemoryConfigGlobal), performanceSpans, and logs', async () => {
    const store: Record<string, unknown> = {};
    const win: Record<string, unknown> = {
      SillyTavern: {
        getContext: () => ({
          chat: [],
          chatId: 'debug-redaction-chat',
          extensionSettings: store,
          eventSource: { on: () => {}, removeListener: () => {}, emit: () => {} },
          eventTypes: {
            CHAT_CHANGED: 'chat_id_changed',
            MAIN_API_CHANGED: 'apiChanged',
            GENERATION_AFTER_COMMANDS: 'gac',
            CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
            GENERATE_AFTER_DATA: 'gad',
          },
          saveSettingsDebounced: () => {},
          saveChat: async () => {},
        }),
      },
    };
    const runtime = createUdbAppRuntime({
      getWindow: () => win,
      mountGlobalApi: false,
      logger: NOOP_LOGGER,
    });
    await runtime.start();
    const binding = bindUiBridge(runtime);

    try {
      await runtime.services.settings.withWrite(draft => {
        const profile = draft.profiles['']!;
        profile.sections['apiPresets'] = [
          {
            name: 'test-preset',
            endpoint: 'https://alice:pAssw0rd!@relay.example.com/v1?key=AIzaSySUPERSECRETGEMINI55555',
            apiKey: 'sk-ant-api03-SUPERSECRETANTHROPIC99999',
            requestHeadersRaw: 'Authorization: Bearer sk-proj-SUPERSECRETOAI77777\nx-csrf-token: csrf-secret-token-xyz',
          },
        ];
        profile.sections['decisionRecallSettings'] = {
          apiKey: 'gsk_SUPERSECRETGROQ44444',
          endpoint: 'https://api.example.com/v1?api_key=sk-PLAINSECRET66666',
        };
        profile.sections['vectorMemoryConfigGlobal'] = {
          apiKey: 'nvapi-SUPERSECRETNVIDIA33333',
        };
      });

      const span = runtime.services.tracer.startSpan('test-span');
      span.end({
        endpoint: 'https://alice:pAssw0rd!@relay.example.com/v1?key=AIzaSySUPERSECRETGEMINI55555',
        apiKey: 'ghp_SUPERSECRETGITHUB22222',
      });

      const { useDebugPanel } = await import('../../src/presentation-v2/composables/useDebugPanel');
      const { createApp } = await import('vue');
      const { createPinia } = await import('pinia');
      const host = document.createElement('div');
      document.body.appendChild(host);
      let panelRef: ReturnType<typeof useDebugPanel> | null = null;
      const app = createApp({
        setup() {
          panelRef = useDebugPanel();
          return () => null;
        },
      });
      app.use(createPinia());
      app.mount(host);

      try {
        panelRef!.startDebug('full');

        const payload = buildDebugExportPayload_ACU([
          {
            timestamp: Date.now(),
            level: 'error',
            tag: 'API',
            message: 'Authorization: Bearer sk-or-v1-SUPERSECRETOPENROUTER88888 failed',
          },
        ]);
        panelRef!.stopDebug();

        const serialized = JSON.stringify(payload);
        assertNoSecrets(serialized);
        expect(serialized).toContain('Bearer ***');
        expect(serialized).toContain('x-csrf-token: ***');
        expect(serialized).toContain('https://***:***@relay.example.com/v1');
        expect(binding.runtime.services.tracer.getRecentSpans(5).length).toBeGreaterThan(0);
      } finally {
        app.unmount();
        host.remove();
      }
    } finally {
      unbindUiBridge();
      await runtime.dispose();
    }
  });
});
