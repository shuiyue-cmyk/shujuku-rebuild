import { readFileSync } from 'node:fs';

const RAW_ACU_SQLITE_ENGINE = process.env.ACU_SQLITE_ENGINE;
export const ACU_SQLITE_ENGINE = (RAW_ACU_SQLITE_ENGINE ?? '').trim().toLowerCase() || 'wasm';

if (ACU_SQLITE_ENGINE !== 'wasm' && ACU_SQLITE_ENGINE !== 'asm') {
  throw new Error(
    `[sql-wasm-assets] ACU_SQLITE_ENGINE 取值非法: ${JSON.stringify(RAW_ACU_SQLITE_ENGINE)}。`
    + ` 仅支持 wasm | asm（大小写与首尾空白已规范化）。`,
  );
}

console.log(`[sql-wasm-assets] 引擎选择: ${ACU_SQLITE_ENGINE}（原始值 ${JSON.stringify(RAW_ACU_SQLITE_ENGINE ?? null)}）`);

export const SQL_WASM_IMPORT_ID =
  ACU_SQLITE_ENGINE === 'wasm'
    ? 'sql.js/dist/sql-wasm.js'
    : 'sql.js/dist/sql-asm-memory-growth.js';

// 单文件扩展直接初始化内联的 SQLite 引擎，无需从宿主或 CDN 请求二进制文件。
export const SQL_WASM_BASE64 =
  ACU_SQLITE_ENGINE === 'wasm'
    ? readFileSync(new URL('../node_modules/sql.js/dist/sql-wasm.wasm', import.meta.url), 'base64')
    : '';

export const SQL_WASM_BASE64_GLOBAL = 'globalThis.__ACU_SQLITE_WASM_BASE64__';
