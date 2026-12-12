<template>
  <span class="ub-astra-chart" aria-hidden="true">
    <svg viewBox="0 0 324 64" fill="none" focusable="false">
      <g stroke="currentColor" stroke-width=".8">
        <path opacity=".4" d="M0 54Q127 64 208 30T324 15M42 3Q185 68 312 42"/>
        <path opacity=".65" d="M35 24 76 36 100 14 133 28 163 18"/>
        <circle cx="251" cy="32" r="51" opacity=".34"/>
        <circle cx="251" cy="32" r="38" opacity=".54"/>
        <circle cx="251" cy="32" r="34" stroke-dasharray="1 3.45" stroke-width="3" opacity=".65"/>
        <circle cx="251" cy="32" r="21"/>
        <path d="M251 4v56M222 32h58M235 16l32 32m0-32-32 32" opacity=".6"/>
      </g>
      <g fill="currentColor">
        <circle cx="35" cy="24" r="1.8"/><circle cx="76" cy="36" r="2"/>
        <circle cx="133" cy="28" r="1.6"/><circle cx="163" cy="18" r="1.6"/>
        <circle cx="148" cy="50" r="1"/><circle cx="186" cy="9" r="1.3"/>
        <circle cx="280" cy="56" r="1.8"/><circle cx="313" cy="32" r="1.4"/>
      </g>
      <g fill="var(--astra-gold)">
        <path d="M251 7 255 28 272 32 255 36 251 57 247 36 230 32 247 28Z"/>
        <path d="M100 7q1 6 7 7-6 1-7 7-1-6-7-7 6-1 7-7M189 38q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9"/>
        <circle cx="300" cy="18" r="3"/><circle cx="213" cy="32" r="2.4"/>
      </g>
    </svg>
  </span>
</template>

<style scoped>
.ub-astra-chart {
  container-type: inline-size;
  position: relative;
  flex: 1 1 0;
  min-width: 0;
  align-self: stretch;
  margin-block: calc(-1 * var(--ub-s1));
  overflow: hidden;
  pointer-events: none;
  color: var(--ub-accent);
  mask-image: linear-gradient(to left, black 76%, transparent);
}

.ub-astra-chart svg {
  position: absolute;
  right: 0;
  top: 50%;
  transform: translateY(-50%);
  height: min(100%, calc(var(--ub-u) * 60));
  width: auto;
  max-width: none;
}

/* 余量不足时让星盘居中，极窄时隐藏装饰。 */
@container (max-width: 8em) {
  .ub-astra-chart svg {
    right: 50%;
    transform: translate(22.53%, -50%);
  }
}

@container (max-width: 3.5em) {
  .ub-astra-chart svg {
    display: none;
  }
}
</style>
