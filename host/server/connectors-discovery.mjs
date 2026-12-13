import { discoverOAuthServerInfo, extractWWWAuthenticateParams, registerClient, selectClientAuthMethod, } from "@modelcontextprotocol/sdk/client/auth.js";
import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import { check, HttpError } from "./security.mjs";
import { connectorUrl } from "./connectors-store.mjs";
import { assertUrlAllowed, createSafeFetch, isLoopbackHost, isMetadataHostname, redirectRejected, resolvePolicyForMcpUrl, } from "./connectors-net.mjs";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SCOPE_TOKEN_RE = /^[\x21\x23-\x5B\x5D-\x7E]{1,200}$/;
const MCP_PROBE_PROTOCOL_VERSION = "2025-06-18";
function parseScopeList(value) {
    const raw = typeof value === "string"
        ? value.trim().split(/\s+/).filter(Boolean)
        : Array.isArray(value)
            ? value
            : [];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
        if (typeof item !== "string")
            continue;
        const token = item.trim();
        if (!token || seen.has(token) || !SCOPE_TOKEN_RE.test(token))
            continue;
        seen.add(token);
        out.push(token);
        if (out.length >= 50)
            break;
    }
    return out;
}
function buildGuardedFetch({ policy, resolveDns, fetchFn, timeoutMs = 15_000, maxBytes = 256 * 1024, allowHttp = false, }) {
    if (!fetchFn) {
        return createSafeFetch({
            policy,
            resolveDns,
            timeoutMs,
            maxBytes,
            allowHttp,
        });
    }
    const skipDns = !resolveDns;
    return async (input, init = {}) => {
        const rawUrl = typeof input === "string" || input instanceof URL
            ? input
            : input?.url;
        await assertUrlAllowed(rawUrl, {
            policy,
            resolveDns,
            label: "远端服务地址",
            allowQuery: true,
            allowHttp,
            skipDns,
        });
        const res = await fetchFn(input, { ...init, redirect: "manual" });
        if (REDIRECT_STATUSES.has(res.status)) {
            await res.body?.cancel?.().catch(() => { });
            throw redirectRejected(res.status);
        }
        return res;
    };
}
export async function validateMetadataUrl(value, { policy = "public-only", resolveDns, label = "OAuth 元数据地址", allowQuery = false, skipDns = false } = {}) {
    return assertUrlAllowed(value, {
        policy,
        resolveDns,
        label,
        allowQuery,
        allowHttp: false,
        skipDns,
    });
}
function validateResourceIdentifier(value, mcpUrl) {
    check(typeof value === "string" && value.trim().length > 0 && value.length <= 2048, 502, "Protected Resource Metadata 的 resource 格式无效");
    const trimmed = value.trim();
    let parsedResource;
    try {
        parsedResource = new URL(trimmed);
    }
    catch {
        throw new HttpError(502, "Protected Resource Metadata 的 resource 格式无效");
    }
    check(["http:", "https:"].includes(parsedResource.protocol) &&
        !parsedResource.username &&
        !parsedResource.password &&
        !parsedResource.search &&
        !parsedResource.hash &&
        !isMetadataHostname(parsedResource.hostname), 502, "Protected Resource Metadata 的 resource 格式无效");
    const parsedMcp = new URL(mcpUrl);
    // Same rule as the MCP SDK (checkResourceAllowed): the resource must be the MCP URL itself
    // or a same-origin path prefix of it. Some providers (Slack) publish the bare origin as the
    // resource for https://host/mcp; a different origin is never accepted.
    const exactMatch = trimmed === mcpUrl ||
        (parsedMcp.pathname === "/" &&
            (trimmed === parsedMcp.origin || trimmed === parsedMcp.href));
    check(exactMatch ||
        checkResourceAllowed({ requestedResource: parsedMcp, configuredResource: parsedResource }), 502, "Protected Resource Metadata 的 resource 与目标服务地址不匹配");
    return trimmed;
}
// RFC 8414 §3.3: the issuer must equal the identifier the well-known URL was built from.
// For a root issuer "https://as.example" and "https://as.example/" build the same URL, so
// only that trailing slash is tolerated; any other difference is rejected.
const ROOT_ISSUER = /^https?:\/\/[^/?#@]+\/?$/;
function sameIssuer(issuer, expected) {
    if (issuer === expected)
        return true;
    if (!ROOT_ISSUER.test(issuer) || !ROOT_ISSUER.test(expected))
        return false;
    return issuer === `${expected}/` || expected === `${issuer}/`;
}
function isProtectedResourceMetadataRequest(rawUrl, resourceMetadataUrl) {
    try {
        const parsed = new URL(typeof rawUrl === "string" || rawUrl instanceof URL ? rawUrl : rawUrl?.url);
        if (resourceMetadataUrl && parsed.href === new URL(resourceMetadataUrl).href) {
            return true;
        }
        return parsed.pathname.includes("/.well-known/oauth-protected-resource");
    }
    catch {
        return false;
    }
}
function isExplicitMetadataRequest(rawUrl, resourceMetadataUrl) {
    if (!resourceMetadataUrl)
        return false;
    try {
        const parsed = new URL(typeof rawUrl === "string" || rawUrl instanceof URL ? rawUrl : rawUrl?.url);
        return parsed.href === new URL(resourceMetadataUrl).href;
    }
    catch {
        return false;
    }
}
function isAuthServerMetadataRequest(rawUrl) {
    try {
        const parsed = new URL(typeof rawUrl === "string" || rawUrl instanceof URL ? rawUrl : rawUrl?.url);
        return (parsed.pathname.includes("/.well-known/oauth-authorization-server") ||
            parsed.pathname.includes("/.well-known/openid-configuration"));
    }
    catch {
        return false;
    }
}
/**
 * Discovers RFC 9728 Protected Resource Metadata and RFC 8414 / OIDC Authorization
 * Server Metadata for a remote MCP server, enforcing network policy, exact issuer
 * and resource validation, PKCE S256 support, and redirect rejection.
 */
export async function discoverRemoteMcpOAuth(mcpUrl, { policy = "public-only", resourceMetadataUrl, scopeHint, fetchFn, resolveDns } = {}) {
    const skipDns = Boolean(fetchFn && !resolveDns);
    if (resourceMetadataUrl) {
        await assertUrlAllowed(resourceMetadataUrl, {
            policy,
            resolveDns,
            label: "Protected Resource Metadata 地址",
            allowQuery: true,
            allowHttp: false,
            skipDns,
        });
    }
    const baseFetch = buildGuardedFetch({
        policy,
        resolveDns,
        fetchFn,
        timeoutMs: 15_000,
        maxBytes: 256 * 1024,
        allowHttp: false,
    });
    // discoverOAuthServerInfo swallows errors thrown inside discoverOAuthProtectedResourceMetadata,
    // and OpenIdProviderDiscoveryMetadataSchema strips authorization_response_iss_parameter_supported.
    // Capture security errors, PRM 200 responses, and raw AS metadata flags here.
    let securityError = null;
    let prmReturnedOk = false;
    let rawIssuerSupported = false;
    const wrappedFetch = async (input, init) => {
        try {
            const response = await baseFetch(input, init);
            if (response.ok) {
                if (isProtectedResourceMetadataRequest(input, resourceMetadataUrl)) {
                    prmReturnedOk = true;
                }
                else if (isAuthServerMetadataRequest(input)) {
                    try {
                        const parsed = await response.clone().json();
                        if (parsed && typeof parsed === "object") {
                            rawIssuerSupported = "authorization_response_iss_parameter_supported" in parsed &&
                                parsed.authorization_response_iss_parameter_supported === true;
                        }
                    }
                    catch {
                        // Let SDK JSON parsing reject malformed payloads.
                    }
                }
            }
            return response;
        }
        catch (error) {
            // The SDK tries several well-known candidates and moves on from any 4xx "or a redirect
            // that was not followed". Hand it the bare status for those guesses (still never followed);
            // a resource_metadata URL the server named explicitly must not redirect.
            if (error && typeof error === "object" && "redirectStatus" in error &&
                typeof error.redirectStatus === "number" && error.redirectStatus && !isExplicitMetadataRequest(input, resourceMetadataUrl) &&
                (isProtectedResourceMetadataRequest(input, resourceMetadataUrl) || isAuthServerMetadataRequest(input))) {
                return new Response(null, { status: error.redirectStatus });
            }
            if (error instanceof HttpError && !securityError) {
                securityError = error;
            }
            throw error;
        }
    };
    let info;
    try {
        info = await discoverOAuthServerInfo(mcpUrl, {
            resourceMetadataUrl,
            fetchFn: wrappedFetch,
        });
    }
    catch (error) {
        if (securityError)
            throw securityError;
        if (error instanceof HttpError)
            throw error;
        throw new HttpError(502, "远端服务返回的 OAuth 元数据无效");
    }
    if (securityError)
        throw securityError;
    const { resourceMetadata, authorizationServerMetadata: asMetadata } = info ?? {};
    if (prmReturnedOk && !resourceMetadata) {
        throw new HttpError(502, "远端服务返回的 Protected Resource Metadata 无效");
    }
    let resource;
    let prmAuthServer;
    if (resourceMetadata) {
        resource = validateResourceIdentifier(resourceMetadata.resource, mcpUrl);
        if (Array.isArray(resourceMetadata.authorization_servers) &&
            resourceMetadata.authorization_servers.length > 0) {
            prmAuthServer = resourceMetadata.authorization_servers[0];
            await validateMetadataUrl(prmAuthServer, {
                policy,
                resolveDns,
                label: "授权服务地址",
                allowQuery: false,
                skipDns,
            });
        }
    }
    // A resource that names its authorization server is an OAuth resource even when that
    // server's metadata cannot be found; do not report it as a plain Bearer service.
    check(asMetadata || !prmAuthServer, 502, "未能获取授权服务的 OAuth 元数据");
    if (!asMetadata)
        return null;
    check(typeof asMetadata.issuer === "string" && asMetadata.issuer.trim().length > 0, 502, "授权服务元数据缺少有效的 issuer");
    if (prmAuthServer) {
        check(sameIssuer(asMetadata.issuer, prmAuthServer), 502, "授权服务元数据中的 issuer 与发现地址不匹配");
    }
    else {
        const origin = new URL(mcpUrl).origin;
        check(sameIssuer(asMetadata.issuer, origin), 502, "授权服务元数据中的 issuer 与目标服务不匹配");
    }
    check(Array.isArray(asMetadata.response_types_supported) &&
        asMetadata.response_types_supported.includes("code"), 502, "授权服务不支持 authorization_code 模式");
    check(Array.isArray(asMetadata.code_challenge_methods_supported) &&
        asMetadata.code_challenge_methods_supported.includes("S256"), 502, "授权服务不支持 PKCE S256");
    await assertUrlAllowed(asMetadata.authorization_endpoint, {
        policy,
        resolveDns,
        label: "授权地址",
        allowQuery: false,
        allowHttp: false,
        skipDns,
    });
    await validateMetadataUrl(asMetadata.token_endpoint, {
        policy,
        resolveDns,
        label: "Token 地址",
        allowQuery: false,
        skipDns,
    });
    if (asMetadata.registration_endpoint) {
        await validateMetadataUrl(asMetadata.registration_endpoint, {
            policy,
            resolveDns,
            label: "动态注册地址",
            allowQuery: false,
            skipDns,
        });
    }
    const hintScopes = parseScopeList(scopeHint);
    const prmScopes = parseScopeList(resourceMetadata?.scopes_supported);
    const scopes = hintScopes.length ? hintScopes : prmScopes;
    // RFC 9207: only record issuer when the server explicitly advertises iss parameter support.
    // Check the raw metadata as well because SDK's OpenIdProviderDiscoveryMetadataSchema strips this field.
    const issSupported = ("authorization_response_iss_parameter_supported" in asMetadata &&
        asMetadata.authorization_response_iss_parameter_supported === true) || rawIssuerSupported;
    const issuer = issSupported ? asMetadata.issuer : undefined;
    return {
        authorizationServer: asMetadata.issuer,
        authorizationUrl: asMetadata.authorization_endpoint,
        tokenUrl: asMetadata.token_endpoint,
        registrationEndpoint: asMetadata.registration_endpoint ?? null,
        supportsDcr: Boolean(asMetadata.registration_endpoint),
        tokenEndpointAuthMethods: Array.isArray(asMetadata.token_endpoint_auth_methods_supported)
            ? asMetadata.token_endpoint_auth_methods_supported
            : [],
        issuer,
        resource,
        scopes,
        metadata: asMetadata,
    };
}
async function sendMcpProbeRequest(url, transport, guardedFetch) {
    if (transport === "sse") {
        return guardedFetch(url, {
            method: "GET",
            headers: {
                accept: "text/event-stream",
            },
        });
    }
    return guardedFetch(url, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": MCP_PROBE_PROTOCOL_VERSION,
        },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
                protocolVersion: MCP_PROBE_PROTOCOL_VERSION,
                capabilities: {},
                clientInfo: { name: "grokbot-selfhost", version: "1.0.0" },
            },
        }),
    });
}
async function requestMcpProbe(mcpUrl, { transport = "streamable-http", policy = "public-only", allowHttp = false, resolveDns, fetchFn } = {}) {
    const guardedFetch = buildGuardedFetch({
        policy,
        resolveDns,
        fetchFn,
        timeoutMs: 15_000,
        maxBytes: 256 * 1024,
        allowHttp,
    });
    let res;
    try {
        res = await sendMcpProbeRequest(mcpUrl, transport, guardedFetch);
    }
    catch (error) {
        if (error instanceof HttpError)
            throw error;
        throw new HttpError(502, "远端服务连接失败或超时");
    }
    const status = res.status;
    if (status === 404 || status === 410) {
        await res.body?.cancel?.().catch(() => { });
        throw new HttpError(400, `远端服务返回 HTTP ${status}：这个地址可能已经换了，请去服务商文档确认一下`);
    }
    return { status, res };
}
/**
 * Lightweight MCP probe used before OAuth discovery during DCR begin() to obtain
 * WWW-Authenticate resource_metadata / scope hints without modifying any state.
 */
