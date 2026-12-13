// Run every SQL suite, in order of how much each assumes.
//
// Each suite builds its own database, so a later one cannot be misled by an
// earlier one's state; the only thing shared is the harness.

import { main as migrations } from './migrations.test.mjs';
import { main as merge } from './merge.test.mjs';
import { main as tenancy } from './tenancy.test.mjs';
import { main as identity } from './identity.test.mjs';

const suites = [
  ['migrations', migrations],
  ['merge', merge],
  ['tenancy', tenancy],
  ['identity', identity],
];

let failures = 0;
for (const [name, run] of suites) {
  try {
    failures += await run();
  } catch (error) {
    failures += 1;
    console.log(
      `\n${name}: threw before it could report\n  ${String(error.stack ?? error.message)}`,
    );
  }
}

console.log(
  failures === 0 ? '\nSQL: every suite passed.\n' : `\nSQL: ${String(failures)} check(s) failed.\n`,
);
process.exit(failures === 0 ? 0 : 1);
