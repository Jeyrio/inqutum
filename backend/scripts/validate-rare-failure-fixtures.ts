/**
 * Executable verification for the rare-failure fixture generators (issue #599).
 * See docs/RARE_FAILURE_FIXTURES.md.
 *
 *   npm run fixtures:rare-failure            # validate + summary, no database needed
 *   npm run fixtures:rare-failure -- --json  # print the full coverage report
 *
 * Exit code 0 means every normal, failure, retry and authorization behavior
 * still matches the corpus; 1 means at least one check regressed.
 */
import { validateRareFailureFixtures } from '../src/sandbox/rare-failure-fixture-coverage';

type Mode = 'check' | 'json';

function parseArgs(argv: string[]): Mode {
  let mode: Mode = 'check';
  for (const arg of argv) {
    if (arg === '--json') mode = 'json';
    else if (arg !== '--check') throw new Error(`Unknown argument: ${arg}`);
  }
  return mode;
}

function main(): number {
  const mode = parseArgs(process.argv.slice(2));
  const report = validateRareFailureFixtures();

  if (mode === 'json') {
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }

  console.log(`Rare-failure fixtures (epoch ${report.epoch})`);
  console.log(
    `  generators: normal=${report.counts.normal} failure=${report.counts.failure} ` +
      `retry=${report.counts.retry} authorization=${report.counts.authorization}`,
  );
  for (const check of report.checks) {
    const mark = check.passed ? 'PASS' : 'FAIL';
    console.log(`  [${mark}] ${check.category.padEnd(13)} ${check.name}: ${check.detail}`);
  }

  const failed = report.checks.filter((check) => !check.passed);
  if (report.ok) {
    console.log(`\nAll ${report.checks.length} checks passed.`);
    return 0;
  }
  console.error(`\n${failed.length} of ${report.checks.length} checks failed.`);
  return 1;
}

try {
  process.exit(main());
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
