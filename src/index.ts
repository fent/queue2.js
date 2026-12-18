import { EventEmitter } from 'node:events';

/**
 * Pads `args` with `undefined` up to `targetLength` so a trailing callback
 * lands in the parameter position expected by the worker.
 */
const padArgs = (args: unknown[], targetLength: number): void => {
  while (args.length < targetLength) {
    args.push(undefined);
  }
};

/**
 * Two-stage concurrency-limited queue.
 *
 * Stage 1 (`worker1`) runs tasks in parallel up to `concurrency` and may
 * replace a task in place via `this.inject(...)`. Stage 2 (`worker2`) receives
 * completed stage-1 results in strict submission/injection order via `_ordered`.
 * Both workers share the same `active` concurrency cap.
 */
class Queue2<
  TArgs extends readonly unknown[] = unknown[],
  TResults extends readonly unknown[] = unknown[],
> extends EventEmitter {
  static Queue2 = Queue2;
  static Queue = Queue2;
  static default = Queue2;
  static Q = Queue2;

  public worker1: Queue2.Worker1<TArgs, TResults>;
  public worker2: Queue2.Worker2<TResults>;
  public concurrency: number;
  public active: number;
  private _queue: Queue2.Task[];
  private _queueHead = 0;
  private _isWorker1Async: boolean;
  private _isWorker2Async: boolean;
  private _ordered: Queue2.Task[];
  private _orderedHead = 0;
  private _completed = 0;
  private _generation = 0;

  /**
   * @param concurrency Number of parallel workers.
   */
  constructor(
    worker1: Queue2.AsyncWorker1<TArgs, TResults[0]>,
    worker2: Queue2.AsyncWorker2<TResults>,
    concurrency?: number,
  );
  constructor(
    worker1: Queue2.Worker1<TArgs, TResults>,
    worker2: Queue2.Worker2<TResults>,
    concurrency?: number,
  );
  constructor(
    worker1: Queue2.Worker1<TArgs, TResults>,
    worker2: Queue2.Worker2<TResults>,
    concurrency = Infinity,
  ) {
    super();

    this.worker1 = worker1;
    this.worker2 = worker2;
    this._isWorker1Async = worker1.constructor.name === 'AsyncFunction';
    this._isWorker2Async = worker2.constructor.name === 'AsyncFunction';
    this.concurrency = concurrency;
    this._queue = [];
    this._ordered = [];
    this._orderedHead = 0;
    this.active = 0;
  }

  get queue(): Queue2.Task[] {
    return this._queue.slice(this._queueHead);
  }

  /**
   * Add new task to queue.
   * Returns a Promise when no task callback is given.
   */
  push(...args: [...TArgs, Queue2.TaskCallback<TResults>]): void;
  push(...args: [...Partial<TArgs>]): Promise<TResults>;
  push(...args: unknown[]): Promise<TResults> | undefined {
    const expectedArgs = this._expectedWorker1Args();
    if (typeof args[expectedArgs] === 'function') {
      this._enqueue(args);
      return undefined;
    }

    return new Promise<TResults>((resolve, reject) => {
      const callArgs = [...args];
      padArgs(callArgs, expectedArgs);
      callArgs.push((err?: Error | null, ...results: unknown[]) => {
        if (err) {
          reject(err);
        } else {
          resolve(results as unknown as TResults);
        }
      });
      this._enqueue(callArgs);
    });
  }

  /**
   * Appends a task to both the pending queue and the ordered list, then
   * starts stage 1 if a concurrency slot is available.
   */
  private _enqueue(args: unknown[]): void {
    const task: Queue2.Task = { args, injected: false };
    this._ordered.push(task);
    this._queue.push(task);
    this._next1();
  }

  /**
   * Replaces an in-flight stage-1 task in place with a list of new tasks,
   * preserving their position in `_ordered` and prioritizing them at the
   * front of `queue`.
   */
  private _inject(task: Queue2.Task, list: unknown[]): void {
    this.active--;
    const injectedTasks: Queue2.Task[] = list.map((arg) => ({
      args: [arg],
      injected: true,
    }));

    const idx = this._ordered.indexOf(task, this._orderedHead);
    this._ordered.splice(idx, 1, ...injectedTasks);
    this._queue = injectedTasks.concat(this._queue.slice(this._queueHead));
    this._queueHead = 0;

    for (let i = 0; i < injectedTasks.length; i++) {
      this._next1();
    }
  }

  // ---------------------------------------------------------------------------
  // Stage 1 and stage 2 execution
  // ---------------------------------------------------------------------------

  /**
   * Decrements active count, triggers next queue task, and emits drain when empty.
   */
  private _taskDone(): void {
    this.active--;
    this._next1();
    if (this.active === 0) {
      this.emit('drain');
    }
  }

  /**
   * Starts the next queued task in stage 1 (`worker1`) if a slot is free.
   */
  private _next1(): void {
    if (this.active >= this.concurrency) {
      return;
    }

    if (this._queueHead >= this._queue.length) {
      this.emit('empty');
      return;
    }
    const task = this._queue[this._queueHead];
    this._queue[this._queueHead++] = undefined as unknown as Queue2.Task;
    if (this._queueHead * 2 >= this._queue.length) {
      this._queue = this._queue.slice(this._queueHead);
      this._queueHead = 0;
    }

    const gen = this._generation;
    this.active++;
    if (this.active === this.concurrency) {
      this.emit('full');
    }

    let injected = false;
    const queue = this;
    const context: Queue2.Worker1Context = {
      // Computed dynamically so `this.num` stays accurate if earlier tasks
      // inject or fail before this worker finishes.
      get num() {
        return (
          queue._completed +
          queue._ordered.indexOf(task, queue._orderedHead) -
          queue._orderedHead
        );
      },
      injected: task.injected,
      inject: (list: unknown[]) => {
        if (gen !== this._generation) return;
        injected = true;
        this._inject(task, list);
      },
    };

    const args = task.args;
    const expectedArgs = this._expectedWorker1Args();
    const callback = args.splice(expectedArgs, 1)[0] as
      | Queue2.TaskCallback
      | undefined;

    padArgs(args, expectedArgs);

    const done1 = (err: Error | null | undefined, ...results: unknown[]) => {
      // After `die()`, ignore stale results but still release the active slot.
      if (gen !== this._generation) {
        this._taskDone();
        return;
      }

      const hasCallback = typeof callback === 'function';
      if (err) {
        const idx = this._ordered.indexOf(task, this._orderedHead);
        this._ordered.splice(idx, 1);
        if (hasCallback) {
          callback(err);
        } else {
          this.emit('error', err);
        }
        // Removing this task may unblock ready tasks queued behind it.
        this._next2();
        this._taskDone();
        return;
      }

      task.callback = hasCallback ? callback : undefined;
      task.results = results;
      task.ready = true;
      this._next2();
    };

    if (this._isWorker1Async) {
      Promise.resolve(
        (this.worker1 as Queue2.AnyWorker1).apply(context, args),
      ).then(
        (result) => {
          // If `this.inject()` was called, the injected tasks replace this one.
          if (!injected) done1(null, result);
        },
        (err: Error) => done1(err),
      );
    } else {
      args.push(done1);
      (this.worker1 as Queue2.AnyWorker1).apply(context, args);
    }
  }

  /**
   * Number of data arguments `worker1` expects before any task callback.
   */
  private _expectedWorker1Args(): number {
    return this._isWorker1Async
      ? this.worker1.length
      : Math.max(0, this.worker1.length - 1);
  }

  /**
   * Drains ready tasks from the head of `_ordered` into stage 2 (`worker2`).
   */
  private _next2(): void {
    while (this._ordered[this._orderedHead]?.ready) {
      const task = this._ordered[this._orderedHead];
      this._ordered[this._orderedHead++] = undefined as unknown as Queue2.Task;
      if (this._orderedHead * 2 >= this._ordered.length) {
        this._ordered = this._ordered.slice(this._orderedHead);
        this._orderedHead = 0;
      }
      this._completed++;
      this._run(task);
    }
  }

  /**
   * Runs a task through the second worker.
   */
  private _run(task: Queue2.Task): void {
    const gen = this._generation;
    // Preserve original stage-1 results separately from padded/callback call args.
    const results = (task.results as unknown[]).slice();
    const callArgs = results.slice();

    const done2 = (err?: Error | null) => {
      if (gen !== this._generation) {
        this._taskDone();
        return;
      }
      if (typeof task.callback === 'function') {
        task.callback(err, ...results);
      } else if (err) {
        this.emit('error', err);
      }
      this._taskDone();
    };

    if (this._isWorker2Async) {
      padArgs(callArgs, this.worker2.length);
      Promise.resolve((this.worker2 as Queue2.AnyWorker2)(...callArgs)).then(
        () => done2(),
        (err: Error) => done2(err),
      );
    } else {
      padArgs(callArgs, this.worker2.length - 1);
      callArgs.push(done2);
      (this.worker2 as Queue2.AnyWorker2)(...callArgs);
    }
  }

  /**
   * Clears queued work and bumps `_generation` so in-flight workers from
   * before `die()` are ignored when they finish.
   */
  die(): void {
    this._generation++;
    this._completed = 0;
    this._queue = [];
    this._queueHead = 0;
    this._ordered = [];
    this._orderedHead = 0;
  }
}

