import { describe, expect, it } from 'vitest';
import {
  buildEmbeddingIdentity,
  coerceVectorArray,
  computeFingerprintHex,
  computeUtf8ByteLength,
  createDefaultVectorMemoryConfig,
  decodeFloat32Base64,
  encodeFloat32Base64,
  MAX_RERANK_BATCH_SIZE,
  MAX_VECTOR_BATCH_SIZE,
  MAX_VECTOR_TOP_K,
  MIN_RERANK_BATCH_SIZE,
  MIN_VECTOR_BATCH_SIZE,
  MIN_VECTOR_TOP_K,
  normalizeVectorMemoryConfig,
  normalizeVectorScope,
} from '@domain/vector';

describe('vector-config', () => {
  it('creates fresh default vector memory configs without shared references', () => {
    const a = createDefaultVectorMemoryConfig();
    const b = createDefaultVectorMemoryConfig();

    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    expect(a.enabled).toBe(false);
    expect(a.autoRetrieve).toBe(true);
    expect(a.topK).toBeGreaterThanOrEqual(MIN_VECTOR_TOP_K);
    expect(a.topK).toBeLessThanOrEqual(MAX_VECTOR_TOP_K);
    expect(a.minScore).toBeGreaterThanOrEqual(0);
    expect(a.minScore).toBeLessThanOrEqual(1);
    expect(a.batchSize).toBeGreaterThanOrEqual(MIN_VECTOR_BATCH_SIZE);
    expect(a.rerankBatchSize).toBeGreaterThanOrEqual(MIN_RERANK_BATCH_SIZE);
  });

  it('normalizes untrusted inputs and clamps numeric bounds safely', () => {
    expect(normalizeVectorMemoryConfig(null)).toEqual(createDefaultVectorMemoryConfig());
    expect(normalizeVectorMemoryConfig('bad')).toEqual(createDefaultVectorMemoryConfig());

    const high = normalizeVectorMemoryConfig({
      enabled: true,
      autoRetrieve: false,
      embeddingEndpoint: '  https://api.example.com/v1/  ',
      embeddingApiKey: '  sk-test  ',
      embeddingModel: '  text-embedding-3-small  ',
      rerankEnabled: true,
      rerankEndpoint: '  https://rerank.example.com/v1  ',
      rerankApiKey: '  rk-test  ',
      rerankModel: '  bge-reranker-v2-m3  ',
      topK: 9999,
      minScore: 2.5,
      lexicalWeight: 4.2,
      vectorWeight: 99,
      batchSize: 5000,
      rerankBatchSize: 999,
    });

    expect(high.enabled).toBe(true);
    expect(high.autoRetrieve).toBe(false);
    expect(high.embeddingEndpoint).toBe('https://api.example.com/v1/');
    expect(high.embeddingApiKey).toBe('sk-test');
    expect(high.embeddingModel).toBe('text-embedding-3-small');
    expect(high.rerankEnabled).toBe(true);
    expect(high.topK).toBe(MAX_VECTOR_TOP_K);
    expect(high.minScore).toBe(1);
    expect(high.lexicalWeight).toBe(1);
    expect(high.vectorWeight).toBe(1);
    expect(high.batchSize).toBe(MAX_VECTOR_BATCH_SIZE);
    expect(high.rerankBatchSize).toBe(MAX_RERANK_BATCH_SIZE);

    const low = normalizeVectorMemoryConfig({
      topK: -5,
      minScore: -0.5,
      lexicalWeight: -1,
      vectorWeight: -3,
      batchSize: 0,
      rerankBatchSize: 0,
    });

    expect(low.topK).toBe(MIN_VECTOR_TOP_K);
    expect(low.minScore).toBe(0);
    expect(low.lexicalWeight).toBe(0);
    expect(low.vectorWeight).toBe(0);
    expect(low.batchSize).toBe(MIN_VECTOR_BATCH_SIZE);
    expect(low.rerankBatchSize).toBe(MIN_RERANK_BATCH_SIZE);

    const invalidNumbers = normalizeVectorMemoryConfig({
      topK: 'not-a-number',
      minScore: Number.NaN,
      batchSize: Number.POSITIVE_INFINITY,
    });
    const defaults = createDefaultVectorMemoryConfig();
    expect(invalidNumbers.topK).toBe(defaults.topK);
    expect(invalidNumbers.minScore).toBe(defaults.minScore);
    expect(invalidNumbers.batchSize).toBe(defaults.batchSize);
  });

  it('canonicalizes vector scopes mapping empty isolationKey to default', () => {
    expect(normalizeVectorScope('chat-1', '')).toBe('chat-1::default');
    expect(normalizeVectorScope('  chat-1  ', '   ')).toBe('chat-1::default');
    expect(normalizeVectorScope('chat-1', 'slotA')).toBe('chat-1::slotA');
    expect(normalizeVectorScope('chat-1', '  slotB  ')).toBe('chat-1::slotB');
  });

  it('computes exact deterministic SHA-256 hex fingerprints and UTF-8 byte lengths', () => {
    // Official FIPS 180-4 SHA-256 test vectors
    expect(computeFingerprintHex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(computeFingerprintHex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(computeFingerprintHex('纪要内容测试')).toBe(computeFingerprintHex('纪要内容测试'));
    expect(computeFingerprintHex('纪要内容测试')).not.toBe(computeFingerprintHex('纪要内容测试!'));
    expect(computeUtf8ByteLength('abc')).toBe(3);
    expect(computeUtf8ByteLength('你好')).toBe(6);
    expect(computeUtf8ByteLength('😀')).toBe(4);
  });

  it('builds deterministic embedding identity normalizing trailing slashes on endpoint', () => {
    const cfgA = normalizeVectorMemoryConfig({
      embeddingEndpoint: 'https://api.example.com/v1///',
      embeddingModel: ' text-embedding-3-small ',
    });
    const cfgB = normalizeVectorMemoryConfig({
      embeddingEndpoint: 'https://api.example.com/v1',
      embeddingModel: 'text-embedding-3-small',
    });
    const cfgC = normalizeVectorMemoryConfig({
      embeddingEndpoint: 'https://other.example.com/v1',
      embeddingModel: 'text-embedding-3-small',
    });

    const idA = buildEmbeddingIdentity(cfgA, 1536);
    const idB = buildEmbeddingIdentity(cfgB, 1536);
    const idC = buildEmbeddingIdentity(cfgC, 1536);

    expect(idA).toEqual(idB);
    expect(idA.endpointFingerprint).not.toBe(idC.endpointFingerprint);
    expect(idA.model).toBe('text-embedding-3-small');
    expect(idA.dimension).toBe(1536);
    expect(idA.sourceTextVersion).toBe(1);
    expect(buildEmbeddingIdentity(cfgA, 1536, 2).sourceTextVersion).toBe(2);
  });
});

describe('embedding-rerank vector codecs', () => {
  it('round-trips Float32Array through f32b64 including subarray views', () => {
    const original = new Float32Array([0, -1.5, 0.12345678, Math.PI, -42.25]);
    const encoded = encodeFloat32Base64(original);
    const decoded = decodeFloat32Base64(encoded);

    expect(decoded).toBeInstanceOf(Float32Array);
    expect(decoded.length).toBe(original.length);
    for (let i = 0; i < original.length; i += 1) {
      expect(decoded[i]).toBeCloseTo(original[i]!, 6);
    }

    // Subarray with non-zero byteOffset
    const sub = original.subarray(1, 4);
    const subDecoded = decodeFloat32Base64(encodeFloat32Base64(sub));
    expect(Array.from(subDecoded)).toEqual(Array.from(sub));

    // Empty vector
    expect(encodeFloat32Base64(new Float32Array(0))).toBe('');
    expect(decodeFloat32Base64('').length).toBe(0);
  });

  it('coerces Float32Array, legacy number[], and f32b64 strings cleanly', () => {
    const legacy = [0.25, -0.5, 0.75, 1.0];
    const fromLegacy = coerceVectorArray(legacy);
    expect(fromLegacy).toBeInstanceOf(Float32Array);
    expect(Array.from(fromLegacy)).toEqual(legacy);

    const b64 = encodeFloat32Base64(fromLegacy);
    const fromB64 = coerceVectorArray(b64);
    expect(Array.from(fromB64)).toEqual(legacy);

    const cloned = coerceVectorArray(fromLegacy);
    expect(Array.from(cloned)).toEqual(legacy);
    expect(cloned).not.toBe(fromLegacy);
  });

  it('rejects malformed base64 and non-finite legacy number[] components', () => {
    expect(() => decodeFloat32Base64('abc')).toThrow(/multiple of 4/i);
    expect(() => decodeFloat32Base64('AQI=')).toThrow(/multiple of 4/i);
    expect(() => decodeFloat32Base64('****')).toThrow(/unexpected character/i);
    expect(() => coerceVectorArray([0.1, Number.NaN])).toThrow(/finite number/i);
    expect(() => coerceVectorArray([0.1, Number.POSITIVE_INFINITY])).toThrow(/finite number/i);
  });
});
