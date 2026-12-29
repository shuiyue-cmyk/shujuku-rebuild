import ts from 'typescript';

const VUE_TS_VIRTUAL_REGEX = /\.vue\?.*\blang\.ts(?:&|$)/;

export default function vueScriptTranspiler() {
  return {
    name: 'acu-frontend-vue-script-transpiler',
    transform(code, id) {
      if (!VUE_TS_VIRTUAL_REGEX.test(id)) return null;
      const out = ts.transpileModule(code, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2020,
          module: ts.ModuleKind.ESNext,
          sourceMap: false,
          verbatimModuleSyntax: false,
          isolatedModules: false,
          importHelpers: false,
          removeComments: true,
        },
        fileName: id.replace(/\?.*$/, '.ts'),
      });
      return { code: out.outputText, map: { mappings: '' } };
    },
  };
}