namespace Queue2 {
  export type AnyWorker1 = (
    this: Worker1Context,
    ...args: unknown[]
  ) => unknown;

  export type AnyWorker2 = (...args: unknown[]) => unknown;

  export type Worker1Callback<TResults extends readonly unknown[] = unknown[]> =
    (err?: Error | null, ...results: TResults) => void;

  export type Worker2Callback = (err?: Error | null) => void;

  export type TaskCallback<TResults extends readonly unknown[] = unknown[]> = (
    err?: Error | null,
    ...results: TResults
  ) => void;

  export interface Task {
    injected: boolean;
    args: unknown[];
    callback?: TaskCallback | undefined;
    results?: unknown[];
    ready?: boolean;
  }

  export interface Worker1Context {
    num: number;
    injected: boolean;
    inject: (list: unknown[]) => void;
  }

  export type CallbackWorker1<TArgs extends readonly unknown[] = unknown[]> = (
    this: Worker1Context,
    ...args: [...TArgs, Worker1Callback]
  ) => unknown;

  export type AsyncWorker1<
    TArgs extends readonly unknown[] = unknown[],
    TResult = unknown,
  > = (this: Worker1Context, ...args: TArgs) => Promise<TResult>;

  export type Worker1<
    TArgs extends readonly unknown[] = unknown[],
    TResults extends readonly unknown[] = unknown[],
  > = CallbackWorker1<TArgs> | AsyncWorker1<TArgs, TResults[0]>;

  export type CallbackWorker2<TResults extends readonly unknown[] = unknown[]> =
    (...args: [...TResults, Worker2Callback]) => unknown;

  export type AsyncWorker2<TResults extends readonly unknown[] = unknown[]> = (
    ...args: TResults
  ) => Promise<unknown>;

  export type Worker2<TResults extends readonly unknown[] = unknown[]> =
    | CallbackWorker2<TResults>
    | AsyncWorker2<TResults>;

  export type Queue<
    TArgs extends readonly unknown[] = unknown[],
    TResults extends readonly unknown[] = unknown[],
  > = Queue2<TArgs, TResults>;

  export type Q<
    TArgs extends readonly unknown[] = unknown[],
    TResults extends readonly unknown[] = unknown[],
  > = Queue2<TArgs, TResults>;
}

// Statically recognizable exports for Node.js cjs-module-lexer (ESM named import support)
module.exports = Queue2;
module.exports.default = Queue2;
module.exports.Queue2 = Queue2;
module.exports.Queue = Queue2;
module.exports.Q = Queue2;

export = Queue2;
