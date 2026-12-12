<script setup lang="ts">
void 0;
</script>

<style>
.ub-app[data-ub-style="astra"] {
  --astra-gold: #A57A34;
  --astra-display: Georgia, "Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", SimSun, serif;
  --astra-star: polygon(50% 0, 63% 37%, 100% 50%, 63% 63%, 50% 100%, 37% 63%, 0 50%, 37% 37%);
  --ub-accent-soft: color-mix(in srgb, var(--ub-accent) 10%, transparent);
  --ub-accent-soft-2: color-mix(in srgb, var(--ub-accent) 17%, transparent);
  --ub-card-shadow: 0 3px 12px rgba(8, 53, 52, 0.045), 0 1px 2px rgba(8, 53, 52, 0.04);
  --ub-scrim: rgba(6, 39, 44, 0.44);
  --ub-control-h-sm: calc(var(--ub-u) * 31);
  --ub-switch-off: color-mix(in srgb, var(--ub-text-3) 70%, var(--ub-panel));
  font-variant-numeric: tabular-nums;
}

.ub-app[data-ub-style="astra"][data-ub-color-scheme="dark"] {
  --astra-gold: #EBC681;
  --ub-card-shadow: 0 4px 16px rgba(0, 9, 16, 0.16);
  --ub-scrim: rgba(1, 12, 21, 0.68);
}

.ub-app[data-ub-style="astra"] ::selection {
  background: color-mix(in srgb, var(--ub-accent) 25%, transparent);
}

/* 深色导航在两种明暗模式下都用浅色字，局部变量只影响导航内的控件。 */
.ub-app[data-ub-style="astra"] :is(.ub-rail, .ub-viz__rail, .ub-launcher__head, .ub-sheet__head) {
  --astra-gold: #F2CD87;
  --ub-text: #F6FCF8;
  --ub-text-2: #D0E7E5;
  --ub-text-3: #A0C4C3;
  --ub-accent: #93E8D7;
  --ub-on-accent: #0B3337;
  --ub-accent-ink: #A3F3DE;
  --ub-accent-soft: rgba(123, 228, 209, 0.14);
  --ub-hover: rgba(171, 237, 219, 0.09);
  --ub-line-soft: rgba(171, 237, 219, 0.18);
  --ub-glass-nav-active: rgba(123, 228, 209, 0.17);
  color: var(--ub-text);
  background: radial-gradient(ellipse at 95% 0, rgba(43, 163, 144, 0.19), transparent 65%), var(--ub-nav-bg);
}

.ub-app[data-ub-style="astra"] :is(.ub-brand__mark, .ub-viz__mark) {
  --ub-mark-line: #CBFAF0;
  --ub-mark-orbit: var(--astra-gold);
  border-radius: 50%;
  background: #0A2A30;
  color: var(--astra-gold);
  box-shadow: 0 0 0 1px var(--astra-gold), 0 0 0 5px var(--ub-accent-soft);
}

.ub-app[data-ub-style="astra"] :is(.ub-brand__name, .ub-viz__brand-name) {
  font: 700 var(--ub-fs-lg)/1.35 var(--astra-display);
  letter-spacing: 0.04em;
}

.ub-app[data-ub-style="astra"] :is(.ub-nav__group-title, .ub-vnav__label) {
  display: flex;
  align-items: center;
  gap: var(--ub-s2);
  color: var(--astra-gold);
  letter-spacing: 0.15em;
}

.ub-app[data-ub-style="astra"] :is(.ub-nav__group-title, .ub-vnav__label)::after {
  content: "";
  flex: 1;
  height: 1px;
  background: linear-gradient(90deg, currentColor, transparent);
  opacity: 0.38;
}

.ub-app[data-ub-style="astra"] :is(.ub-nav--rail .ub-nav__item, .ub-vnav__item) {
  border-radius: 999px;
  font-weight: 500;
}

.ub-app[data-ub-style="astra"] :is(.ub-nav--rail .ub-nav__item, .ub-vnav__item).is-active {
  color: var(--ub-accent-ink);
  font-weight: 700;
  box-shadow: inset 0 0 0 1px color-mix(in srgb, currentColor 24%, transparent);
}

.ub-app[data-ub-style="astra"] :is(.ub-nav--rail .ub-nav__item, .ub-vnav__item).is-active::after,
.ub-app[data-ub-style="astra"] .ub-section__title:not(:has(.ub-section__icon))::before,
.ub-app[data-ub-style="astra"] .ub-switch.is-on .ub-switch__thumb::before {
  content: "";
  flex: 0 0 auto;
  width: 0.88em;
  height: 0.88em;
  background: var(--astra-gold);
  clip-path: var(--astra-star);
}

