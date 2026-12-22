'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { audit, ADVISORY_EXIT, QUERY_FAILED_EXIT } = require('./dependencies.cjs');

const report = (counts, vulnerabilities = {}) => ({ status: 1, stdout: JSON.stringify({ metadata: { vulnerabilities: counts }, vulnerabilities }) });
function run(responses) {
    const lines = [], delays = [];
    let calls = 0;
    const code = audit({ query: () => responses[Math.min(calls++, responses.length - 1)], sleep: (ms) => delays.push(ms),
        log: () => {}, error: (line) => lines.push(line) });
    return { code, calls, delays, output: lines.join('\n') };
}

test('a high advisory fails at once and names the package, without retrying', () => {
    const result = run([report({ high: 1, critical: 0 }, {
        ws: { name: 'ws', severity: 'high', isDirect: true, via: [{ url: 'https://example.invalid/GHSA-x' }] },
        semver: { name: 'semver', severity: 'moderate', isDirect: false, via: ['other'] },
    })]);
    assert.equal(result.code, ADVISORY_EXIT);
    assert.equal(result.calls, 1);
    assert.match(result.output, /ws \(high\) https:\/\/example\.invalid\/GHSA-x/);
    assert.doesNotMatch(result.output, /semver/);
});

test('moderate advisories are reported but do not block', () => {
    assert.equal(run([report({ moderate: 2, high: 0, critical: 0 })]).code, 0);
});

test('a failed query is retried a bounded number of times and is not reported as an advisory', () => {
    const result = run([{ error: { code: 'ETIMEDOUT' } }]);
    assert.equal(result.code, QUERY_FAILED_EXIT);
    assert.equal(result.calls, 3);
    assert.deepEqual(result.delays, [2_000, 5_000]);
    assert.match(result.output, /ETIMEDOUT/);
    assert.match(result.output, /not an advisory result/);
});

test('a query that recovers is judged on its report', () => {
    const offline = { status: 1, stdout: JSON.stringify({ error: { code: 'ECONNRESET' } }) };
    const result = run([offline, report({ high: 0, critical: 1 }, { x: { name: 'x', severity: 'critical', via: [] } })]);
    assert.equal(result.code, ADVISORY_EXIT);
    assert.equal(result.calls, 2);
});
