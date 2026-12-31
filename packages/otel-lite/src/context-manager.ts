import { AsyncLocalStorage } from 'node:async_hooks';
import {
  ROOT_CONTEXT,
  type Context,
  type ContextManager,
} from '@opentelemetry/api';

/**
 * Minimal Node/Bun `AsyncLocalStorage`-backed OpenTelemetry `ContextManager`.
 * Avoids pulling in `@opentelemetry/context-async-hooks` or auto-instrumentation bloat.
 */
export class AsyncLocalStorageContextManager implements ContextManager {
  private storage = new AsyncLocalStorage<Context>();
  private enabled = false;

  active(): Context {
    if (!this.enabled) {
      return ROOT_CONTEXT;
    }
    return this.storage.getStore() ?? ROOT_CONTEXT;
  }

  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    context: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    if (!this.enabled) {
      return fn.apply(thisArg, args);
    }
    return this.storage.run(context, () => fn.apply(thisArg, args));
  }

  bind<T>(context: Context, target: T): T {
    if (typeof target !== 'function') {
      return target;
    }
    const manager = this;
    const bound = function (this: unknown, ...args: unknown[]) {
      return manager.with(
        context,
        target as (...fnArgs: unknown[]) => unknown,
        this,
        ...args
      );
    };
    return bound as T;
  }

  enable(): this {
    if (this.enabled) {
      return this;
    }
    this.storage = new AsyncLocalStorage<Context>();
    this.enabled = true;
    return this;
  }

  disable(): this {
    if (!this.enabled) {
      return this;
    }
    this.enabled = false;
    this.storage.disable();
    return this;
  }
}
