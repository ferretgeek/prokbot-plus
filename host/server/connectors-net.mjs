import http from "node:http";
import https from "node:https";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { check, HttpError } from "./security.mjs";
const METADATA_HOSTS = new Set([
    "169.254.169.254",
    "168.63.129.16",
    "100.100.100.200",
    "metadata.google.internal",
    "metadata.goog",
    "fd00:ec2::254",
]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
/** A redirect is never followed; `redirectStatus` lets discovery treat it like the SDK does. */
export function redirectRejected(status) {
    const error = new HttpError(502, "远端服务返回了重定向，出于安全限制已拒绝跟随");
    return Object.assign(error, { redirectStatus: status });
}
function stripHost(hostname) {
    return String(hostname ?? "")
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/g, "")
        .replace(/\.$/, "");
}
function parseIpv4(ip) {
    const clean = stripHost(ip);
    if (isIP(clean) !== 4)
        return null;
    const parts = clean.split(".").map(Number);
    return parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
        ? parts
        : null;
}
function parseIpv6(ip) {
    const raw = stripHost(ip).split("%")[0];
    if (isIP(raw) !== 6)
        return null;
    const halves = raw.split("::");
    if (halves.length > 2)
        return null;
    const expandPart = (part) => {
        if (!part)
            return [];
        const tokens = part.split(":");
        const out = [];
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            if (token.includes(".")) {
                if (i !== tokens.length - 1)
                    return null;
                const v4 = parseIpv4(token);
                if (!v4)
                    return null;
                out.push(((v4[0] << 8) | v4[1]) & 0xffff, ((v4[2] << 8) | v4[3]) & 0xffff);
            }
            else {
                if (!/^[0-9a-f]{1,4}$/.test(token))
                    return null;
                out.push(Number.parseInt(token, 16));
            }
        }
        return out;
    };
    const left = expandPart(halves[0]);
    if (!left)
        return null;
    if (halves.length === 1) {
        return left.length === 8 ? Uint16Array.from(left) : null;
    }
    const right = expandPart(halves[1]);
    if (!right)
        return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1)
        return null;
    const groups = new Uint16Array(8);
    groups.set(left, 0);
    groups.set(right, left.length + missing);
    return groups;
}
function isCloudMetadataIpv4(a, b, c, d) {
    return ((a === 169 && b === 254 && c === 169 && d === 254) ||
        (a === 100 && b === 100 && c === 100 && d === 200) ||
        (a === 168 && b === 63 && c === 129 && d === 16) // Azure WireServer
    );
}
function classifyIpv4(octets) {
    const [a, b, c, d] = octets;
    // Cloud metadata IPs (AWS/GCP/Azure 169.254.169.254, Alibaba Cloud 100.100.100.200,
    // Azure WireServer 168.63.129.16) are checked before CGNAT / link-local so they are
    // always blocked under every policy.
    if (isCloudMetadataIpv4(a, b, c, d)) {
        return "blocked";
    }
    if (a === 169 && b === 254)
        return "blocked"; // link-local 169.254.0.0/16
    if (a === 0)
        return "blocked"; // unspecified 0.0.0.0/8
    if (a >= 224)
        return "blocked"; // multicast 224/4 and reserved 240/4
    if ((a === 192 && b === 0 && c === 0) || // 192.0.0.0/24
        (a === 192 && b === 0 && c === 2) || // 192.0.2.0/24
        (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24
        (a === 203 && b === 0 && c === 113) // 203.0.113.0/24
    ) {
        return "blocked";
    }
    // 198.18.0.0/15 is a benchmarking range, but "fake-ip" proxies (Clash / mihomo, common on
    // home routers) answer every DNS query with it and forward by name, so it is treated as public.
    if (a === 10 || // 10.0.0.0/8
        (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 (CGNAT / Tailscale)
        a === 127 || // 127.0.0.0/8
        (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
        (a === 192 && b === 168) // 192.168.0.0/16
    ) {
        return "lan";
    }
    return "public";
}
function classifyIpv6(g) {
    const allZero = g.every((w) => w === 0);
    if (allZero)
        return "blocked"; // ::
    if (g[0] === 0 &&
        g[1] === 0 &&
        g[2] === 0 &&
        g[3] === 0 &&
        g[4] === 0 &&
        g[5] === 0 &&
        g[6] === 0 &&
        g[7] === 1) {
        return "lan"; // ::1
    }
    // AWS IPv6 IMDS fd00:ec2::254
    if (g[0] === 0xfd00 &&
        g[1] === 0x0ec2 &&
        g[2] === 0 &&
        g[3] === 0 &&
        g[4] === 0 &&
        g[5] === 0 &&
        g[6] === 0 &&
        g[7] === 0x0254) {
        return "blocked";
    }
    // IPv4-mapped ::ffff:0:0/96 (both compressed and uncompressed forms)
    if (g[0] === 0 &&
        g[1] === 0 &&
        g[2] === 0 &&
        g[3] === 0 &&
        g[4] === 0 &&
        g[5] === 0xffff) {
        const inner = classifyIpv4([
            (g[6] >> 8) & 0xff,
            g[6] & 0xff,
            (g[7] >> 8) & 0xff,
            g[7] & 0xff,
        ]);
        return inner === "lan" ? "lan" : "blocked";
    }
    // NAT64 well-known prefix 64:ff9b::/96 (DNS64 on IPv6-only networks): judge the embedded
    // IPv4 address, allowing only public ones. Local-use 64:ff9b:1::/48 stays blocked.
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
        const inner = classifyIpv4([(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff]);
        return inner === "public" ? "public" : "blocked";
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001)
        return "blocked";
    // 6to4 2002::/16 and Teredo 2001::/32 tunnel to an embedded IPv4 address.
    if (g[0] === 0x2002 || (g[0] === 0x2001 && g[1] === 0))
        return "blocked";
    if ((g[0] & 0xffc0) === 0xfe80)
        return "blocked"; // link-local fe80::/10
    if ((g[0] & 0xff00) === 0xff00)
        return "blocked"; // multicast ff00::/8
    if ((g[0] & 0xfe00) === 0xfc00)
        return "lan"; // ULA fc00::/7
    if (g[0] === 0x2001 && g[1] === 0x0db8)
        return "blocked"; // documentation 2001:db8::/32
    if ((g[0] & 0xe000) === 0x2000)
        return "public"; // global unicast 2000::/3
    return "blocked";
}
function classifyIp(ip) {
    if (typeof ip !== "string")
        return "blocked";
    const v4 = parseIpv4(ip);
    if (v4)
        return classifyIpv4(v4);
    const v6 = parseIpv6(ip);
    if (v6)
        return classifyIpv6(v6);
    return "blocked";
}
export function isMetadataHostname(hostname) {
    const host = stripHost(hostname);
    if (METADATA_HOSTS.has(host))
        return true;
    const v6 = parseIpv6(host);
    if (v6) {
        if (v6[0] === 0xfd00 &&
            v6[1] === 0x0ec2 &&
            v6[2] === 0 &&
            v6[3] === 0 &&
            v6[4] === 0 &&
            v6[5] === 0 &&
            v6[6] === 0 &&
            v6[7] === 0x0254) {
            return true;
        }
        const isIpv4Mapped = v6[0] === 0 &&
            v6[1] === 0 &&
            v6[2] === 0 &&
            v6[3] === 0 &&
            v6[4] === 0 &&
            v6[5] === 0xffff;
        const isNat64 = v6[0] === 0x0064 &&
            v6[1] === 0xff9b &&
            v6[2] === 0 &&
            v6[3] === 0 &&
            v6[4] === 0 &&
            v6[5] === 0;
        if (isIpv4Mapped || isNat64) {
            return isCloudMetadataIpv4((v6[6] >> 8) & 0xff, v6[6] & 0xff, (v6[7] >> 8) & 0xff, v6[7] & 0xff);
        }
    }
    return false;
}
export function isLoopbackHost(hostname) {
    const host = stripHost(hostname);
    if (host === "localhost" || host.endsWith(".localhost"))
        return true;
    const v4 = parseIpv4(host);
    if (v4)
        return v4[0] === 127;
    const v6 = parseIpv6(host);
    if (v6) {
        return (v6[0] === 0 &&
            v6[1] === 0 &&
            v6[2] === 0 &&
            v6[3] === 0 &&
            v6[4] === 0 &&
            v6[5] === 0 &&
            v6[6] === 0 &&
            v6[7] === 1);
    }
    return false;
}
export function isPublicIp(ip) {
    return classifyIp(ip) === "public";
}
export function isLanOrLoopbackIp(ip) {
    return classifyIp(ip) === "lan";
}
export function isAllowedIp(ip, policy) {
    const kind = classifyIp(ip);
    if (policy === "public-only")
        return kind === "public";
    if (policy === "allow-lan")
        return kind === "public" || kind === "lan";
    return false;
}
export function assertPublicHttpsLiteral(value, label = "URL") {
    let url;
    try {
        url = value instanceof URL ? value : new URL(String(value));
    }
    catch {
        throw new HttpError(400, `${label} is invalid`);
    }
    check(url.protocol === "https:", 400, `${label} must use https for dynamic OAuth registration`);
    const host = stripHost(url.hostname);
    check(!isMetadataHostname(host) && !isLoopbackHost(host), 400, `${label} must use a public HTTPS host`);
    if (isIP(host)) {
        check(isPublicIp(host), 400, `${label} must use a public HTTPS host`);
    }
}
function assertValidPolicy(policy) {
    check(policy === "public-only" || policy === "allow-lan", 500, "网络策略配置无效");
}
function normalizeResolved(entries) {
    const list = Array.isArray(entries) ? entries : entries ? [entries] : [];
    const out = [];
    for (const item of list) {
        const address = typeof item === "string" ? item : item?.address;
        if (typeof address !== "string")
            continue;
        const clean = stripHost(address).split("%")[0];
        const family = typeof item === "object" && (item.family === 4 || item.family === 6)
            ? item.family
            : isIP(clean);
        if (family === 4 || family === 6)
            out.push({ address: clean, family });
    }
    return out;
}
async function resolveHostAddresses(hostname, resolveDns = dnsLookup, { timeoutMs = 15_000, signal } = {}) {
    const clean = stripHost(hostname);
    check(clean && !isMetadataHostname(clean), 502, "禁止访问云元数据地址");
    const literalFamily = isIP(clean);
    if (literalFamily)
        return [{ address: clean, family: literalFamily }];
    let raw;
    const effectiveSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
    if (effectiveSignal.aborted) {
        throw new HttpError(502, "远端服务域名解析超时");
    }
    let onAbort;
    try {
        raw = await new Promise((resolve, reject) => {
            onAbort = () => reject(new HttpError(502, "远端服务域名解析超时"));
            effectiveSignal.addEventListener("abort", onAbort, { once: true });
            Promise.resolve(resolveDns(clean, { all: true })).then(resolve, reject);
        });
    }
    catch (error) {
        if (error instanceof HttpError)
            throw error;
        throw new HttpError(502, "无法解析远端服务域名");
    }
    finally {
        if (onAbort)
            effectiveSignal.removeEventListener("abort", onAbort);
    }
    const addresses = normalizeResolved(raw);
    check(addresses.length > 0, 502, "无法解析远端服务域名");
    return addresses;
}
function parsePolicyUrl(value, { policy, label = "地址", allowQuery = false, allowHttp = false }) {
    assertValidPolicy(policy);
    let url;
    try {
        url = value instanceof URL ? new URL(value.href) : new URL(String(value).trim());
    }
    catch {
        throw new HttpError(502, `${label}格式无效`);
    }
    const allowedProtocols = policy === "public-only" && !allowHttp ? ["https:"] : ["http:", "https:"];
    check(allowedProtocols.includes(url.protocol), 502, policy === "public-only" && !allowHttp
        ? `${label}必须使用 HTTPS 协议`
        : `${label}必须使用 HTTP(S) 协议`);
    check(!url.username && !url.password && !url.hash && (allowQuery || !url.search), 502, `${label}不可包含凭证、锚点或非法参数`);
    const host = stripHost(url.hostname);
    check(host && !isMetadataHostname(host), 502, `${label}禁止指向云元数据地址`);
    return url;
}
/** Validates URL syntax, policy protocol, and (unless skipDns) DNS resolution against policy. */
export async function assertUrlAllowed(value, { policy = "public-only", resolveDns = dnsLookup, label = "地址", allowQuery = false, allowHttp = false, skipDns = false, } = {}) {
    const url = parsePolicyUrl(value, { policy, label, allowQuery, allowHttp });
    const host = stripHost(url.hostname);
    const literalFamily = isIP(host);
    if (literalFamily) {
        check(isAllowedIp(host, policy), 502, `${label}指向不允许访问的网络地址`);
        return url;
    }
    if (skipDns) {
        if (policy === "public-only") {
            check(!isLoopbackHost(host), 502, `${label}指向不允许访问的网络地址`);
        }
        return url;
    }
    const addresses = await resolveHostAddresses(host, resolveDns);
    check(addresses.every((item) => isAllowedIp(item.address, policy)), 502, `${label}解析到了不允许访问的网络地址`);
    return url;
}
/** Determines the effective network policy for a remote MCP URL. */
export async function resolvePolicyForMcpUrl(mcpUrl, { forcePublicOnly = false, resolveDns = dnsLookup, skipDns = false } = {}) {
    if (forcePublicOnly)
        return "public-only";
    let url;
    try {
        url = mcpUrl instanceof URL ? mcpUrl : new URL(String(mcpUrl).trim());
    }
    catch {
        throw new HttpError(400, "服务地址格式无效");
    }
    const host = stripHost(url.hostname);
    check(host && !isMetadataHostname(host), 502, "禁止访问云元数据地址");
    const literalFamily = isIP(host);
    if (literalFamily) {
        check(isAllowedIp(host, "allow-lan"), 502, "服务地址指向不允许访问的网络地址");
        return isPublicIp(host) ? "public-only" : "allow-lan";
    }
    if (skipDns) {
        return isLoopbackHost(host) ? "allow-lan" : "public-only";
    }
    const addresses = await resolveHostAddresses(host, resolveDns);
    check(addresses.every((item) => isAllowedIp(item.address, "allow-lan")), 502, "服务地址解析到了不允许访问的网络地址");
    // Only relax metadata fetches to allow-lan when every resolved address of the
    // admin-entered MCP host is strictly LAN/loopback; mixed public+LAN stays public-only.
    return addresses.every((item) => isLanOrLoopbackIp(item.address))
        ? "allow-lan"
        : "public-only";
}
/**
 * Returns a Node net/http lookup callback that validates every resolved address at
 * socket connect time against `policy`, eliminating TOCTOU DNS rebinding.
 */
export function createSafeLookup(policy, resolveDns = dnsLookup, { timeoutMs = 15_000, signal } = {}) {
    assertValidPolicy(policy);
    function lookup(hostname, options, callback) {
        const opts = typeof options === "function" ? {} : options ?? {};
        // Both overloads supply a callback. Node omits the address on failure.
        const done = (typeof options === "function" ? options : callback);
        resolveHostAddresses(hostname, resolveDns, { timeoutMs, signal })
            .then((addresses) => {
            if (!addresses.every((item) => isAllowedIp(item.address, policy))) {
                throw new HttpError(502, "远端服务域名解析到了不允许访问的网络地址");
            }
            const filtered = opts.family === 4 || opts.family === 6
                ? addresses.filter((item) => item.family === opts.family)
                : addresses;
            if (!filtered.length) {
                throw new HttpError(502, "远端服务无可用网络地址");
            }
            if (opts.all)
                done(null, filtered);
            else
                done(null, filtered[0].address, filtered[0].family);
        })
            .catch((error) => done(error));
    }
    return lookup;
}
function normalizeRequestHeaders(inputHeaders) {
    const out = {};
    if (!inputHeaders)
        return out;
    if (inputHeaders instanceof Headers) {
        for (const [k, v] of inputHeaders.entries())
            out[k.toLowerCase()] = v;
        return out;
    }
    if (Array.isArray(inputHeaders)) {
        for (const [k, v] of inputHeaders)
            out[String(k).toLowerCase()] = String(v);
        return out;
    }
    for (const [k, v] of Object.entries(inputHeaders)) {
        if (v !== undefined)
            out[k.toLowerCase()] = String(v);
    }
    return out;
}
function encodeRequestBody(body, headers) {
    if (body === undefined || body === null)
        return null;
    if (body instanceof URLSearchParams) {
        if (!headers["content-type"]) {
            headers["content-type"] = "application/x-www-form-urlencoded;charset=UTF-8";
        }
        return Buffer.from(body.toString(), "utf8");
    }
    if (typeof body === "string")
        return Buffer.from(body, "utf8");
    if (Buffer.isBuffer(body))
        return body;
    if (body instanceof Uint8Array) {
        return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    }
    if (body instanceof ArrayBuffer)
        return Buffer.from(body);
    throw new HttpError(500, "不支持的请求体类型");
}
function buildWebResponse(url, res, req, { maxBytes, signal }) {
    const status = res.statusCode ?? 502;
    // The reason phrase is never used and undici rejects some bytes a server may send there.
    const statusText = "";
    const headers = new Headers();
    for (const [key, value] of Object.entries(res.headers)) {
        if (value === undefined)
            continue;
        if (Array.isArray(value)) {
            for (const item of value)
                headers.append(key, String(item));
        }
        else {
            headers.set(key, String(value));
        }
    }
    if (NULL_BODY_STATUSES.has(status)) {
        res.resume();
        const response = new Response(null, { status, statusText, headers });
        Object.defineProperty(response, "url", { value: url.href });
        return response;
    }
    let total = 0;
    let finished = false;
    let onAbort = null;
    const cleanup = () => {
        if (onAbort && signal) {
            signal.removeEventListener("abort", onAbort);
            onAbort = null;
        }
    };
    const body = new ReadableStream({
        start(controller) {
            onAbort = () => {
                if (finished)
                    return;
                finished = true;
                cleanup();
                res.destroy();
                req.destroy();
                controller.error(new HttpError(502, "远端服务请求超时"));
            };
            if (signal) {
                if (signal.aborted) {
                    onAbort();
                    return;
                }
                signal.addEventListener("abort", onAbort, { once: true });
            }
            res.on("data", (chunk) => {
                if (finished)
                    return;
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                total += buf.length;
                if (total > maxBytes) {
                    finished = true;
                    cleanup();
                    res.destroy();
                    req.destroy();
                    controller.error(new HttpError(502, "远端服务响应过大"));
                    return;
                }
                controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
                if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                    res.pause();
                }
            });
            res.once("end", () => {
                if (finished)
                    return;
                finished = true;
                cleanup();
                controller.close();
            });
            res.once("error", (error) => {
                if (finished)
                    return;
                finished = true;
                cleanup();
                controller.error(error instanceof HttpError
                    ? error
                    : new HttpError(502, "远端服务连接中断"));
            });
            res.once("close", () => {
                if (finished)
                    return;
                finished = true;
                cleanup();
                if (!res.complete) {
                    controller.error(new HttpError(502, "远端服务连接中断"));
                }
                else {
                    controller.close();
                }
            });
        },
        pull() {
            if (!finished)
                res.resume();
        },
        cancel() {
            finished = true;
            cleanup();
            res.destroy();
            req.destroy();
        },
    });
    const response = new Response(body, { status, statusText, headers });
    Object.defineProperty(response, "url", { value: url.href });
    return response;
}
/**
 * Fetch-compatible HTTP(S) client built on node:http/https with connection-time
 * DNS rebinding checks, strict redirect rejection, timeout, and response byte caps.
 */
export function createSafeFetch({ policy = "public-only", resolveDns = dnsLookup, timeoutMs = 15_000, maxBytes = 256 * 1024, allowHttp = false, } = {}) {
    assertValidPolicy(policy);
    return async function safeFetch(input, init = {}) {
        const rawUrl = typeof input === "string" || input instanceof URL
            ? input
            : input?.url;
        const url = parsePolicyUrl(rawUrl, {
            policy,
            label: "远端服务地址",
            allowQuery: true,
            allowHttp,
        });
        const host = stripHost(url.hostname);
        if (isIP(host)) {
            check(isAllowedIp(host, policy), 502, "远端服务指向不允许访问的网络地址");
        }
        const method = (init.method ??
            (typeof input === "object" && input && "method" in input ? input.method : "GET")).toUpperCase();
        const headers = normalizeRequestHeaders(init.headers ??
            (typeof input === "object" && input && "headers" in input ? input.headers : undefined));
        const bodyBuffer = encodeRequestBody(init.body, headers);
        if (bodyBuffer !== null && headers["content-length"] === undefined) {
            headers["content-length"] = String(bodyBuffer.length);
        }
        if (headers.connection === undefined) {
            headers.connection = "close";
        }
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const signal = init.signal
            ? AbortSignal.any([init.signal, timeoutSignal])
            : timeoutSignal;
        const safeLookup = createSafeLookup(policy, resolveDns, {
            timeoutMs,
            signal,
        });
        const transport = url.protocol === "https:" ? https : http;
        return await new Promise((resolve, reject) => {
            let settled = false;
            const fail = (error) => {
                if (settled)
                    return;
                settled = true;
                reject(error);
            };
            const req = transport.request(url, {
                method,
                headers,
                agent: false,
                lookup: safeLookup,
                signal,
            }, (res) => {
                const status = res.statusCode ?? 502;
                if (REDIRECT_STATUSES.has(status)) {
                    res.destroy();
                    req.destroy();
                    fail(redirectRejected(status));
                    return;
                }
                // new Response() only takes 200-599; anything else (101, 600+) would throw inside this
                // http callback and take the whole Host process down.
                if (!(status >= 200 && status <= 599)) {
                    res.destroy();
                    req.destroy();
                    fail(new HttpError(502, `远端服务返回了无效的 HTTP 状态 ${status}`));
                    return;
                }
                const declaredLength = Number(res.headers["content-length"]);
                if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
                    res.destroy();
                    req.destroy();
                    fail(new HttpError(502, "远端服务响应过大"));
                    return;
                }
                let response;
                try {
                    response = buildWebResponse(url, res, req, { maxBytes, signal });
                }
                catch {
                    res.destroy();
                    req.destroy();
                    fail(new HttpError(502, "远端服务的响应格式无效"));
                    return;
                }
                settled = true;
                resolve(response);
            });
            req.once("error", (error) => {
                if (error instanceof HttpError) {
                    fail(error);
                    return;
                }
                if (signal.aborted) {
                    fail(new HttpError(502, "远端服务连接超时"));
                    return;
                }
                fail(new HttpError(502, "远端服务连接失败或超时"));
            });
            if (bodyBuffer !== null)
                req.write(bodyBuffer);
            req.end();
        });
    };
}
