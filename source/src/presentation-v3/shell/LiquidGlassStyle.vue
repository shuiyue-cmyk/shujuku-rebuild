<script setup lang="ts">
void 0;
</script>

<style>
@media not (forced-colors: active) {
  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] {
    --ub-glass-inset: var(--ub-s2);
    --ub-glass-top-h: calc(var(--ub-u) * 52);
    --ub-glass-top-offset: calc(var(--ub-glass-top-h) + var(--ub-glass-inset) * 2);

    --ub-glass-rail-bg: color-mix(in srgb, var(--ub-nav-bg) 82%, transparent);
    --ub-glass-bar-bg: color-mix(in srgb, var(--ub-panel) 66%, transparent);
    --ub-glass-sheet-bg: color-mix(in srgb, var(--ub-bg) 78%, transparent);
    --ub-glass-overlay-bg: color-mix(in srgb, var(--ub-panel) 72%, transparent);
    --ub-glass-within: rgb(255 255 255 / 0.56);

    --ub-glass-control: rgb(0 0 0 / 0.055);
    --ub-glass-control-hover: rgb(0 0 0 / 0.085);
    --ub-glass-control-active: rgb(255 255 255 / 0.88);
    --ub-glass-nav-active: rgb(0 0 0 / 0.075);

    --ub-glass-edge: rgb(0 0 0 / 0.08);
    --ub-glass-outer: transparent;
    --ub-glass-rim-hi: rgb(255 255 255 / 0.88);
    --ub-glass-rim-mid: rgb(255 255 255 / 0.08);
    --ub-glass-rim-lo: rgb(255 255 255 / 0.44);
    --ub-glass-top-glint: rgb(255 255 255 / 0.78);

    --ub-glass-shadow: 0 14px 38px rgb(20 24 36 / 0.12), 0 2px 8px rgb(20 24 36 / 0.06);
    --ub-glass-bar-shadow: 0 4px 18px rgb(20 24 36 / 0.07), 0 1px 3px rgb(20 24 36 / 0.05);
    --ub-glass-rail-shadow: 0 4px 20px rgb(20 24 36 / 0.06), 0 1px 3px rgb(20 24 36 / 0.04);
    --ub-glass-scrim: rgb(10 12 18 / 0.18);

    --ub-glass-filter: blur(20px) saturate(1.75) brightness(1.02);
    --ub-glass-filter-lg: blur(28px) saturate(1.65) brightness(1.01);
  }

  /* 深色玻璃只用纯中性白高光，不把强调色混进底色；侧栏保持比画布更深，浮条与浮层略亮一档呈烟熏玻璃感。 */
  .ub-app[data-ub-liquid-glass][data-ub-color-scheme="dark"] {
    --ub-glass-rail-bg: color-mix(in srgb, var(--ub-nav-bg) 88%, transparent);
    --ub-glass-bar-bg: color-mix(in srgb, color-mix(in srgb, var(--ub-panel) 94%, #fff) 60%, transparent);
    --ub-glass-sheet-bg: color-mix(in srgb, color-mix(in srgb, var(--ub-bg) 96%, #fff) 74%, transparent);
    --ub-glass-overlay-bg: color-mix(in srgb, color-mix(in srgb, var(--ub-panel) 94%, #fff) 66%, transparent);
    --ub-glass-within: rgb(255 255 255 / 0.045);

    --ub-glass-control: rgb(255 255 255 / 0.07);
    --ub-glass-control-hover: rgb(255 255 255 / 0.11);
    --ub-glass-control-active: rgb(255 255 255 / 0.16);
    --ub-glass-nav-active: rgb(255 255 255 / 0.105);

    --ub-glass-edge: rgb(255 255 255 / 0.08);
    --ub-glass-outer: rgb(0 0 0 / 0.52);
    --ub-glass-rim-hi: rgb(255 255 255 / 0.19);
    --ub-glass-rim-mid: rgb(255 255 255 / 0.018);
    --ub-glass-rim-lo: rgb(255 255 255 / 0.085);
    --ub-glass-top-glint: rgb(255 255 255 / 0.14);

    --ub-glass-shadow: 0 18px 48px rgb(0 0 0 / 0.56), 0 4px 14px rgb(0 0 0 / 0.36);
    --ub-glass-bar-shadow: 0 8px 26px rgb(0 0 0 / 0.38), 0 1px 4px rgb(0 0 0 / 0.28);
    --ub-glass-rail-shadow: 0 6px 24px rgb(0 0 0 / 0.36), 0 1px 3px rgb(0 0 0 / 0.24);
    --ub-glass-scrim: rgb(0 0 0 / 0.34);

    --ub-glass-filter: blur(20px) saturate(1.65) brightness(1.1);
    --ub-glass-filter-lg: blur(28px) saturate(1.55) brightness(1.06);
  }

  .ub-app[data-ub-liquid-glass][data-ub-style="claude"] {
    --ub-glass-top-h: var(--ub-titlebar-h);
  }

  @media (max-width: 760px) {
    .ub-app[data-ub-liquid-glass][data-ub-color-scheme] {
      --ub-glass-inset: calc(var(--ub-u) * 6);
      --ub-glass-top-h: calc(var(--ub-u) * 48);
    }
  }

  /* ── 主区悬浮顶栏：正文从顶栏下方滚过，顶缘柔化遮挡浮空缝隙 ── */
  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-main {
    position: relative;
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-main::before {
    content: "";
    position: absolute;
    inset: 0 0 auto;
    z-index: 15;
    height: calc(var(--ub-glass-top-offset) + var(--ub-s2));
    background: linear-gradient(
      to bottom,
      var(--ub-bg) 0%,
      color-mix(in srgb, var(--ub-bg) 82%, transparent) 16%,
      color-mix(in srgb, var(--ub-bg) 26%, transparent) 58%,
      transparent 100%
    );
    pointer-events: none;
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-top {
    position: absolute;
    top: var(--ub-glass-inset);
    right: var(--ub-glass-inset);
    left: var(--ub-glass-inset);
    z-index: 20;
    height: var(--ub-glass-top-h);
    min-height: var(--ub-glass-top-h);
    border: 0;
    border-radius: 14px;
    background: var(--ub-panel);
    box-shadow:
      inset 0 0 0 0.5px var(--ub-glass-edge),
      0 0 0 0.5px var(--ub-glass-outer),
      var(--ub-glass-bar-shadow);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-scroll {
    padding-top: var(--ub-glass-top-offset);
    scroll-padding-top: calc(var(--ub-glass-top-offset) + var(--ub-s3));
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-section {
    scroll-margin-top: calc(var(--ub-glass-top-offset) + var(--ub-s6));
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-page__jump {
    top: calc(var(--ub-glass-top-offset) - var(--ub-s1));
    background: transparent;
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-page__chip {
    border: 0;
    background: var(--ub-panel);
    box-shadow:
      inset 0 0 0 0.5px var(--ub-glass-edge),
      inset 0 0.5px 0 var(--ub-glass-top-glint),
      0 2px 8px rgb(0 0 0 / 0.14);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-page__chip:hover {
    background: var(--ub-glass-control-hover);
    color: var(--ub-text);
  }

  /* ── 侧栏与编辑器浮条 ── */
  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(.ub-rail, .ub-viz__rail) {
    position: relative;
    margin: var(--ub-glass-inset) 0 var(--ub-glass-inset) var(--ub-glass-inset);
    border: 0;
    border-radius: 16px;
    background: var(--ub-nav-bg);
    box-shadow:
      inset 0 0 0 0.5px var(--ub-glass-edge),
      0 0 0 0.5px var(--ub-glass-outer),
      var(--ub-glass-rail-shadow);
  }

  .ub-app[data-ub-liquid-glass][data-ub-style="claude"] :is(.ub-rail__head, .ub-rail__foot, .ub-viz__brand) {
    border-color: var(--ub-divider-soft);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(.ub-viz__head, .ub-viz__footer) {
    position: relative;
    border: 0;
    border-radius: 14px;
    background: var(--ub-panel);
    box-shadow:
      inset 0 0 0 0.5px var(--ub-glass-edge),
      0 0 0 0.5px var(--ub-glass-outer),
      var(--ub-glass-bar-shadow);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-viz__head {
    margin: var(--ub-glass-inset) var(--ub-glass-inset) 0;
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-viz__footer {
    margin: 0 var(--ub-glass-inset) var(--ub-glass-inset);
  }

  /* 只作用于侧栏导航，不动手机端平铺目录卡片的选中描边。 */
  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(.ub-nav--rail .ub-nav__item.is-active, .ub-vnav__item.is-active) {
    background: var(--ub-glass-nav-active);
    box-shadow:
      inset 0 0 0 0.5px var(--ub-glass-edge),
      inset 0 0.5px 0 var(--ub-glass-top-glint);
  }

  /* ── 浮层：抽屉 / 对话框 / 选择面板 / 多选面板 / 启动面板 / 提示条 ── */
  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(.ub-sheet, .ub-picker-panel, .ub-mselect-panel, .ub-launcher__panel, .ub-toast) {
    position: relative;
    border: 0;
    box-shadow:
      inset 0 0 0 0.5px var(--ub-glass-edge),
      0 0 0 0.5px var(--ub-glass-outer),
      var(--ub-glass-shadow);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-sheet {
    background: var(--ub-bg);
    overflow: hidden;
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-sheet__head {
    border-bottom-color: var(--ub-glass-edge);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-sheet__foot {
    border-top-color: var(--ub-glass-edge);
    background: transparent;
  }

  /* 玻璃抽屉内的分节卡片改为半透内嵌层（glass on glass），避免实心色块割裂。 */
  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-sheet .ub-section__card:not(.is-bare) {
    border: 0;
    background: var(--ub-glass-within);
    box-shadow: inset 0 0 0 0.5px var(--ub-glass-edge);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-dialog {
    border: 0;
    border-radius: 22px;
    background: var(--ub-panel);
    box-shadow:
      inset 0 0 0 0.5px var(--ub-glass-edge),
      inset 0 1px 0 var(--ub-glass-top-glint),
      0 0 0 0.5px var(--ub-glass-outer),
      var(--ub-glass-shadow);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(.ub-picker-panel, .ub-mselect-panel) {
    border-radius: 18px;
    background: var(--ub-panel);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-mselect-panel__foot {
    border-top-color: var(--ub-glass-edge);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-launcher__panel {
    border-radius: 20px 20px 0 0;
    background: var(--ub-bg);
    overflow: hidden;
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-toast {
    border-radius: 16px;
    background: var(--ub-panel);
  }

  @media (min-width: 761px) {
    .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-sheet-layer {
      padding: calc(var(--ub-safe-top) + 8px) calc(var(--ub-safe-right) + 8px) calc(var(--ub-safe-bottom) + 8px) var(--ub-safe-left);
    }

    .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-sheet {
      border-radius: 20px;
    }
  }

  @media (max-width: 760px) {
    .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-sheet {
      border-radius: 20px 20px 0 0;
    }
  }

  /* ── 玻璃控件：分段轨道、开关与玻璃顶栏图标键 ── */
  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-seg {
    background: var(--ub-glass-control);
    box-shadow: inset 0 0 0 0.5px var(--ub-glass-edge);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-seg__item.is-active {
    background: var(--ub-glass-control-active);
    box-shadow:
      inset 0 0 0 0.5px var(--ub-glass-edge),
      inset 0 0.5px 0 var(--ub-glass-top-glint),
      0 2px 6px rgb(0 0 0 / 0.16);
  }

  .ub-app[data-ub-liquid-glass][data-ub-style="claude"] .ub-seg__item:focus-visible {
    box-shadow: var(--ub-focus-ring);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-switch {
    box-shadow: inset 0 0 0 0.5px var(--ub-glass-edge);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-switch__thumb {
    box-shadow:
      0 1px 3px rgb(0 0 0 / 0.3),
      inset 0 0.5px 0 rgb(255 255 255 / 0.9);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(.ub-top, .ub-viz__head, .ub-sheet__head, .ub-picker-panel__head, .ub-mselect-panel__head) .ub-icon-btn:hover:not(:disabled) {
    background: var(--ub-glass-control-hover);
    box-shadow: inset 0 0 0 0.5px var(--ub-glass-edge);
  }

  /* ── 定向 1px 玻璃边缘高光（左上迎光，右下微弱回光，其余消隐） ── */
  @supports ((mask-composite: exclude) or (-webkit-mask-composite: xor)) {
    .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(
      .ub-rail,
      .ub-viz__rail,
      .ub-top,
      .ub-viz__head,
      .ub-viz__footer,
      .ub-sheet,
      .ub-picker-panel,
      .ub-mselect-panel,
      .ub-launcher__panel,
      .ub-toast
    )::before {
      content: "";
      position: absolute;
      inset: 0;
      z-index: 30;
      padding: 1px;
      border-radius: inherit;
      background: linear-gradient(
        140deg,
        var(--ub-glass-rim-hi) 0%,
        var(--ub-glass-rim-mid) 34%,
        var(--ub-glass-rim-mid) 66%,
        var(--ub-glass-rim-lo) 100%
      );
      -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      -webkit-mask-composite: xor;
      mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      mask-composite: exclude;
      pointer-events: none;
    }
  }

  /* ── 真实毛玻璃采样（无模糊能力或减少透明度偏好时自动回退上面的不透明材质） ── */
  @supports ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
    @media not (prefers-reduced-transparency: reduce) {
      /* 遮罩改用背景色过渡而非 opacity 动画，避免截断浮层对底层页面的 backdrop 采样。 */
      .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(.ub-sheet-layer, .ub-dialog-layer, .ub-picker-layer, .ub-mselect-layer, .ub-launcher) {
        background: var(--ub-glass-scrim);
        animation-name: ub-glass-scrim-in;
        -webkit-backdrop-filter: none;
        backdrop-filter: none;
      }

      .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(.ub-sheet-layer, .ub-dialog-layer).is-closing {
        animation-name: ub-glass-scrim-out;
      }

      .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(.ub-rail, .ub-viz__rail) {
        background: var(--ub-glass-rail-bg);
      }

      .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(.ub-top, .ub-viz__head, .ub-viz__footer) {
        background: var(--ub-glass-bar-bg);
        -webkit-backdrop-filter: var(--ub-glass-filter);
        backdrop-filter: var(--ub-glass-filter);
      }

      .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-page__chip {
        background: var(--ub-glass-bar-bg);
        -webkit-backdrop-filter: blur(14px) saturate(1.5);
        backdrop-filter: blur(14px) saturate(1.5);
      }

      .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(.ub-sheet, .ub-launcher__panel) {
        background: var(--ub-glass-sheet-bg);
        -webkit-backdrop-filter: var(--ub-glass-filter-lg);
        backdrop-filter: var(--ub-glass-filter-lg);
      }

      .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(.ub-dialog, .ub-picker-panel, .ub-mselect-panel, .ub-toast) {
        background: var(--ub-glass-overlay-bg);
        -webkit-backdrop-filter: var(--ub-glass-filter);
        backdrop-filter: var(--ub-glass-filter);
      }
    }
  }
}

@keyframes ub-glass-scrim-in {
  from { background-color: transparent; }
  to { background-color: var(--ub-glass-scrim, var(--ub-scrim)); }
}

@keyframes ub-glass-scrim-out {
  from { background-color: var(--ub-glass-scrim, var(--ub-scrim)); }
  to { background-color: transparent; }
}
</style>
