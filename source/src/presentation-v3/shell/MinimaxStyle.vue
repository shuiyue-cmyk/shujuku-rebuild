<script setup lang="ts">
/**
 * Minimax 风格（外观 → 界面风格 → Minimax）。
 *
 * 一份全局样式，全部限定在 .ub-app[data-ub-style="minimax"] 之下，不改组件行为。
 * 配色不在这份文件里：theme/effective-theme.ts 的 Minimax 浅 / 深色板经主题注入器写成 --acu-*，
 * 这里只重映射 --ub-* 的几何与派生色，面板内外因此始终同一套颜色。
 *
 * 取向（自定，不是任何品牌规范；不含品牌字体、图标、标志）：
 * - 结构靠线不靠影：卡片与浮层一律 1px 边线，卡片不投影，投影只留给浮层；
 * - 强调色只标「当前位置」与「下一步」：侧栏、分段、开关的选中态与主按钮实心，其余保持中性；
 * - 几何比默认利落：卡片 8、控件 6、浮层 12。
 * 注意：主题注入器用 !important 让 Font Awesome 图标取 --acu-icon-color，图标改色要设这个变量而不是 color。
 */
// 此组件通过导入加载全局样式。构建器要求样式组件具备非空的脚本或模板。
void 0;
</script>

<style>
/* ═══════════════ 令牌：颜色沿用默认映射（--acu-*），只改几何与派生色 ═══════════════ */
.ub-app[data-ub-style="minimax"] {
  --ub-r-card: 8px;
  --ub-r-panel: 8px;
  --ub-r-control: 6px;
  --ub-r-overlay: 12px;
  --ub-control-h: calc(var(--ub-u) * 38);
  --ub-control-h-sm: calc(var(--ub-u) * 34);
  --ub-rail-w: calc(var(--ub-u) * 244);

  --ub-line: var(--acu-border-2);
  --ub-line-soft: var(--acu-border);
  --ub-line-strong: color-mix(in srgb, var(--acu-text-3) 60%, transparent);
  --ub-accent-ink: var(--acu-accent);
  --ub-accent-soft: color-mix(in srgb, var(--acu-accent) 12%, transparent);
  --ub-accent-soft-2: color-mix(in srgb, var(--acu-accent) 20%, transparent);
  --ub-hover-strong: var(--acu-hover-overlay);
  --ub-toast-bg: var(--acu-bg-1);
  --ub-card-shadow: none;
  --ub-focus-ring: 0 0 0 2px color-mix(in srgb, var(--acu-accent) 30%, transparent);
}

@media (pointer: coarse) {
  .ub-app[data-ub-style="minimax"] {
    --ub-control-h: max(44px, calc(var(--ub-u) * 44));
    --ub-control-h-sm: max(44px, calc(var(--ub-u) * 44));
  }
}

.ub-app[data-ub-style="minimax"] ::selection {
  background: color-mix(in srgb, var(--acu-accent) 24%, transparent);
}

/* ═══════════════ 外壳：侧栏与标题栏 ═══════════════ */
.ub-app[data-ub-style="minimax"] :is(.ub-rail, .ub-viz__rail) {
  border-right-color: var(--ub-line);
}

.ub-app[data-ub-style="minimax"] .ub-top__title {
  font-size: var(--ub-fs-xl);
  font-weight: 700;
  letter-spacing: -0.01em;
}

/* 当前页实心强调：一眼找到位置，不靠浅色底 */
.ub-app[data-ub-style="minimax"] :is(.ub-nav--rail .ub-nav__item.is-active, .ub-vnav__item.is-active) {
  background: var(--ub-accent);
  color: var(--ub-on-accent);
}

.ub-app[data-ub-style="minimax"] .ub-vnav__item.is-active .ub-vnav__meta {
  opacity: 0.9;
}

/* ═══════════════ 页面与分节 ═══════════════ */
.ub-app[data-ub-style="minimax"] .ub-page__chip {
  border-color: var(--ub-line);
  border-radius: var(--ub-r-control);
}

.ub-app[data-ub-style="minimax"] .ub-page__chip:hover {
  border-color: var(--ub-accent);
  color: var(--ub-accent-ink);
}

