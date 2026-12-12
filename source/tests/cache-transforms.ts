import { afterAll } from 'vitest';
import type { VitestExecutor } from 'vitest/execute';

// Vitest 3 在每次 resetModules 后会重复检查文件路径并向主线程取回同一份源码。
// 缓存限于单个测试文件，保留 mock 分派、模块初始化和源码映射。接口变化时走默认加载。
interface ModuleLoader {
  options: VitestExecutor['options'];
  _resolveUrl: VitestExecutor['resolveUrl'];
}

function cacheSources(loader: ModuleLoader) {
  const { options, _resolveUrl } = loader;
  const { fetchModule } = options;
  const paths = new Map<string, [string, string]>();
  const sources = new Map<string, Awaited<ReturnType<typeof fetchModule>>>();

  // 仅复用 Vite 已规范化的根路径。相对路径和别名仍需根据导入方解析。
  loader._resolveUrl = async (id, importer) => {
    const cached = paths.get(id);
    if (cached) return cached;
    const resolved = await _resolveUrl.call(loader, id, importer);
    if (id.startsWith('/src/') && resolved[0] === id) paths.set(id, resolved);
    return resolved;
  };
  options.fetchModule = async id => {
    const cached = sources.get(id);
    if (cached) return cached;
    const result = await fetchModule(id);
    if (id.startsWith('/src/') && result.code !== undefined) sources.set(id, result);
    return result;
  };

  afterAll(() => {
    loader._resolveUrl = _resolveUrl;
    options.fetchModule = fetchModule;
    paths.clear();
    sources.clear();
  });
}

const loader = (globalThis as { __vitest_mocker__?: { executor?: ModuleLoader } }).__vitest_mocker__?.executor;
if (loader?.options?.context && typeof loader._resolveUrl === 'function' && typeof loader.options.fetchModule === 'function') {
  cacheSources(loader);
}
