
export function readAcuBuildVersion_ACU(): string {
  try {
    const version = (globalThis as any).__ACU_BUILD_VERSION__;
    return typeof version === 'string' && version ? version : 'unknown';
  } catch {
    return 'unknown';
  }
}

export function readAcuBuildStamp_ACU(): string {
  try {
    const stamp = (globalThis as any).__ACU_BUILD_STAMP__;
    return typeof stamp === 'string' && stamp ? stamp : 'dev';
  } catch {
    return 'dev';
  }
}
