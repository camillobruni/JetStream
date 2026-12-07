/*
 * Copyright 2026 Google LLC
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions
 * are met:
 * 1. Redistributions of source code must retain the above copyright
 *    notice, this list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright
 *    notice, this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS ``AS IS''
 * AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO,
 * THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR
 * PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS
 * BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
 * CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
 * SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
 * INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
 * CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
 * ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF
 * THE POSSIBILITY OF SUCH DAMAGE.
 */

// =============================================================================
// demo-js: documented template workload (not a meaningful benchmark).
// Copy workloads/demo-js/ to start a new workload.
//
// Run:
//   - Browser: http://localhost:8010/?test=demo-js
//   - Shell:   v8 cli.js -- --test=demo-js
//
// -----------------------------------------------------------------------------
// 0. Layout and build
// -----------------------------------------------------------------------------
//
//   workloads/demo-js/
//     README.md            Build and run instructions.
//     package.json         `npm run build` / `npm test`.
//     package-lock.json    Pinned npm deps (required by `npm ci`).
//     webpack.config.mjs   Bundles src/ into dist/bundle.js.
//     src/*.mjs            Workload sources (ES modules, may use npm deps).
//     dist/bundle.js       Checked-in build output, defines globalThis.DemoJS.
//     dist/LICENSE.txt     Generated license texts for the bundle.
//     LICENSE              License of the workload sources.
//     data/                Inputs, loaded via `preload`.
//     benchmark.js         Harness glue (this file).
//     benchmark-node.mjs   Runs benchmark.js + src/ in Node.
//
//   - JetStream never builds; rebuild and commit dist/ after changes:
//     `npm ci && npm run build`.
//   - Keep the build self-contained (`npm run test:build` verifies
//     `npm ci && npm run build` succeeds).
//   - Keep `.js`/`.mjs` files in `files` and `preload` Latin-1 only,
//     or set `allowUtf16` (checked by `tests/unit-tests.js`).
//
// -----------------------------------------------------------------------------
// 1. Registration (JetStreamDriver.js)
// -----------------------------------------------------------------------------
//
//   new AsyncBenchmark({
//       // Unique benchmark identifier, also used for `--test=`.
//       name: "demo-js",
//       // Classic JS scripts loaded and evaluated in order.
//       files: [
//           "./workloads/demo-js/dist/bundle.js",
//           "./workloads/demo-js/benchmark.js",
//       ],
//       // Named assets prefetched before the run and exposed via `JetStream.preload`.
//       preload: {
//           WORDS: "./workloads/demo-js/data/words.json",
//       },
//       // JSON-serializable options forwarded to `new Benchmark(args)` with `iterationCount`.
//       args: {
//           // Number of document inputs prepared and processed per iteration.
//           documentCount: 10,
//           // Number of times the word list is repeated in each document.
//           repetitions: 200,
//       },
//       // Total number of `runIteration` calls per benchmark run (default: 120).
//       iterations: 20,
//       // Number of slowest post-first iterations averaged for the Worst score (default: 4).
//       worstCaseCount: 3,
//       // Seed `Math.random` and reset it before every iteration when true.
//       deterministicRandom: false,
//       // Expose `JetStream.isInBrowser` and `JetStream.isD8` flags when true.
//       exposeBrowserTest: false,
//       // Allow non-Latin-1 (UTF-16) characters in source and preloaded JS files when true.
//       allowUtf16: false,
//       // Filter tags for selecting runs; omitting "default" disables it by default.
//       tags: ["js", "example"],
//   }),
//
// Benchmark classes (see JetStreamDriver.js):
//   - DefaultBenchmark:  sync hooks, no init().
//   - AsyncBenchmark:    async hooks, init(), JetStream loaders (preferred).
//   - WasmEMCCBenchmark: AsyncBenchmark plus emscripten `Module` setup.
//   - GroupedBenchmark:  runs several sub-benchmarks as one entry.
//
// Tags:
//   - Every benchmark needs "js" or "wasm".
//   - No "default" tag => auto-tagged "disabled", only runs when selected.
//   - Tags must not collide with benchmark names.
//
// Documentation:
//   - Every benchmark needs an entry in in-depth.html.
//
// -----------------------------------------------------------------------------
// 2. Execution model
// -----------------------------------------------------------------------------
//
//   - Each workload runs in a fresh global (iframe / shell realm).
//   - Load order: JetStream globals, optional helpers, `files`, runner.
//   - Any exception in any hook fails the workload.
//
// Simplified AsyncBenchmark runner:
//
//   const benchmark = new Benchmark({ ...args, iterationCount });
//   await benchmark.init?.();
//   for (let i = 0; i < iterationCount; i++) {
//       await benchmark.prepareForNextIteration?.();
//       Math.random.__resetSeed();               // If deterministicRandom.
//       <customPreIterationCode>
//       start = performance.now();
//       await benchmark.runIteration(i);         // Only this is timed.
//       end = performance.now();
//       <customPostIterationCode>
//       results.push(Math.max(1, end - start));
//   }
//   benchmark.validate?.(iterationCount);
//
// Scoring (score = 5000 / time_ms, combined via geometric mean):
//   - First:   first iteration.
//   - Worst:   mean of the `worstCaseCount` slowest remaining iterations.
//   - Average: mean of the remaining iterations.
//
// -----------------------------------------------------------------------------
// 3. Globals
// -----------------------------------------------------------------------------
//
// JetStream:
//   - preload.<NAME>:   blob URL / path per `preload` entry; load it with
//                       getString/getBinary, never fetch().
//   - resources[<path>]: same, keyed by original path.
//   - getString(url), getBinary(url) -> Int8Array, dynamicImport(url) [AsyncBenchmark]
//   - isInBrowser, isD8                                               [exposeBrowserTest]
//     Only for environment-specific code, e.g. workloads/bomb-workers/bomb.js.
//
// Other:
//   - Math.random: seeded per iteration with `deterministicRandom: true`.
//     Only for third-party code; workload code should not use Math.random.
//   - performance.now/mark/measure: always available.
// =============================================================================


