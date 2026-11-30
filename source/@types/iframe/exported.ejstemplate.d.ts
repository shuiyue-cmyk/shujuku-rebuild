declare namespace EjsTemplate {
  type Features = {
    enabled: boolean;

    generate_enabled: boolean;
    generate_loader_enabled: boolean;
    inject_loader_enabled: boolean;

    render_enabled: boolean;
    render_loader_enabled: boolean;
    code_blocks_enabled: boolean;
    raw_message_evaluation_enabled: boolean;
    filter_message_enabled: boolean;
    depth_limit: number;

    autosave_enabled: boolean;
    preload_worldinfo_enabled: boolean;
    with_context_disabled: boolean;
    debug_enabled: boolean;
    invert_enabled: boolean;
    compile_workers: boolean;
    sandbox: boolean;

    cache_enabled: number;
    cache_size: number;
    cache_hasher: 'h32ToString' | 'h64ToString';
  };
}

declare const EjsTemplate: {
  evaltemplate: (code: string, context?: Record<string, any>, options?: Record<string, any>) => Promise<string>;

  prepareContext: (additional_context?: Record<string, any>, last_message_id?: number) => Promise<Record<string, any>>;

  getSyntaxErrorInfo: (code: string, output_line_count?: number) => Promise<string>;

  allVariables: (end_message_id?: number) => Record<string, any>;

  getFeatures: () => EjsTemplate.Features;

  setFeatures: (features: Partial<EjsTemplate.Features>) => void;

  resetFeatures: () => void;
};