.ub-app[data-ub-style="minimax"] .ub-section__head {
  margin: 0 0 var(--ub-s2);
}

.ub-app[data-ub-style="minimax"] .ub-section__title {
  font-size: var(--ub-fs-lg);
  letter-spacing: 0;
}

.ub-app[data-ub-style="minimax"] .ub-section__card,
.ub-app[data-ub-style="minimax"] .ub-disc,
.ub-app[data-ub-style="minimax"] .ub-vcard,
.ub-app[data-ub-style="minimax"] .ub-health,
.ub-app[data-ub-style="minimax"] .ub-vai__turn,
.ub-app[data-ub-style="minimax"] .ub-feed__card {
  border-color: var(--ub-line);
}

/* 状态变体的边线在默认样式里权重不低于上面的统一边线（单类修饰符与统一边线同权重，取决于注入顺序），
   这里重复类名把权重抬高一档，按同样的语义补回 */
.ub-app[data-ub-style="minimax"] .ub-vcard.is-locked {
  border-color: color-mix(in srgb, var(--ub-accent) 45%, var(--ub-line));
}

.ub-app[data-ub-style="minimax"] .ub-health.is-error {
  border-color: color-mix(in srgb, var(--ub-danger) 40%, var(--ub-line));
}

.ub-app[data-ub-style="minimax"] .ub-vai__turn.ub-vai__turn--error {
  border-color: color-mix(in srgb, var(--ub-warn) 50%, var(--ub-line));
}

.ub-app[data-ub-style="minimax"] .ub-vai__turn.ub-vai__turn--user {
  border-color: transparent;
  background: var(--ub-sunken);
}

.ub-app[data-ub-style="minimax"] .ub-feed__card.is-failed {
  border-color: color-mix(in srgb, var(--ub-danger) 45%, var(--ub-line));
}

/* ═══════════════ 按钮：次要按钮走线框，主按钮实心 ═══════════════ */
.ub-app[data-ub-style="minimax"] .ub-btn {
  background: transparent;
}

.ub-app[data-ub-style="minimax"] .ub-btn:hover:not(:disabled) {
  border-color: var(--ub-line-strong);
  background: var(--ub-hover);
}

.ub-app[data-ub-style="minimax"] .ub-btn--primary {
  border-color: transparent;
  background: var(--ub-accent);
  color: var(--ub-on-accent);
}

.ub-app[data-ub-style="minimax"] .ub-btn--primary:hover:not(:disabled) {
  border-color: transparent;
  background: var(--ub-accent-2);
}

.ub-app[data-ub-style="minimax"] .ub-btn--soft {
  border-color: color-mix(in srgb, var(--ub-accent) 40%, transparent);
  background: transparent;
  color: var(--ub-accent-ink);
}

.ub-app[data-ub-style="minimax"] .ub-btn--soft:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--ub-accent) 60%, transparent);
  background: var(--ub-accent-soft);
}

.ub-app[data-ub-style="minimax"] .ub-btn--ghost {
  border-color: transparent;
  background: transparent;
}

.ub-app[data-ub-style="minimax"] .ub-btn--ghost:hover:not(:disabled) {
  border-color: transparent;
  background: var(--ub-hover);
}

.ub-app[data-ub-style="minimax"] .ub-btn--danger {
  border-color: transparent;
  background: var(--ub-danger-soft);
  color: var(--ub-danger);
}

.ub-app[data-ub-style="minimax"] .ub-btn--danger:hover:not(:disabled) {
  background: var(--ub-danger);
  color: var(--ub-on-accent);
}

/* ═══════════════ 输入类控件：聚焦用 2px 强调环 ═══════════════ */
.ub-app[data-ub-style="minimax"] :is(.ub-field__input, .ub-textarea__input, .ub-dialog__input):focus,
.ub-app[data-ub-style="minimax"] :is(.ub-select__native, .ub-picker__trigger, .ub-mselect__trigger):focus-visible {
  border-color: var(--ub-accent);
  outline: none;
  box-shadow: var(--ub-focus-ring);
}

.ub-app[data-ub-style="minimax"] :is(.ub-cchat__composer:focus-within, .ub-vfield__value:focus-visible, .ub-vfield__editor) {
  box-shadow: var(--ub-focus-ring);
}

