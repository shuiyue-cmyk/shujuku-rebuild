import { afterAll } from 'vitest';
import type { VitestExecutor } from 'vitest/execute';

// Vitest 3 鍦ㄦ瘡娆?resetModules 鍚庝細閲嶅妫€鏌ユ枃浠惰矾寰勫苟鍚戜富绾跨▼鍙栧洖鍚屼竴浠芥簮鐮併€?
// 缂撳瓨闄愪簬鍗曚釜娴嬭瘯鏂囦欢锛屼繚鐣?mock 鍒嗘淳銆佹ā鍧楀垵濮嬪寲鍜屾簮鐮佹槧灏勩€傛帴鍙ｅ彉鍖栨椂璧伴粯璁ゅ姞杞姐€?
interface ModuleLoader {
  options: VitestExecutor['options'];
  _resolveUrl: VitestExecutor['resolveUrl'];
}

function cacheSources(loader: ModuleLoader) {
  const { options, _resolveUrl } = loader;
  const { fetchModule } = options;
  const paths = new Map<string, [string, string]>();
  const sources = new Map<string, Awaited<ReturnType<typeof fetchModule>>>();

  // 浠呭鐢?Vite 宸茶鑼冨寲鐨勬牴璺緞銆傜浉瀵硅矾寰勫拰鍒悕浠嶉渶鏍规嵁瀵煎叆鏂硅В鏋愩€?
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
