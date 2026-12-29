import path from 'path';
import { transform } from 'esbuild';

const STYLE_QUERY_REGEX = /\?vue&type=style/;

function toStableKey(id) {
  const [filePart, queryPart = ''] = id.split('?');
  const rel = path.relative(process.cwd(), filePart).split(path.sep).join('/');
  const params = new URLSearchParams(queryPart);
  const tag = [params.get('type') || '', params.get('index') || '', params.get('scoped') || '']
    .filter(Boolean)
    .join('-');
  return tag ? `${rel}#${tag}` : rel;
}

export default function sfcStyleInjector(options = {}) {
  const runtimeImport = options.runtimeImport
    ?? path.resolve(process.cwd(), 'src/frontend/build/sfc-style-runtime.ts');
  return {
    name: 'acu-frontend-sfc-style-injector',
    async transform(code, id) {
      if (!STYLE_QUERY_REGEX.test(id)) return null;
      const compact = await transform(code, { loader: 'css', minify: true, charset: 'utf8', legalComments: 'none' });
      const cssLiteral = JSON.stringify(compact.warnings.length ? code : compact.code);
      const keyLiteral = JSON.stringify(toStableKey(id));
      const importPath = JSON.stringify(runtimeImport);
      return {
        code:
          `import { injectFrontendStyle as __acuInjectFrontendStyle } from ${importPath};\n` +
          `__acuInjectFrontendStyle(${cssLiteral}, ${keyLiteral});\n` +
          `export default null;\n`,
        map: { mappings: '' },
      };
    },
  };
}
