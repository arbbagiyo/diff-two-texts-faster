// Entry point the harness executes with Node 22 (`node main.ts`).
//
// It loads the case list (a JSON array of { id, input }) from cases.json in
// the input directory, feeds every input to run() from solve.js, and writes
// the answers back as a JSON array in the same order to answers.json in the
// output directory. Outside the grading container the two directories come
// from MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR instead of /input and /output.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';

// Match the house baseline's V8 tuning before solve.js is loaded, so the
// whole computation runs with incremental marking switched off.
setFlagsFromString('--no-incremental-marking');

type Case = { id: string; input: unknown };

const solve = (await import(new URL('./solve.js', import.meta.url).href)) as {
  run: (input: unknown) => unknown;
};

const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const cases = JSON.parse(readFileSync(join(inputDir, 'cases.json'), 'utf8')) as Case[];
const answers: unknown[] = new Array(cases.length);
for (let i = 0; i < cases.length; i++) {
  answers[i] = solve.run(cases[i].input);
}
writeFileSync(join(outputDir, 'answers.json'), JSON.stringify(answers));
