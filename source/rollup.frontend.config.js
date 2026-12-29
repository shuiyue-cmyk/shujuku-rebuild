/**
 * rollup.frontend.config.js — 全新前端（四入口）独立试用包构建配置
 *
 * 输入: src/entry-frontend.ts（零依赖 presentation / presentation-v2 / presentation-v3）
 * 输出: dist/frontend/index.js + dist/frontend/manifest.json
 * 试用期不覆盖根目录 index.js 与 dist/extension/index.js，保证单会话可独立试用与回退。
 */
import typescript from '@rollup/plugin-typescript';
import commonjs from '@rollup/plugin-commonjs';
import nodeResolve from '@rollup/plugin-node-resolve';
import replace from '@rollup/plugin-replace';
import { transform } from 'esbuild';
import vuePlugin from 'unplugin-vue/rollup';
import sfcStyleInjector from './src/frontend/build/rollup-sfc-style-injector.js';
import vueScriptTranspiler from './src/frontend/build/rollup-vue-script-transpiler.js';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { ACU_SQLITE_ENGINE, SQL_WASM_IMPORT_ID, SQL_WASM_BASE64, SQL_WASM_BASE64_GLOBAL } from './scripts/sql-wasm-assets.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const PACKAGE_VERSION = JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf8')).version;
const ACU_BUILD_VERSION = process.env.ACU_BUILD_VERSION || PACKAGE_VERSION;
const ACU_BUILD_STAMP = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13).replace('T', '-');

const nodeBuiltinsShim = {
  name: 'frontend-node-builtins-shim',
  resolveId(source) {
    if (source === 'fs' || source === 'node:fs') {
      return { id: '\0shim:fs', moduleSideEffects: false };
    }
    if (source === 'crypto' || source === 'node:crypto') {
      return { id: '\0shim:crypto', moduleSideEffects: false };
    }
    return null;
  },
  load(id) {
    if (id === '\0shim:fs') {
      return 'export default {}; export const readFileSync = () => null;';
    }
    if (id === '\0shim:crypto') {
      return 'export default {}; export const randomFillSync = (buf) => { for(let i=0;i<buf.length;i++) buf[i]=Math.random()*256|0; return buf; };';
    }
    return null;
  },
};

/** 构建期硬门禁：阻止任何对旧三代前端目录的意外引用进入新包。 */
const forbidLegacyUiImports = {
  name: 'forbid-legacy-ui-imports',
  resolveId(source, importer) {
    if (!importer) return null;
    const norm = source.replace(/\\/g, '/');
    const isLegacy = /(?:^|\/)presentation(?:-v2|-v3)?(?:\/|$)/.test(norm);
    if (isLegacy) {
      throw new Error(`[forbid-legacy-ui-imports] 新前端禁止引用旧前端模块 "${source}" (来自 ${importer})`);
    }
    return null;
  },
};

const sqlWasmBase64Value = SQL_WASM_BASE64
  ? `${SQL_WASM_BASE64_GLOBAL} = ${JSON.stringify(SQL_WASM_BASE64)};`
  : `${SQL_WASM_BASE64_GLOBAL} = '';`;

const repoRoot = join(__dirname, '..');

export default {
  input: 'src/entry-frontend.ts',
  output: {
    file: 'dist/frontend/index.js',
    format: 'es',
    sourcemap: false,
  },
  plugins: [
    forbidLegacyUiImports,
    nodeBuiltinsShim,
    vuePlugin({
      isProduction: true,
      root: process.cwd(),
      sourceMap: false,
      inlineTemplate: false,
    }),
    vueScriptTranspiler(),
    sfcStyleInjector(),
    nodeResolve({
      browser: true,
      preferBuiltins: false,
      extensions: ['.mjs', '.js', '.json', '.ts', '.vue'],
    }),
    commonjs(),
    typescript({
      tsconfig: './tsconfig.json',
      compilerOptions: {
        noEmit: false,
        declaration: false,
        declarationMap: false,
        sourceMap: false,
        outDir: 'dist/frontend',
      },
      include: ['src/entry-frontend.ts', 'src/frontend/**/*.ts', 'src/frontend/**/*.js', 'src/service/**/*.ts', 'src/data/**/*.ts', 'src/shared/**/*.ts'],
    }),
    replace({
      preventAssignment: true,
      values: {
        'process.env.NODE_ENV': JSON.stringify('production'),
        'globalThis.__ACU_BUILD_VERSION__': JSON.stringify(ACU_BUILD_VERSION),
        'globalThis.__ACU_BUILD_STAMP__': JSON.stringify(ACU_BUILD_STAMP),
        'globalThis.__ACU_SQLITE_ENGINE__': JSON.stringify(ACU_SQLITE_ENGINE),
        [SQL_WASM_BASE64_GLOBAL]: sqlWasmBase64Value,
        '__ACU_SQLITE_ENGINE_IMPORT__': SQL_WASM_IMPORT_ID,
        __VUE_OPTIONS_API__: 'false',
        __VUE_PROD_DEVTOOLS__: 'false',
        __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
      },
    }),
    {
      name: 'compact-frontend',
      renderChunk(code) {
        return transform(code, {
          minify: true,
          keepNames: false,
          charset: 'utf8',
          legalComments: 'eof',
        });
      },
    },
    {
      name: 'emit-frontend-manifest',
      writeBundle() {
        const outDir = join(__dirname, 'dist', 'frontend');
        const distIndex = join(outDir, 'index.js');
        const rootManifest = join(repoRoot, 'manifest.json');
        mkdirSync(outDir, { recursive: true });
        if (!existsSync(distIndex)) {
          throw new Error(`frontend 构建产物缺失: ${distIndex}`);
        }
        if (existsSync(rootManifest)) {
          const base = JSON.parse(readFileSync(rootManifest, 'utf8'));
          const trialManifest = {
            ...base,
            display_name: `${base.display_name || 'UnbirthDB'} (新前端试用)`,
            js: 'index.js',
            auto_update: false,
          };
          writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(trialManifest, null, 2) + '\n', 'utf8');
        } else {
          copyFileSync(distIndex, join(outDir, 'index.js'));
        }
      },
    },
  ],
  external: ['./script.js', './scripts/extensions.js'],
  onwarn(warning, warn) {
    if (warning.code === 'THIS_IS_UNDEFINED') return;
    if (warning.code === 'CIRCULAR_DEPENDENCY') return;
    warn(warning);
  },
};