/* ═══════════════ 分段、勾选 ═══════════════ */
.ub-app[data-ub-style="minimax"] .ub-seg {
  gap: 0;
  padding: 2px;
  border-radius: calc(var(--ub-r-control) + 2px);
  box-shadow: inset 0 0 0 1px var(--ub-line-soft);
}

.ub-app[data-ub-style="minimax"] .ub-seg__item {
  min-height: calc(var(--ub-control-h) - 4px);
}

.ub-app[data-ub-style="minimax"] .ub-seg--sm .ub-seg__item {
  min-height: calc(var(--ub-control-h-sm) - 4px);
}

.ub-app[data-ub-style="minimax"] .ub-seg__item.is-active {
  background: var(--ub-accent);
  color: var(--ub-on-accent);
  box-shadow: none;
}

.ub-app[data-ub-style="minimax"] .ub-seg__item:focus-visible {
  outline: 2px solid var(--ub-accent);
  outline-offset: 1px;
}

.ub-app[data-ub-style="minimax"] :is(.ub-check__box, .ub-mselect-panel__box) {
  border-radius: calc(var(--ub-u) * 4);
}

/* ═══════════════ 标签与提示 ═══════════════ */
.ub-app[data-ub-style="minimax"] .ub-badge {
  border-radius: 4px;
  font-weight: 600;
}

/* 提示改成线框 + 左侧状态色条：不铺整块底色，状态色只出现在边上 */
.ub-app[data-ub-style="minimax"] .ub-callout {
  border: 1px solid var(--ub-line-soft);
  border-left: 3px solid var(--ub-text-3);
  border-radius: var(--ub-r-control);
  background: transparent;
}

.ub-app[data-ub-style="minimax"] .ub-callout--success {
  border-left-color: var(--ub-ok);
}

.ub-app[data-ub-style="minimax"] .ub-callout--warning {
  border-left-color: var(--ub-warn);
}

.ub-app[data-ub-style="minimax"] .ub-callout--error {
  border-left-color: var(--ub-danger);
}

/* ═══════════════ 浮层：抽屉 / 对话框 / 选择面板 / 提示条 ═══════════════ */
@media (min-width: 761px) {
  .ub-app[data-ub-style="minimax"] .ub-sheet {
    border-left: 1px solid var(--ub-line);
  }
}

.ub-app[data-ub-style="minimax"] .ub-sheet__head {
  border-bottom-color: var(--ub-line);
}

.ub-app[data-ub-style="minimax"] .ub-sheet__foot {
  border-top-color: var(--ub-line);
}

.ub-app[data-ub-style="minimax"] :is(.ub-dialog, .ub-picker-panel, .ub-mselect-panel) {
  border-color: var(--ub-line);
  border-radius: var(--ub-r-overlay);
}

.ub-app[data-ub-style="minimax"] .ub-dialog__glyph {
  border-radius: var(--ub-r-control);
}

.ub-app[data-ub-style="minimax"] .ub-toast {
  border-color: var(--ub-line);
  border-radius: var(--ub-r-overlay);
  background: var(--ub-panel);
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
}

/* ═══════════════ 数据库编辑器与仪表盘 ═══════════════ */
.ub-app[data-ub-style="minimax"] .ub-viz__footer {
  border-top-color: var(--ub-line);
}

.ub-app[data-ub-style="minimax"] .ub-health__icon {
  border-radius: var(--ub-r-card);
}

/* ═══════════════ 续写：会话流 ═══════════════ */
.ub-app[data-ub-style="minimax"] .ub-cchat__state {
  border-radius: var(--ub-r-control);
}

.ub-app[data-ub-style="minimax"] .ub-cchat__composer {
  border-radius: var(--ub-r-overlay);
}

/* 用户消息用中性底：强调色留给导航与主操作，不铺在大段文字下面 */
.ub-app[data-ub-style="minimax"] .ub-feed__bubble {
  border-radius: var(--ub-r-overlay) var(--ub-r-overlay) var(--ub-r-control) var(--ub-r-overlay);
  background: var(--ub-sunken);
  color: var(--ub-text);
}
</style>
