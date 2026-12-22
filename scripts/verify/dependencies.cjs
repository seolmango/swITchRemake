'use strict';
/**
 * 운영 의존성의 알려진 취약점 검사. high/critical이 있으면 빌드를 막는다.
 *
 * 종료 코드로 두 실패를 가른다. 1은 "취약점이 있다"(의존성을 올려야 한다), 2는 "조회를 못 했다"
 * (레지스트리·네트워크 문제라 취약점 여부를 모른다). 다시 시도하는 것은 조회 실패뿐이다.
 */
const { spawnSync } = require('node:child_process');

const ADVISORY_EXIT = 1;
const QUERY_FAILED_EXIT = 2;
// 호출한 쪽(stack.cjs)의 컨테이너 제한 120초 안에 세 번과 대기가 모두 들어가야 한다.
const ATTEMPT_TIMEOUT_MS = 30_000;
const RETRY_DELAYS_MS = [2_000, 5_000];

function queryNpm() {
    return spawnSync('npm', ['audit', '--omit=dev', '--json'], { encoding: 'utf8', timeout: ATTEMPT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
}

/** 응답이 온전한 보고서가 아니면 이유를 돌려준다. 취약점이 있으면 npm도 0이 아닌 코드로 끝나므로 코드는 보지 않는다. */
function readReport(result) {
    if (result.error) return { failure: result.error.code || result.error.message };
    let report;
    try { report = JSON.parse(result.stdout); } catch { return { failure: `unreadable npm output (exit ${result.status})` }; }
    if (!report.metadata?.vulnerabilities || report.error) {
        return { failure: report.error?.summary || report.error?.code || report.message || 'npm returned no vulnerability counts' };
    }
    return { report };
}

function audit({ query = queryNpm, sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    log = console.log, error = console.error } = {}) {
    let outcome = readReport(query());
    for (const delay of RETRY_DELAYS_MS) {
        if (!outcome.failure) break;
        error(`Advisory query failed (${outcome.failure}); retrying in ${delay / 1000}s`);
        sleep(delay);
        outcome = readReport(query());
    }
    if (outcome.failure) {
        error(`Dependency advisory query failed after ${RETRY_DELAYS_MS.length + 1} attempts: ${outcome.failure}. `
            + 'This is a registry or network failure, not an advisory result.');
        return QUERY_FAILED_EXIT;
    }
    const findings = Object.values(outcome.report.vulnerabilities || {}).map(item => ({
        name: item.name, severity: item.severity, direct: item.isDirect,
        advisories: item.via.filter(value => typeof value === 'object').map(value => ({ title: value.title, url: value.url, range: value.range })),
    }));
    const counts = outcome.report.metadata.vulnerabilities;
    log(JSON.stringify({ productionOnly: true, counts, findings }, null, 2));
    if (!counts.high && !counts.critical) return 0;
    error('Production dependencies with high/critical advisories:');
    for (const item of findings.filter(value => value.severity === 'high' || value.severity === 'critical')) {
        error(`  ${item.name} (${item.severity}) ${item.advisories.map(value => value.url).join(' ')}`.trimEnd());
    }
    return ADVISORY_EXIT;
}

module.exports = { audit, ADVISORY_EXIT, QUERY_FAILED_EXIT };
if (require.main === module) process.exitCode = audit();