export async function probeMcpForWwwAuth(mcpUrl, options = {}) {
    const { status, res } = await requestMcpProbe(mcpUrl, options);
    const wwwAuth = status === 401 ? extractWWWAuthenticateParams(res) : {};
    await res.body?.cancel?.().catch(() => { });
    return wwwAuth;
}
/**
 * Probes an admin-entered remote MCP endpoint to detect auth mode (`none`, `bearer`,
 * or `oauth2` with discovered endpoints and DCR availability). Never runs DCR or writes state.
 */
export async function probeRemoteMcp({ url, transport = "streamable-http", resolveDns, fetchFn, } = {}) {
    check(["streamable-http", "sse"].includes(transport), 400, "传输类型无效");
    const normalizedUrl = connectorUrl(url, "服务地址");
    const skipDns = Boolean(fetchFn && !resolveDns);
    const policy = await resolvePolicyForMcpUrl(normalizedUrl, {
        forcePublicOnly: false,
        resolveDns,
        skipDns,
    });
    // Keep admin-entered MCP URL http/https compatibility while still enforcing policy IPs.
    const { status, res } = await requestMcpProbe(normalizedUrl, {
        transport,
        policy,
        allowHttp: true,
        resolveDns,
        fetchFn,
    });
    if (status >= 200 && status < 300) {
        await res.body?.cancel?.().catch(() => { });
        return {
            url: normalizedUrl,
            transport,
            auth: { type: "none" },
            supportsDcr: false,
        };
    }
    if (status === 401) {
        const wwwAuth = extractWWWAuthenticateParams(res);
        await res.body?.cancel?.().catch(() => { });
        const discovery = await discoverRemoteMcpOAuth(normalizedUrl, {
            policy,
            resourceMetadataUrl: wwwAuth.resourceMetadataUrl,
            scopeHint: wwwAuth.scope,
            resolveDns,
            fetchFn,
        });
        if (discovery) {
            return {
                url: normalizedUrl,
                transport,
                auth: {
                    type: "oauth2",
                    authorizationUrl: discovery.authorizationUrl,
                    tokenUrl: discovery.tokenUrl,
                    scopes: discovery.scopes,
                    ...(discovery.resource ? { resource: discovery.resource } : {}),
                    ...(discovery.issuer ? { issuer: discovery.issuer } : {}),
                },
                supportsDcr: discovery.supportsDcr,
            };
        }
        return {
            url: normalizedUrl,
            transport,
            auth: { type: "bearer" },
            supportsDcr: false,
        };
    }
    await res.body?.cancel?.().catch(() => { });
    throw new HttpError(502, `远端服务返回 HTTP ${status}`);
}
function isNonLoopbackHttpRedirect(redirectUri) {
    try {
        const parsed = new URL(redirectUri);
        return parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname);
    }
    catch {
        return false;
    }
}
/**
 * Registers a dynamic OAuth client (RFC 7591) for a specific authorization server and redirect URI.
 */
