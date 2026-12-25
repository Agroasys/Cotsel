// SPDX-License-Identifier: Apache-2.0
// A suite that skips itself still leaves its job green. This fails the job unless every payment suite that
// runs on a local chain ran completely.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SWITCH = /process\.env\.RUN_[A-Z]+_ORDER_CHAIN\b/u;

export function chainSuites(workspace) {
  return execFileSync('git', ['ls-files', `${workspace}/tests`], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((file) => file.endsWith('.test.ts'))
    .filter((file) => SWITCH.test(readFileSync(path.join(ROOT, file), 'utf8')));
}

/** `report` is the JSON output of Jest. */
export function incompleteSuites(suites, report) {
  if (!suites.length) return ['No chain suite was found'];
  return suites.flatMap((suite) => {
    const result = report?.testResults?.find(({ name }) => name.endsWith(`/${suite}`));
    if (!result) return [`${suite} did not run`];
    const count = (status) =>
      result.assertionResults.filter((assertion) => assertion.status === status).length;
    const passed = count('passed');
    const rest = result.assertionResults.length - passed;
    return passed > 0 && rest === 0 && result.status === 'passed'
      ? []
      : [`${suite}: ${passed} passed, ${rest} did not`];
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [workspace, file] = process.argv.slice(2);
  const suites = chainSuites(workspace);
  const problems = incompleteSuites(suites, JSON.parse(readFileSync(file, 'utf8')));
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
  else console.log(`${suites.length} chain suites of ${workspace} ran completely`);
}
