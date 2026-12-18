import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withCodSpeed } from '@codspeed/tinybench-plugin';
import { Bench } from 'tinybench';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const Queue2 = require(path.resolve(__dirname, '..'));

const runCallbackQueue = (count, concurrency) =>
  new Promise((resolve, reject) => {
    const q = new Queue2(
      (n, cb) => {
        queueMicrotask(() => cb(null, n * 2));
      },
      (_res, cb) => {
        cb();
      },
      concurrency,
    );
    q.on('error', reject);
    q.on('drain', () => resolve(count));
    for (let i = 0; i < count; i++) {
      q.push(i, () => {});
    }
  });

const runAsyncQueue = async (count, concurrency) => {
  const q = new Queue2(
    async (n) => n * 2,
    async () => {},
    concurrency,
  );
  const promises = new Array(count);
  for (let i = 0; i < count; i++) {
    promises[i] = q.push(i);
  }
  await Promise.all(promises);
  return count;
};

const runInjectQueue = (count, concurrency) =>
  new Promise((resolve, reject) => {
    let processed = 0;
    const q = new Queue2(
      function (n, cb) {
        if (!this.injected && n % 10 === 0) {
          this.inject([n + 0.1, n + 0.2, n + 0.3]);
          return;
        }
        queueMicrotask(() => cb(null, n));
      },
      (_res, cb) => {
        processed++;
        cb();
      },
      concurrency,
    );
    q.on('error', reject);
    q.on('drain', () => resolve(processed));
    for (let i = 0; i < count; i++) {
      q.push(i, () => {});
    }
  });

const useCodSpeed = process.argv.includes('--codspeed');
const bench = useCodSpeed
  ? withCodSpeed(new Bench())
  : new Bench({ time: 200 });

bench.add('callback workers: 1000 tasks (concurrency 16)', () =>
  runCallbackQueue(1000, 16),
);
bench.add('async workers: 1000 tasks (concurrency 16)', () =>
  runAsyncQueue(1000, 16),
);
bench.add('callback workers: 3000 tasks (concurrency 32)', () =>
  runCallbackQueue(3000, 32),
);
bench.add('with inject: 500 tasks (concurrency 16)', () =>
  runInjectQueue(500, 16),
);

await bench.run();
console.table(bench.table());