.ub-app[data-ub-style="astra"] :is(.ub-nav--rail .ub-nav__item, .ub-vnav__item).is-active::after {
  margin-inline-start: auto;
}

.ub-app[data-ub-style="astra"] :is(.ub-nav--tiles .ub-nav__icon, .ub-health__icon, .ub-dialog__glyph) {
  border-radius: 50%;
  outline: 1px solid var(--ub-line-soft);
  outline-offset: 2px;
}

/* 星图只占标题与操作区之间剩下的空间，长标题优先。 */
.ub-app[data-ub-style="astra"] :is(.ub-top__titles, .ub-sheet__titles:has(+ .ub-astra-chart)) {
  flex: 0 1 auto;
}

.ub-app[data-ub-style="astra"] .ub-top {
  background: linear-gradient(110deg, var(--ub-panel), var(--ub-bg) 60%, var(--ub-sunken));
  border-bottom: 1px solid var(--ub-line-soft);
}

.ub-app[data-ub-style="astra"] :is(.ub-top__title, .ub-viz__title, .ub-sheet__title, .ub-dialog__title, .ub-section__title) {
  font-family: var(--astra-display);
  font-weight: 700;
  letter-spacing: 0.06em;
}

.ub-app[data-ub-style="astra"] .ub-top__icon {
  --acu-icon-color: var(--ub-accent);
}

.ub-app[data-ub-style="astra"] .ub-section__icon {
  --acu-icon-color: var(--astra-gold);
}

.ub-app[data-ub-style="astra"] .ub-page {
  padding-top: var(--ub-s4);
}

.ub-app[data-ub-style="astra"] .ub-section__title {
  font-size: calc(var(--ub-u) * 18);
}

.ub-app[data-ub-style="astra"] :is(.ub-section__card:not(.is-bare), .ub-disc, .ub-health, .ub-vcard) {
  border-radius: 4px var(--ub-r-card);
}

.ub-app[data-ub-style="astra"] .ub-page__chip {
  border-radius: 3px 12px;
  color: var(--ub-accent-ink);
  border-color: var(--ub-line);
}

.ub-app[data-ub-style="astra"] .ub-page__chip:hover {
  border-color: var(--ub-accent);
}

.ub-app[data-ub-style="astra"] :is(.ub-btn, .ub-seg, .ub-seg__item, .ub-icon-btn) {
  border-radius: 999px;
}

.ub-app[data-ub-style="astra"] .ub-btn--primary {
  background-image: linear-gradient(115deg, var(--ub-accent), var(--ub-accent-2));
  box-shadow: 0 2px 6px var(--acu-accent-glow);
}

.ub-app[data-ub-style="astra"] .ub-btn--primary:hover:not(:disabled) {
  background: var(--ub-accent-2);
}

.ub-app[data-ub-style="astra"] .ub-seg {
  box-shadow: inset 0 0 0 1px var(--ub-line-soft);
}

.ub-app[data-ub-style="astra"] .ub-seg__item.is-active {
  background: var(--ub-panel);
  color: var(--ub-accent-ink);
  box-shadow: 0 2px 4px var(--acu-accent-glow);
}

/* 指针点击后外壳会清除焦点环，选中描边需要保留。 */
#acu-app-v2 .ub-app[data-ub-style="astra"] .ub-seg__item.is-active {
  outline: 1px solid var(--ub-accent);
  outline-offset: -1px;
}

#acu-app-v2 .ub-app[data-ub-style="astra"] .ub-seg__item:focus-visible {
  outline: 2px solid var(--ub-accent);
  outline-offset: -2px;
}

.ub-app[data-ub-style="astra"] .ub-switch.is-on .ub-switch__thumb {
  display: grid;
  place-items: center;
  background: var(--ub-on-accent);
}

.ub-app[data-ub-style="astra"] .ub-switch.is-on .ub-switch__thumb::before {
  width: 62%;
  height: 62%;
  background: var(--ub-accent);
}

.ub-app[data-ub-style="astra"] :is(.ub-field__input, .ub-textarea__input, .ub-dialog__input, .ub-picker__trigger, .ub-select__native, .ub-mselect__trigger):focus-visible {
  border-color: var(--ub-accent);
  box-shadow: 0 0 0 3px var(--acu-accent-glow);
}

.ub-app[data-ub-style="astra"] .ub-toast {
  border-inline-start: 3px solid var(--astra-gold);
}
</style>
