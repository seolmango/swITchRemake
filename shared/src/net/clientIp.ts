/**
 * 프록시 뒤에서 요청을 실제로 보낸 사람의 주소를 정하는 규칙. 게이트웨이와 인게임 서버가 같이 쓴다 —
 * 두 벌로 적으면 한쪽만 위조에 뚫린다.
 *
 * `shared`는 브라우저에서도 도므로 `node:net`의 `isIP`는 받아서 쓴다.
 */
export type IpVersionOf = (value: string) => number;

export function normalizeIp(ip: string | undefined): string {
    if (ip === undefined || ip === '') return 'unknown';
    const unbracketed = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip;
    return unbracketed.startsWith('::ffff:') ? unbracketed.slice(7) : unbracketed;
}

function ipv4Number(ip: string, ipVersion: IpVersionOf): number | null {
    if (ipVersion(ip) !== 4) return null;
    return ip.split('.').reduce((result, octet) => ((result << 8) | Number(octet)) >>> 0, 0);
}

function addressMatches(address: string, rule: string, ipVersion: IpVersionOf): boolean {
    const normalizedRule = normalizeIp(rule);
    if (!normalizedRule.includes('/')) return address === normalizedRule;
    const [networkText, prefixText] = normalizedRule.split('/');
    if (networkText === undefined || prefixText === undefined) return false;
    const addressNumber = ipv4Number(address, ipVersion);
    const networkNumber = ipv4Number(networkText, ipVersion);
    const prefix = Number(prefixText);
    if (addressNumber === null || networkNumber === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (addressNumber & mask) === (networkNumber & mask);
}

/**
 * 전달 사슬은 **오른쪽부터** 읽는다. 각 홉이 자기가 본 주소를 뒤에 잇기 때문에, 오른쪽 끝에서
 * 신뢰하는 홉을 걷어내다 처음 만나는 낯선 주소가 우리가 아는 한 가장 앞쪽의 진짜 발신자다.
 *
 * 왼쪽 끝을 쓰면 안 된다. 그 자리는 **클라이언트가 직접 적은 값**이고, 프록시는 그 뒤에 이어
 * 붙일 뿐 지우지 않는다. 예전에는 그 값을 그대로 썼기 때문에 헤더 한 줄로 IP당 연결 제한을
 * 피할 수 있었다.
 *
 * 직접 붙은 상대가 신뢰 목록에 없으면 헤더를 아예 보지 않는다. 그래서 이 목록에는 우리 앞에
 * 실제로 있는 홉을 전부 적어야 한다. 하나라도 빠지면 그 홉의 주소가 모든 사용자의 주소로 보인다.
 */
export function resolveForwardedClientIp(
    peerAddress: string | undefined,
    forwardedFor: string | readonly string[] | undefined,
    trustedProxies: readonly string[],
    ipVersion: IpVersionOf,
): string {
    const peer = normalizeIp(peerAddress);
    const trusted = (address: string): boolean => trustedProxies.some((rule) => addressMatches(address, rule, ipVersion));
    if (!trusted(peer)) return peer;

    const chain = (typeof forwardedFor === 'string' ? [forwardedFor] : forwardedFor ?? [])
        .flatMap((value) => value.split(','))
        .map((value) => normalizeIp(value.trim()))
        .filter((value) => ipVersion(value) !== 0);

    for (let index = chain.length - 1; index >= 0; index -= 1) {
        const address = chain[index] as string;
        if (!trusted(address)) return address;
    }
    // 사슬이 비었거나 전부 우리 홉이다. 그러면 우리가 직접 본 주소가 최선이다.
    return peer;
}
