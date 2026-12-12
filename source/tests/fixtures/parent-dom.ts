/// <reference types="vitest/jsdom" />

// 使用测试环境加载的 jsdom 创建独立父窗口，避免在虚拟机内再次加载其原生依赖。
export const JSDOM = jsdom.constructor as typeof import('jsdom').JSDOM;
