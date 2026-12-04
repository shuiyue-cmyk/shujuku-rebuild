<script setup lang="ts">
void 0;
</script>

<style>
@media not (forced-colors: active) {
  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] {
    --ub-glass-light: rgb(255 255 255 / 0.48);
    --ub-glass-edge: rgb(255 255 255 / 0.84);
    --ub-glass-low: rgb(31 45 78 / 0.16);
    --ub-glass-shadow: rgb(34 48 76 / 0.13);
    --ub-glass-tint: color-mix(in srgb, var(--ub-bg) 90%, var(--ub-accent));
    --ub-glass-surface: color-mix(in srgb, var(--ub-panel) 92%, var(--ub-accent));
    --ub-glass-sheen:
      radial-gradient(ellipse at top left, var(--ub-glass-light), transparent 62%),
      radial-gradient(ellipse at bottom right, var(--ub-glass-light), transparent 44%);
    --ub-glass-rim:
      inset 0 0 0 1px var(--ub-glass-low),
      inset 1px 1px 0 1px var(--ub-glass-edge),
      inset -1px -1px 0 1px var(--ub-glass-light);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme="dark"] {
    --ub-glass-light: rgb(224 235 255 / 0.12);
    --ub-glass-edge: rgb(229 239 255 / 0.25);
    --ub-glass-low: rgb(0 0 0 / 0.4);
    --ub-glass-shadow: rgb(0 0 0 / 0.28);
  }

  .ub-app[data-ub-liquid-glass] .ub-shell {
    background:
      radial-gradient(ellipse at top left, var(--ub-glass-tint), transparent 64%),
      radial-gradient(ellipse at bottom right, var(--ub-glass-tint), transparent 52%),
      var(--ub-bg);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(.ub-rail, .ub-viz__rail, .ub-top, .ub-viz__head, .ub-launcher__panel, .ub-sheet, .ub-dialog) {
    background: var(--ub-glass-sheen), var(--ub-glass-surface);
    box-shadow: var(--ub-glass-rim), 0 4px 16px var(--ub-glass-shadow);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(.ub-rail, .ub-viz__rail, .ub-top, .ub-viz__head) {
    border-color: transparent;
    border-radius: var(--ub-r-card);
  }

  .ub-app[data-ub-liquid-glass] :is(.ub-rail, .ub-viz__rail) {
    margin: var(--ub-s2) 0 var(--ub-s2) var(--ub-s2);
  }

  .ub-app[data-ub-liquid-glass] :is(.ub-top, .ub-viz__head) {
    margin: var(--ub-s2) var(--ub-s2) 0;
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-nav__item.is-active {
    background-image: linear-gradient(155deg, var(--ub-glass-light), transparent 70%);
    box-shadow: inset 0 1px var(--ub-glass-edge), inset 0 -1px var(--ub-glass-low);
  }

  .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-dialog {
    border-radius: max(20px, var(--ub-r-card));
  }

  @media (min-width: 761px) {
    .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-sheet-layer {
      padding: calc(var(--ub-safe-top) + 8px) calc(var(--ub-safe-right) + 8px) calc(var(--ub-safe-bottom) + 8px) var(--ub-safe-left);
    }

    .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-sheet {
      border-radius: max(20px, var(--ub-r-card));
    }
  }

  @media not (prefers-reduced-transparency: reduce) {
    .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(.ub-rail, .ub-viz__rail, .ub-top, .ub-viz__head) {
      background-color: color-mix(in srgb, var(--ub-glass-surface) 66%, transparent);
    }
  }

  /* 大面积导航只画材质，模糊留给实际覆盖内容的浮层。 */
  @supports ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
    @media not (prefers-reduced-transparency: reduce) {
      /* 遮罩的 opacity 动画会截断面板对底层内容的采样。 */
      .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(.ub-sheet-layer, .ub-dialog-layer) {
        animation-name: ub-glass-scrim-in;
        -webkit-backdrop-filter: none;
        backdrop-filter: none;
      }

      .ub-app[data-ub-liquid-glass][data-ub-color-scheme] :is(.ub-sheet-layer, .ub-dialog-layer).is-closing {
        animation-name: ub-glass-scrim-out;
      }

      .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-dialog {
        background-color: color-mix(in srgb, var(--ub-glass-surface) 86%, transparent);
        -webkit-backdrop-filter: blur(12px) saturate(1.3);
        backdrop-filter: blur(12px) saturate(1.3);
      }

      @media (min-width: 761px) {
        .ub-app[data-ub-liquid-glass][data-ub-color-scheme] .ub-sheet {
          background-color: color-mix(in srgb, var(--ub-glass-surface) 90%, transparent);
          -webkit-backdrop-filter: blur(14px) saturate(1.25);
          backdrop-filter: blur(14px) saturate(1.25);
        }
      }
    }
  }
}

@keyframes ub-glass-scrim-in {
  from { background-color: transparent; }
  to { background-color: var(--ub-scrim); }
}

@keyframes ub-glass-scrim-out {
  from { background-color: var(--ub-scrim); }
  to { background-color: transparent; }
}
</style>
