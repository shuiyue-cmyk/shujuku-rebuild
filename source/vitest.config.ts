import { defineConfig } from 'vitest/config';
import path from 'path';
import vuePlugin from 'unplugin-vue/vite';

/**
 * SillyTavern 宿主模块在生产环境通过 rollup external 标记不打包，
 * 但 vitest 走 vite 解析时找不到对应文件。为这两个相对路径提供空模块占位，
 * 避免 service / data 层 transitive 导入触发 import 解析失败。
 */
function stubHostModules() {
  const HOST_PATHS = new Set(['./script.js', './scripts/extensions.js']);
  return {
    name: 'acu-v2-stub-host-modules',
    enforce: 'pre' as const,
    resolveId(source: string) {
      if (HOST_PATHS.has(source)) return `\0acu-v2-host-stub:${source}`;
      return null;
    },
    load(id: string) {
      if (id.startsWith('\0acu-v2-host-stub:')) {
        return 'export default {};';
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [
    stubHostModules(),
    vuePlugin({
      isProduction: true,
      root: process.cwd(),
      sourceMap: false,
      inlineTemplate: false,
    }),
  ],
  resolve: {
    alias: {
      '@core': path.resolve(__dirname, 'src/core'),
      '@infra': path.resolve(__dirname, 'src/infra'),
      '@domain': path.resolve(__dirname, 'src/domain'),
      '@app': path.resolve(__dirname, 'src/app'),
      '@ui-bridge': path.resolve(__dirname, 'src/ui-bridge'),
      '@presentation-v2': path.resolve(__dirname, 'src/presentation-v2'),
      // 构建期由 rollup replace 注入；vitest 直接解析到 wasm 引擎（测试通过 mock 替换）
      '__ACU_SQLITE_ENGINE_IMPORT__': 'sql.js/dist/sql-wasm.js',
    },
  },
  define: {
    __VUE_OPTIONS_API__: 'false',
    __VUE_PROD_DEVTOOLS__: 'false',
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
  },
  test: {
    include: ['tests/**/*.test.ts'],
    globals: true,
    // 复用线程，每个文件仍有独立的全局环境和模块实例。限制长跑时累积的虚拟机内存。
    pool: 'vmThreads',
    poolOptions: { vmThreads: { memoryLimit: '512MB' } },
    setupFiles: ['./tests/cache-transforms.ts'],
    // 完整页面的首个用例和挂载钩子仍要冷加载应用，为并行运行留出余量。
    testTimeout: 60000,
    hookTimeout: 20000,
    // 全量保持 8 并行，低内存设备可用 ACU_VITEST_WORKERS 调低。
    maxWorkers: Math.max(1, Number(process.env.ACU_VITEST_WORKERS || 8)),
    fileParallelism: Number(process.env.ACU_VITEST_WORKERS || 8) > 1,
    maxConcurrency: 1,
    typecheck: {
      tsconfig: './tsconfig.json',
    },
  },
});