// Expected per-iteration hash, see runIteration() and validate().
// Update when changing data/words.json, `documentCount` or `repetitions`.
const EXPECTED_HASH = -1457120155;


// The harness instantiates the global `Benchmark` class. Most workloads,
// including this one, define it without a base class.
//
// Optional base class for startup / code-loading workloads:
// utils/StartupBenchmark.js, see workloads/prismjs/benchmark.js.
class Benchmark {
    // constructor(args): untimed. `args` from the registration plus
    // `iterationCount`. Keep it cheap; do setup in init() (AsyncBenchmark-only).
    constructor({ documentCount = 10, repetitions = 100, iterationCount }) {
        this.documentCount = documentCount;
        this.repetitions = repetitions;
        this.iterationCount = iterationCount;
        this.words = null;
        this.documents = null;
        this.lastResult = null;
        this.iterationsRun = 0;
    }

    // async init(): optional, untimed, called once (AsyncBenchmark only).
    //   - Load preloads, compile Wasm, build inputs.
    //   - Avoid console output.
    async init() {
        const json = await JetStream.getString(JetStream.preload.WORDS);
        this.words = JSON.parse(json).words;
    }

    // async prepareForNextIteration(): optional, untimed, before every
    // iteration. Reset state so each iteration does the same work.
    async prepareForNextIteration() {
        // Each document repeats the word list, rotated by its index.
        this.documents = [];
        for (let d = 0; d < this.documentCount; d++) {
            const offset = d % this.words.length;
            const rotated = [...this.words.slice(offset), ...this.words.slice(0, offset)];
            const document = [];
            for (let i = 0; i < this.repetitions; i++)
                document.push(...rotated);
            this.documents.push(document);
        }
    }

    // async runIteration(iteration): required, timed.
    //   - Aim for 10-100ms per iteration.
    //   - Same amount of work every iteration.
    //   - "Leak" a result so the work cannot be optimized away.
    async runIteration(iteration) {
        // Hash each intermediate text into a single value. Start fresh every
        // iteration so the result does not depend on the iteration count.
        let hash = 0;
        let sorted = null;
        for (const document of this.documents) {
            // DemoJS is defined by dist/bundle.js (listed before this file).
            const text = DemoJS.normalize(document);
            sorted = DemoJS.countWords(text);
            hash = (hash * 31 + this.quickHash(text)) | 0;
        }

        // Keep the result alive to prevent dead code elimination.
        this.lastResult = { hash, sorted };
        this.iterationsRun++;
    }

    // validate(iterationCount): optional, untimed, sync-only (not awaited even
    // in AsyncBenchmark), called after the last iteration.
    //   - Throw to fail the run.
    //   - Don't rely on console.assert: it only logs in browsers.
    validate(iterationCount) {
        if (this.iterationsRun !== iterationCount)
            throw new Error(`Expected ${iterationCount} iterations, got ${this.iterationsRun}`);

        const { hash, sorted } = this.lastResult;
        if (sorted.length !== this.words.length)
            throw new Error(`Expected ${this.words.length} unique words, got ${sorted.length}`);
        for (const [word, count] of sorted) {
            if (count !== this.repetitions)
                throw new Error(`Unexpected count ${count} for ${word}`);
        }

        if (hash !== EXPECTED_HASH)
            throw new Error(`Expected hash ${EXPECTED_HASH}, got ${hash}`);
    }

    // Cheap sampling hash, same as StartupBenchmark.quickHash().
    // This can be used to hash intermediate result values to "leak" them into
    // a single result value and avoid optimizing away intermediate values.
    quickHash(str) {
        let hash = 5381;
        let i = str.length;
        while (i > 0) {
            hash = (hash * 33) ^ (str.charCodeAt(i) | 0);
            i -= 919;
        }
        return hash | 0;
    }
}
