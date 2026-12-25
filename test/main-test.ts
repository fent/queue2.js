import assert from 'node:assert/strict';
import Q from '../src';

const { Queue } = Q;

const waitFor = async (predicate: () => boolean): Promise<void> => {
  while (!predicate()) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

// Shuffles an array.
const shuffle = <T>(arr: T[]): void => {
  let i = arr.length;
  let j: number;
  let tmp: T;
  if (i === 0) return;
  while (--i) {
    j = Math.floor(Math.random() * (i + 1));
    tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
};

// Calls pushed callbacks in random order once they are all pushed.
class RandomCall {
  private callbacks: (() => void)[];
  private batchSize?: number;
  private list: string[];
  private callCount: number;

  constructor(batchSize: number | undefined, list: string[]) {
    this.callbacks = [];
    this.batchSize = batchSize;
    this.list = list;
    this.callCount = 0;
  }

  push(callback: () => void): void {
    this.callbacks.push(callback);
    this.callCount++;
    if (
      (this.batchSize !== undefined && this.callCount % this.batchSize === 0) ||
      this.callCount === this.list.length
    ) {
      shuffle(this.callbacks);

      while (this.callbacks.length > 0) {
        const cb = this.callbacks.shift();
        cb?.();
      }
    }
  }
}

// Macro.
const createQ = (concurrency?: number, inject?: number, amount?: number) => {
  const list = ['a', 'b', 'c'];
  const random1 = new RandomCall(concurrency, list);
  const random2 = new RandomCall(concurrency, list);

  return (done: (err?: unknown) => void) => {
    let callIndex = 0;
    const q = new Queue(
      function worker1(
        this: Q.Worker1Context,
        data: string,
        callback: (err: null, res: string) => void,
      ) {
        random1.push(() => {
          // Check for inject.
          if (
            typeof inject === 'number' &&
            inject === this.num &&
            !this.injected
          ) {
            const count = amount || 1;
            const arr = new Array(count);
            for (let i = 0; i < count; i++) {
              arr[i] = `injected${i}`;
            }

            list.splice(inject, 1, ...arr);
            this.inject(arr);
            return;
          }

          callback(null, data);
        });
      },
      (data: string, callback: () => void) => {
        if (!data) {
          return callback();
        }
        assert.equal(data, list[callIndex]);

        if (++callIndex === list.length) {
          done();
        }
        random2.push(callback);
      },
      concurrency || 250,
    );

    list.forEach((a) => {
      q.push(a);
    });
  };
};

describe('Queue jobs', () => {
  it('Calls methods in the order they were pushed', createQ());

  describe('with small concurrency', () => {
    it('Calls methods in correct order', createQ(2));
  });

  describe('with 1 concurrency', () => {
    it('Calls methods in correct order', createQ(1));
  });

  describe('and inject', () => {
    describe('one job', () => {
      describe('in the beginning', () => {
        it('Calls methods in correct order', createQ(200, 0));
      });

      describe('in the middle', () => {
        it('Calls methods in correct order', createQ(200, 1));
      });

      describe('in the end', () => {
        it('Calls methods in correct order', createQ(200, 2));
      });
    });

    describe('several jobs', () => {
      describe('in the beginning', () => {
        it('Calls methods in correct order', createQ(200, 0, 3));
      });

      describe('in the middle', () => {
        it('Calls methods in correct order', createQ(200, 1, 3));
      });

      describe('in the end', () => {
        it('Calls methods in correct order', createQ(200, 2, 3));
      });

      describe('with low concurrency', () => {
        it('Calls methods in correct order', createQ(2, 2, 3));
      });
    });
  });

  describe('Push without all arguments', () => {
    it('Worker gets called with `undefined` arguments', (done) => {
      let worker1a: unknown = null;
      let worker2a: unknown = null;
      const q = new Q(
        (a: unknown, callback: () => void) => {
          worker1a = a;
          process.nextTick(callback);
        },
        (a: unknown, callback: () => void) => {
          worker2a = a;
          process.nextTick(callback);
        },
      );
      q.on('drain', () => {
        assert.equal(worker1a, undefined);
        assert.equal(worker2a, undefined);
        done();
      });
      q.push();
    });
  });
});

describe('Kill a queue mid task', () => {
  it('Survives', (done) => {
    const q = new Q(
      () => {
        process.nextTick(() => {
          q.die();

          // `done` shouldn't be called twice.
          done();
        });
      },
      () => {},
      1,
    );
    q.push();
    q.push();
    q.push();
  });

  it('Ignores inject from a stale worker', async () => {
    let inject: ((list: unknown[]) => void) | undefined;
    let finish!: () => void;
    const q = new Q(
      function (this: Q.Worker1Context, callback: () => void) {
        inject = this.inject;
        finish = callback;
      },
      (_args: unknown, callback: () => void) => callback(),
    );

    q.push();
    await waitFor(() => inject !== undefined);
    q.die();
    inject?.([['injected']]);
    assert.equal(q.queue.length, 0);

    finish();
    await waitFor(() => q.active === 0);
  });

  it('Keeps active count and concurrency after die during worker1', async () => {
    let running = 0;
    let maxRunning = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const q = new Q(
      (x: number, callback: (err: null, res: number) => void) => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        gate.then(() => {
          running--;
          callback(null, x);
        });
      },
      (_x: number, callback: () => void) => callback(),
      1,
    );

    q.push(1);
    await waitFor(() => running === 1);
    q.die();
    release();
    await waitFor(() => q.active === 0);

    maxRunning = 0;
    q.push(2);
    q.push(3);
    q.push(4);
    await waitFor(() => running === 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(maxRunning, 1);
    await waitFor(() => q.active === 0);
  });

  it('Keeps active count and concurrency after die during worker2', async () => {
    let running = 0;
    let maxRunning = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const q = new Q(
      (x: number, callback: (err: null, res: number) => void) =>
        callback(null, x),
      (_x: number, callback: () => void) => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        gate.then(() => {
          running--;
          callback();
        });
      },
      1,
    );

    q.push(1);
    await waitFor(() => running === 1);
    q.die();
    release();
    await waitFor(() => q.active === 0);

    maxRunning = 0;
    q.push(2);
    q.push(3);
    q.push(4);
    await waitFor(() => running === 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(maxRunning, 1);
    await waitFor(() => q.active === 0);
  });
});

describe('Module exports interop', () => {
  it('exports Queue2, Queue, default, and Q aliases', () => {
    assert.strictEqual(typeof Q, 'function');
    assert.strictEqual(typeof Queue, 'function');
    assert.strictEqual(Q, Queue);
    assert.strictEqual((Q as unknown as Record<string, unknown>).default, Q);
    assert.strictEqual((Q as unknown as Record<string, unknown>).Queue2, Q);
    assert.strictEqual((Q as unknown as Record<string, unknown>).Queue, Q);
    assert.strictEqual((Q as unknown as Record<string, unknown>).Q, Q);
  });
});

describe('Generics typing', () => {
  it('supports strongly typed workers and push arguments', (done) => {
    const q = new Q(
      function (
        this: Q.Worker1Context,
        item: string,
        multiplier: number,
        callback: (err: null, result: number) => void,
      ) {
        callback(null, item.length * multiplier);
      },
      (result: number, callback: () => void) => {
        assert.strictEqual(result, 15);
        callback();
      },
    );

    q.push('hello', 3, (err, result) => {
      assert.ifError(err);
      assert.strictEqual(result, 15);
      done();
    });
  });
});

describe('Async workers', () => {
  it('Supports async worker1 and worker2 in order', async () => {
    const order: number[] = [];
    const results: number[] = [];
    const q = new Queue(
      async (n: number) => {
        await new Promise((resolve) => setTimeout(resolve, (3 - n) * 5));
        return n * 10;
      },
      async (res: number) => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        order.push(res);
      },
      2,
    );

    q.push(1, (err, res) => {
      assert.ifError(err);
      results.push(res as number);
    });
    q.push(2, (err, res) => {
      assert.ifError(err);
      results.push(res as number);
    });
    q.push(3, (err, res) => {
      assert.ifError(err);
      results.push(res as number);
    });

    await new Promise<void>((resolve) => q.on('drain', resolve));
    assert.deepEqual(order, [10, 20, 30]);
    assert.deepEqual(results, [10, 20, 30]);
  });

  it('Supports inject inside async worker1', async () => {
    const order: string[] = [];
    const q = new Queue(
      async function (this: Q.Worker1Context, item: string) {
        if (item === 'dir') {
          this.inject(['a', 'b']);
          return '';
        }
        return item.toUpperCase();
      },
      async (res: string) => {
        order.push(res);
      },
      2,
    );

    q.push('first');
    q.push('dir');
    q.push('last');

    await new Promise<void>((resolve) => q.on('drain', resolve));
    assert.deepEqual(order, ['FIRST', 'A', 'B', 'LAST']);
  });

  it('Reports errors when async worker1 or worker2 rejects', async () => {
    const q1 = new Queue(
      async (n: number) => {
        if (n === 1) throw new Error('w1 fail');
        return n;
      },
      async (_res: number) => {},
    );
    await assert.rejects(() => q1.push(1), /w1 fail/);
    assert.deepEqual(await q1.push(2), [2]);

    const q2 = new Queue(
      async (n: number) => n,
      async (res: number) => {
        if (res === 1) throw new Error('w2 fail');
      },
    );
    await assert.rejects(() => q2.push(1), /w2 fail/);
    assert.deepEqual(await q2.push(2), [2]);
  });

  it('Resolves push promise with results for callback and async workers', async () => {
    const q = new Queue(
      (n: number, cb: (err: Error | null, res?: number) => void) => {
        cb(null, n + 1);
      },
      (_res: number, cb: () => void) => cb(),
    );

    assert.deepEqual(await q.push(4), [5]);
  });
});
