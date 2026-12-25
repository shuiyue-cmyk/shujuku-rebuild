/**
 * core/container.ts — Strongly typed dependency injection container.
 *
 * Zero global state. Explicit registration, circular-dependency detection,
 * and deterministic reverse-order (LIFO) disposal.
 */

export interface ServiceToken<T> {
  readonly name: string;
  readonly symbol: symbol;
  /** Phantom type brand for compile-time inference. */
  readonly __type?: (value: T) => T;
}

export function createToken<T>(name: string): ServiceToken<T> {
  return {
    name,
    symbol: Symbol(name),
  };
}

export type ServiceLifetime = 'singleton' | 'transient';

export interface RegisterInstanceOptions {
  /** Whether `container.dispose()` should invoke `dispose()` on this instance. Defaults to `false`. */
  readonly disposeOnClose?: boolean;
}

interface Registration<T = unknown> {
  readonly name: string;
  readonly lifetime: ServiceLifetime;
  readonly factory?: (container: AppContainer) => T;
  instance?: T;
  hasInstance: boolean;
  readonly owned: boolean;
}

function isDisposableLike(value: unknown): value is { dispose(): void | Promise<void> } {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { dispose?: unknown }).dispose === 'function'
  );
}

export class AppContainer {
  private readonly registrations = new Map<symbol, Registration>();
  private readonly resolvingStack: symbol[] = [];
  private readonly resolvingNames: string[] = [];
  private readonly disposables: Array<{ name: string; instance: { dispose(): void | Promise<void> } }> = [];
  private disposed = false;

  register<T>(
    token: ServiceToken<T>,
    factory: (container: AppContainer) => T,
    lifetime: ServiceLifetime = 'singleton',
  ): this {
    this.assertNotDisposed();
    this.registrations.set(token.symbol, {
      name: token.name,
      lifetime,
      factory,
      hasInstance: false,
      owned: true,
    });
    return this;
  }

  registerInstance<T>(
    token: ServiceToken<T>,
    instance: T,
    options: RegisterInstanceOptions = {},
  ): this {
    this.assertNotDisposed();
    const owned = options.disposeOnClose === true;
    this.registrations.set(token.symbol, {
      name: token.name,
      lifetime: 'singleton',
      instance,
      hasInstance: true,
      owned,
    });
    if (owned && isDisposableLike(instance)) {
      this.disposables.push({ name: token.name, instance });
    }
    return this;
  }

  has<T>(token: ServiceToken<T>): boolean {
    return this.registrations.has(token.symbol);
  }

  resolve<T>(token: ServiceToken<T>): T {
    this.assertNotDisposed();
    const registration = this.registrations.get(token.symbol);
    if (!registration) {
      throw new Error(`Service not registered: ${token.name}`);
    }

    if (registration.lifetime === 'singleton' && registration.hasInstance) {
      return registration.instance as T;
    }

    const cycleIdx = this.resolvingStack.indexOf(token.symbol);
    if (cycleIdx !== -1) {
      const cycle = [...this.resolvingNames.slice(cycleIdx), token.name].join(' -> ');
      throw new Error(`Circular dependency detected while resolving: ${cycle}`);
    }

    if (!registration.factory) {
      throw new Error(`Service registration has no factory: ${token.name}`);
    }

    this.resolvingStack.push(token.symbol);
    this.resolvingNames.push(token.name);
    let instance: T;
    try {
      instance = registration.factory(this) as T;
    } finally {
      this.resolvingStack.pop();
      this.resolvingNames.pop();
    }

    if (registration.lifetime === 'singleton') {
      registration.instance = instance;
      registration.hasInstance = true;
    }
    if (registration.owned && isDisposableLike(instance)) {
      this.disposables.push({ name: token.name, instance });
    }

    return instance;
  }

  tryResolve<T>(token: ServiceToken<T>): T | undefined {
    if (this.disposed || !this.registrations.has(token.symbol)) {
      return undefined;
    }
    return this.resolve(token);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    const errors: unknown[] = [];
    // Dispose in reverse instantiation order (LIFO).
    for (let i = this.disposables.length - 1; i >= 0; i -= 1) {
      const entry = this.disposables[i]!;
      try {
        await entry.instance.dispose();
      } catch (error) {
        errors.push(error);
      }
    }
    this.disposables.length = 0;

    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new ContainerDisposalError(errors);
    }
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('AppContainer has already been disposed');
    }
  }
}

export class ContainerDisposalError extends Error {
  readonly errors: readonly unknown[];

  constructor(errors: readonly unknown[]) {
    super(`Multiple errors occurred while disposing container (${errors.length})`);
    this.name = 'ContainerDisposalError';
    this.errors = errors;
  }
}
