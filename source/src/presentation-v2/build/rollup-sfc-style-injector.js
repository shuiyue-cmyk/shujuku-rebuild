import path from 'path';
import { transform } from 'esbuild';

const STYLE_QUERY_REGEX = /\?vue&type=style/;

function toStableKey(id) {
  const [filePart, queryPart = ''] = id.split('?');
  const rel = path.relative(process.cwd(), filePart).split(path.sep).join('/');
  const params = new URLSearchParams(queryPart);
  const tag = [
    params.get('type') || '',
    params.get('index') || '',
    params.get('scoped') || '',
  ]
    .filter(Boolean)
    .join('-');
  return tag ? `${rel}#${tag}` : rel;
}

export default function sfcStyleInjector(options = {}) {
  const runtimeImport = options.runtimeImport
    ?? path.resolve(process.cwd(), 'src/presentation-v2/build/sfc-style-runtime.ts');
  return {
    name: 'acu-sfc-style-injector',
    async transform(code, id) {
      if (!STYLE_QUERY_REGEX.test(id)) return null;
      const compact = await transform(code, { loader: 'css', minifyWhitespace: true, charset: 'utf8', legalComments: 'inline' });
      const cssLiteral = JSON.stringify(compact.warnings.length ? code : compact.code);
      const keyLiteral = JSON.stringify(toStableKey(id));
      const importPath = JSON.stringify(runtimeImport);
      return {
        code:
          `import { injectSfcStyle as __acuInjectSfcStyle } from ${importPath};\n` +
          `__acuInjectSfcStyle(${cssLiteral}, ${keyLiteral});\n` +
          `export default null;\n`,
        map: { mappings: '' },
      };
    },
  };
}
