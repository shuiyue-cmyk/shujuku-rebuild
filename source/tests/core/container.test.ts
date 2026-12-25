import { describe, expect, it, vi } from 'vitest';
import { AppContainer, createToken } from '../../src/core/container';

describe('AppContainer', () => {
  it('resolves singletons, transients, and pre-registered instances', () => {
    const container = new AppContainer();
    const configToken = createToken<{ name: string }>('config');
    const counterToken = createToken<{ id: number }>('counter');
    const singletonToken = createToken<{ id: number }>('singleton');

    let seq = 0;
    container
      .registerInstance(configToken, { name: 'test' })
      .register(counterToken, () => ({ id: ++seq }), 'transient')
      .register(singletonToken, () => ({ id: ++seq }), 'singleton');

    expect(container.has(configToken)).toBe(true);
    expect(container.resolve(configToken)).toEqual({ name: 'test' });
    expect(container.resolve(counterToken).id).toBe(1);
    expect(container.resolve(counterToken).id).toBe(2);

    const s1 = container.resolve(singletonToken);
    const s2 = container.resolve(singletonToken);
    expect(s1).toBe(s2);
    expect(s1.id).toBe(3);

    const missing = createToken<string>('missing');
    expect(container.tryResolve(missing)).toBeUndefined();
    expect(() => container.resolve(missing)).toThrow(/Service not registered: missing/);
  });

  it('detects circular dependencies with clear chain diagnostics', () => {
    const container = new AppContainer();
    const a = createToken<unknown>('A');
    const b = createToken<unknown>('B');
    const c = createToken<unknown>('C');

    container
      .register(a, ctr => ctr.resolve(b))
      .register(b, ctr => ctr.resolve(c))
      .register(c, ctr => ctr.resolve(a));

    expect(() => container.resolve(a)).toThrow(/Circular dependency detected while resolving: A -> B -> C -> A/);
  });

  it('disposes instantiated services in reverse instantiation order (LIFO)', async () => {
    const order: string[] = [];
    const container = new AppContainer();
    const sharedLogger = createToken<{ dispose(): void }>('sharedLogger');
    const ownedInstance = createToken<{ dispose(): void }>('ownedInstance');
    const db = createToken<{ dispose(): Promise<void> }>('db');
    const svc = createToken<{ dispose(): void }>('svc');

    const loggerDispose = vi.fn(() => order.push('logger'));
    container
      .registerInstance(sharedLogger, { dispose: loggerDispose })
      .registerInstance(ownedInstance, { dispose: () => { order.push('owned'); } }, { disposeOnClose: true })
      .register(db, () => ({
        dispose: async () => {
          order.push('db');
        },
      }))
      .register(svc, ctr => {
        ctr.resolve(db);
        return {
          dispose: () => {
            order.push('svc');
          },
        };
      });

    container.resolve(svc);
    await container.dispose();
    // Idempotent second call
    await container.dispose();

    expect(order).toEqual(['svc', 'db', 'owned']);
    expect(loggerDispose).not.toHaveBeenCalled();
    expect(() => container.resolve(db)).toThrow(/disposed/i);
  });
});
