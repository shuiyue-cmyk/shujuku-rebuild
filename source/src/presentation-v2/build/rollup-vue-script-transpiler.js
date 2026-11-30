import ts from 'typescript';

const VUE_TS_VIRTUAL_REGEX = /\.vue\?.*\blang\.ts(?:&|$)/;

export default function vueScriptTranspiler() {
  return {
    name: 'acu-vue-script-transpiler',
    transform(code, id) {
      if (!VUE_TS_VIRTUAL_REGEX.test(id)) return null;
      const out = ts.transpileModule(code, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2020,
          module: ts.ModuleKind.ESNext,
          isolatedModules: true,
          esModuleInterop: true,
          experimentalDecorators: true,
          declaration: false,
          sourceMap: false,
        },
        fileName: id,
        reportDiagnostics: false,
      });
      return {
        code: out.outputText,
        map: { mappings: '' },
      };
    },
  };
}