export async function registerDynamicClient(options) {
    check(options?.discovery?.supportsDcr && options.discovery.registrationEndpoint, 400, "此服务不支持 OAuth 动态客户端注册，请手动填写 Client ID");
    const { discovery, redirectUri, clientName = "ProkBot Plus", fetchFn, policy = "public-only", resolveDns } = options;
    const supported = Array.isArray(discovery.tokenEndpointAuthMethods)
        ? discovery.tokenEndpointAuthMethods
        : [];
    const preferredMethod = supported.length === 0 || supported.includes("none")
        ? "none"
        : supported.includes("client_secret_basic")
            ? "client_secret_basic"
            : "client_secret_post";
    const guardedFetch = buildGuardedFetch({
        policy,
        resolveDns,
        fetchFn,
        timeoutMs: 15_000,
        maxBytes: 256 * 1024,
        allowHttp: false,
    });
    const registerWithMethod = (method) => registerClient(discovery.authorizationServer, {
        metadata: discovery.metadata,
        clientMetadata: {
            client_name: clientName,
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: method,
        },
        fetchFn: guardedFetch,
    });
    let registered;
    try {
        registered = await registerWithMethod(preferredMethod);
    }
    catch (error) {
        if (error instanceof HttpError)
            throw error;
        // RFC 8414 §2 defaults omitted token_endpoint_auth_methods_supported to client_secret_basic.
        // If our preferred "none" is rejected when the server omitted supported methods, retry with basic.
        if (supported.length === 0 && preferredMethod === "none" && !isNonLoopbackHttpRedirect(redirectUri)) {
            try {
                registered = await registerWithMethod("client_secret_basic");
            }
            catch (retryError) {
                if (retryError instanceof HttpError)
                    throw retryError;
                throw new HttpError(502, "OAuth 动态客户端注册失败，请检查远端服务配置或手动填写 Client ID");
            }
        }
        else if (isNonLoopbackHttpRedirect(redirectUri)) {
            throw new HttpError(502, "OAuth 动态客户端注册失败：多数 OAuth 服务会拒绝非 HTTPS 且非本机回环的回调地址（redirect_uri）。请为 Host 配置 HTTPS 的 GROKBOT_PUBLIC_URL，或通过 localhost / 127.0.0.1 访问后重试");
        }
        else {
            throw new HttpError(502, "OAuth 动态客户端注册失败，请检查远端服务配置或手动填写 Client ID");
        }
    }
    check(typeof registered?.client_id === "string" &&
        registered.client_id.length > 0 &&
        registered.client_id.length <= 512 &&
        !/[\0\r\n]/.test(registered.client_id), 502, "动态客户端注册返回的 Client ID 无效");
    check(registered.client_secret === undefined ||
        (typeof registered.client_secret === "string" &&
            registered.client_secret.length > 0 &&
            registered.client_secret.length <= 8192 &&
            !/[\0\r\n]/.test(registered.client_secret)), 502, "动态客户端注册返回的 Client Secret 无效");
    const tokenEndpointAuthMethod = selectClientAuthMethod(registered, supported);
    const rawExpires = registered.client_secret_expires_at;
    const expiresAt = typeof rawExpires === "number" && Number.isFinite(rawExpires) && rawExpires > 0
        ? rawExpires * 1000
        : null;
    return {
        clientId: registered.client_id,
        clientSecret: registered.client_secret,
        tokenEndpointAuthMethod,
        expiresAt,
    };
}
