/**
 * Contributor setup diagnostics — aggregate summary contract (Issue #611).
 *
 * The existing suites (#91, #311, #258, #495) test individual checks. They do
 * not pin the invariants of the run as a whole, which a contributor and any CI
 * wrapper actually depend on: the counts must reconcile, every result must be
 * well-formed, and every FAIL must carry actionable remediation (a diagnostic
 * that reports a failure without telling the contributor how to fix it defeats
 * the tool's purpose). This also covers the Node.js runtime check, which no
 * existing test asserts.
 *
 * Deterministic: a controlled env is passed (not process.env) and the Horizon
 * probe stays offline by default, so no network call is made.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as path from 'path';
import { runDiagnostics } from '../../scripts/diagnostics';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CATEGORIES = new Set(['runtime', 'config', 'storage', 'network', 'fixtures', 'dependencies', 'authorization']);
const STATUSES = new Set(['PASS', 'WARN', 'FAIL']);

// A controlled, non-production env so results are deterministic and offline.
const ENV = {
  NODE_ENV: 'development',
  STELLAR_NETWORK: 'TESTNET',
  STELLAR_HORIZON_URL: 'https://horizon-testnet.stellar.org',
};

describe('Diagnostics summary contract (Issue #611)', () => {
  it('reconciles its counts with its results and never miscounts', async () => {
    const summary = await runDiagnostics(ENV, { rootDir: REPO_ROOT });

    assert.ok(Array.isArray(summary.results) && summary.results.length > 0);
    assert.equal(
      summary.passed + summary.warnings + summary.failures,
      summary.results.length,
      'passed + warnings + failures must equal the number of results'
    );
    assert.equal(summary.passed, summary.results.filter((r) => r.status === 'PASS').length);
    assert.equal(summary.warnings, summary.results.filter((r) => r.status === 'WARN').length);
    assert.equal(summary.failures, summary.results.filter((r) => r.status === 'FAIL').length);
  });

  it('emits only well-formed results, and every FAIL carries actionable remediation', async () => {
    const summary = await runDiagnostics(ENV, { rootDir: REPO_ROOT });

    for (const r of summary.results) {
      assert.equal(typeof r.name, 'string');
      assert.ok(r.name.length > 0, 'a check must be named');
      assert.ok(CATEGORIES.has(r.category), `unknown category: ${r.category}`);
      assert.ok(STATUSES.has(r.status), `unknown status: ${r.status}`);
      assert.equal(typeof r.message, 'string');
      assert.ok(r.message.length > 0, `${r.name} must explain its result`);
      if (r.status === 'FAIL') {
        assert.ok(
          typeof r.remediation === 'string' && r.remediation.trim().length > 0,
          `FAIL check "${r.name}" must tell the contributor how to recover`
        );
      }
    }
  });

  it('checks the Node.js runtime version and passes on a supported runtime', async () => {
    const summary = await runDiagnostics(ENV, { rootDir: REPO_ROOT });
    const node = summary.results.find((r) => r.name === 'Node.js Version');
    assert.ok(node, 'the diagnostics must include a Node.js runtime check');
    assert.equal(node!.category, 'runtime');
    // CI and this suite run on Node >= 18, so the check must pass here.
    assert.equal(node!.status, 'PASS');
    assert.match(node!.message, /Node\.js/);
  });
});
