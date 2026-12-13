import { randomBytes, createHash } from "node:crypto";
import { check, HttpError } from "./security.mjs";
import {
  type Policy,
  type ResolveDns,
  assertUrlAllowed,
  createSafeFetch,
  resolvePolicyForMcpUrl,
} from "./connectors-net.mjs";
import {
  discoverRemoteMcpOAuth,
  probeMcpForWwwAuth,
  registerDynamicClient,
} from "./connectors-discovery.mjs";

import type { AuthorizationDetails, ConnectorRow, ConnectorStore, Credential, Registration } from "./connectors-store.mjs";

type Actor = AuthorizationDetails["actor"];
export type OAuthOptions = {
  fetcher?: typeof fetch;
  actorActive?: (actor: Actor) => boolean | Promise<boolean>;
  changed?: (id: string) => void | Promise<void>;
  resolveDns?: ResolveDns;
  discoveryFetch?: typeof fetch;
};

type DcrMeta = Pick<Registration, "authorizationServer" | "tokenEndpointAuthMethod"> & { policy?: Policy };
type DcrContext = DcrMeta & {
  dcr: true;
  tokenUrl: string;
  resource?: string;
  clientId: string;
  redirectUri: string;
};
// The state and refreshed credential writers persist the registration fields together.
function hasDcr(source: Pick<Credential, "dcr">): source is DcrContext {
  return Boolean(source.dcr);
}

type Grant =
  | { grant_type: "authorization_code"; code: string; redirect_uri: string; code_verifier: string }
  | { grant_type: "refresh_token"; refresh_token: string };

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const digest = (value: string) =>
  createHash("sha256").update(value).digest("base64url");
const tokenString = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 16384 &&
  !/[\r\n\0]/.test(value);

function pickDcrContext(source: DcrContext): DcrContext {
  return {
    dcr: true,
    tokenUrl: source.tokenUrl,
    ...(source.resource ? { resource: source.resource } : {}),
    clientId: source.clientId,
    authorizationServer: source.authorizationServer,
    redirectUri: source.redirectUri,
    tokenEndpointAuthMethod: source.tokenEndpointAuthMethod,
    policy: source.policy,
  };
}

export class ConnectorOAuth {
  declare readonly store: ConnectorStore;
  declare readonly fetch: typeof fetch;
  declare readonly actorActive: NonNullable<OAuthOptions["actorActive"]>;
  declare readonly changed: NonNullable<OAuthOptions["changed"]>;
  declare readonly resolveDns: OAuthOptions["resolveDns"];
  declare readonly discoveryFetch: OAuthOptions["discoveryFetch"];
  declare readonly refreshes: Map<string, Promise<Credential>>;
  declare readonly registrationsInFlight: Map<string, Promise<Registration>>;

  constructor(
    store: ConnectorStore,
    {
      fetcher = fetch,
      actorActive = () => true,
      changed = () => {},
      resolveDns,
      discoveryFetch,
    }: OAuthOptions = {},
  ) {
    this.store = store;
    this.fetch = fetcher;
    this.actorActive = actorActive;
    this.changed = changed;
    this.resolveDns = resolveDns;
    this.discoveryFetch = discoveryFetch;
    this.refreshes = new Map();
    this.registrationsInFlight = new Map();
  }
  registrationSecret(runtime: DcrContext | null) {
    if (!runtime?.dcr) return null;
    return this.store.unsealRegistrationSecret(
      runtime.authorizationServer,
      runtime.redirectUri,
      runtime.clientId,
    );
  }
  async begin(id: string, origin: string, actor: Actor, returnTo = "client") {
    const row = this.store.find(id);
    check(
      row.enabled && row.auth.type === "oauth2",
      400,
      "此连接器未配置 OAuth",
    );
    check(
      actor && ["admin", "client"].includes(returnTo),
      400,
      "授权上下文无效",
    );
    check(
      row.auth.clientId !== "unconfigured",
      400,
      "请先配置应用的 OAuth Client ID",
    );
    const redirectUri = new URL("/connectors/oauth/callback", origin).href;

    let authorizationUrl = row.auth.authorizationUrl;
    let tokenUrl = row.auth.tokenUrl;
    let clientId = row.auth.clientId;
    let scopes = row.auth.scopes;
    let resource = row.auth.resource;
    let issuer = row.auth.issuer;
    let dcr = false;
    let dcrMeta: DcrMeta | null = null;

    if (!clientId) {
      const forcePublicOnly = Boolean(row.pluginId);
      const skipDns = Boolean(this.discoveryFetch && !this.resolveDns);
      const policy = await resolvePolicyForMcpUrl(row.url, {
        forcePublicOnly,
        resolveDns: this.resolveDns,
        skipDns,
      });
      if (forcePublicOnly) {
        await assertUrlAllowed(row.url, {
          policy: "public-only",
          resolveDns: this.resolveDns,
          label: "服务地址",
          allowHttp: false,
          skipDns,
        });
      }
      const wwwAuth = await probeMcpForWwwAuth(row.url, {
        transport: row.transport,
        policy,
        allowHttp: !forcePublicOnly,
        resolveDns: this.resolveDns,
        fetchFn: this.discoveryFetch,
      });
      const discovery = await discoverRemoteMcpOAuth(row.url, {
        policy,
        resourceMetadataUrl: wwwAuth.resourceMetadataUrl,
        scopeHint: wwwAuth.scope,
        resolveDns: this.resolveDns,
        fetchFn: this.discoveryFetch,
      });
      check(
        discovery,
        400,
        "未能发现此服务的 OAuth 元数据，请手动配置授权地址、Token 地址和 Client ID",
      );
      if (row.auth.authorizationUrl) {
        check(
          row.auth.authorizationUrl === discovery.authorizationUrl,
          502,
          "发现的授权地址与应用声明的授权地址不匹配",
        );
      }
      if (row.auth.tokenUrl) {
        check(
          row.auth.tokenUrl === discovery.tokenUrl,
          502,
          "发现的 Token 地址与应用声明的 Token 地址不匹配",
        );
      }
      check(
        discovery.supportsDcr && discovery.registrationEndpoint,
        400,
        "此服务不支持 OAuth 动态客户端注册，请手动填写 Client ID",
      );
      let registration = this.store.findRegistration(
        discovery.authorizationServer,
        redirectUri,
      );
      if (!registration) {
        const regKey = JSON.stringify([
          discovery.authorizationServer,
          redirectUri,
        ]);
        let task = this.registrationsInFlight.get(regKey);
        if (!task) {
          task = (async () => {
            const existing = this.store.findRegistration(
              discovery.authorizationServer,
              redirectUri,
            );
            if (existing) return existing;
            const registered = await registerDynamicClient({
              discovery,
              redirectUri,
              policy,
              resolveDns: this.resolveDns,
              fetchFn: this.discoveryFetch,
            });
            const record: Registration = {
              authorizationServer: discovery.authorizationServer,
              redirectUri,
              clientId: registered.clientId,
              ...(registered.clientSecret
                ? { clientSecret: this.store.seal(registered.clientSecret) }
                : {}),
              tokenEndpointAuthMethod: registered.tokenEndpointAuthMethod,
              createdAt: Date.now(),
              ...(registered.expiresAt ? { expiresAt: registered.expiresAt } : {}),
            };
            await this.store.saveRegistration(record);
            return record;
          })().finally(() => this.registrationsInFlight.delete(regKey));
          this.registrationsInFlight.set(regKey, task);
        }
        registration = await task;
      }
      check(this.store.find(row.id) === row, 409, "连接器配置已改变，请重试");
      authorizationUrl = discovery.authorizationUrl;
      tokenUrl = discovery.tokenUrl;
      clientId = registration.clientId;
      scopes = row.auth.scopes.length ? row.auth.scopes : discovery.scopes;
      resource = row.auth.resource || discovery.resource;
      issuer = discovery.issuer;
      dcr = true;
      dcrMeta = {
        authorizationServer: discovery.authorizationServer,
        tokenEndpointAuthMethod: registration.tokenEndpointAuthMethod,
        policy,
      };
    }

    check(authorizationUrl && tokenUrl && clientId, 400, "OAuth 配置不完整");
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(48).toString("base64url");
    const expiresAt = Date.now() + 10 * 60_000;
    await this.store.mutate(
      (data) => {
        check(this.store.find(row.id) === row, 409, "连接器配置已改变，请重试");
        data.states = data.states.filter((s) => s.expiresAt > Date.now());
        check(data.states.length < 100, 429, "未完成授权过多");
        data.states.push({
          hash: digest(state),
          expiresAt,
          details: this.store.seal({
            id: row.id,
            verifier,
            redirectUri,
            actor,
            returnTo,
            configRevision: row.updatedAt,
            tokenUrl,
            clientId,
            ...(issuer ? { issuer } : {}),
            ...(resource ? { resource } : {}),
            dcr,
            ...(dcrMeta ?? {}),
          }),
        });
      },
      { configuration: false },
    );
    const url = new URL(authorizationUrl);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", digest(verifier));
    url.searchParams.set("code_challenge_method", "S256");
    if (scopes.length) url.searchParams.set("scope", scopes.join(" "));
    if (resource) url.searchParams.set("resource", resource);
    return { authorizationUrl: url.href, stateId: state, expiresAt };
  }
  async exchange(
    row: ConnectorRow,
    params: Grant,
    runtime: (DcrContext & { clientSecret: string | null }) | null = null,
  ) {
    const isDcr = runtime?.dcr;
    const tokenUrl = runtime?.tokenUrl ?? row.auth.tokenUrl;
    const clientId = runtime?.clientId ?? row.auth.clientId;
    check(tokenUrl && clientId, 400, "OAuth 配置不完整");
    const resource = runtime !== null ? runtime.resource : row.auth.resource;
    const secret =
      runtime !== null
        ? runtime.clientSecret
        : this.store.unseal(row.clientSecret);
    const authMethod =
      runtime?.tokenEndpointAuthMethod ?? (secret ? "client_secret_post" : "none");

    const body = new URLSearchParams({ ...params });
    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    };

    if (authMethod === "client_secret_basic") {
      check(secret, 502, "授权服务需要有效的 Client Secret");
      const basic = Buffer.from(
        `${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`,
        "utf8",
      ).toString("base64");
      headers.authorization = `Basic ${basic}`;
    } else if (authMethod === "client_secret_post") {
      body.set("client_id", clientId);
      if (secret) body.set("client_secret", secret);
    } else {
      body.set("client_id", clientId);
    }
    if (resource) body.set("resource", resource);

    // Discovered (DCR) endpoints come from remote metadata, so they go through the guarded
    // fetch with connection-time address checks. Manually configured endpoints keep the
    // plain fetch they have always used.
    let fetchFn = this.fetch;
    if (isDcr) {
      if (this.discoveryFetch) fetchFn = this.discoveryFetch;
      else if (this.fetch === fetch) {
        const effectivePolicy =
          runtime.policy ??
          (await resolvePolicyForMcpUrl(row.url, {
            forcePublicOnly: Boolean(row.pluginId),
            resolveDns: this.resolveDns,
          }));
        fetchFn = createSafeFetch({
          policy: effectivePolicy,
          resolveDns: this.resolveDns,
          timeoutMs: 20_000,
          maxBytes: 64_000,
          allowHttp: false,
        });
      }
    }

    let response: Response;
    try {
      response = await fetchFn(tokenUrl, {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      check(false, 502, "授权服务连接失败或超时");
    }
    if (REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel?.().catch(() => {});
      throw new HttpError(502, "远端服务返回了重定向，出于安全限制已拒绝跟随");
    }
    if (!response.ok && isDcr) {
      // An authorization server that no longer knows our registered client (restart, cleanup,
      // revocation) answers invalid_client; forget it so the next authorization registers again.
      // A 401 with another OAuth error code (invalid_grant on an expired refresh token) keeps the
      // registration shared by sibling connectors; a 401 without a string code still drops it.
      let error: unknown;
      try {
        const failure: unknown = JSON.parse((await response.text()).slice(0, 64_000));
        if (failure && typeof failure === "object" && "error" in failure) error = failure.error;
      } catch {}
      if (typeof error !== "string") error = "";
      if (error === "invalid_client" || (response.status === 401 && !error)) {
        await this.store.forgetRegistration(runtime.authorizationServer, runtime.redirectUri, clientId);
      }
    }
    if (!response.ok) await response.body?.cancel?.().catch(() => {});
    check(response.ok, 502, `授权服务返回 HTTP ${response.status}`);
    const raw = await response.text();
    check(raw.length <= 64_000, 502, "授权响应过大");
    let result: Record<string, unknown>;
    try {
      result = JSON.parse(raw);
    } catch {
      check(false, 502, "授权服务响应格式无效");
    }
    check(
      tokenString(result.access_token) &&
        String(result.token_type).toLowerCase() === "bearer",
      502,
      "授权服务未返回 Bearer 凭证",
    );
    check(
      result.refresh_token === undefined || tokenString(result.refresh_token),
      502,
      "刷新凭证无效",
    );
    const seconds =
      result.expires_in === undefined ? 3600 : Number(result.expires_in);
    check(
      Number.isFinite(seconds) && seconds > 0 && seconds <= 365 * 86400,
      502,
      "凭证有效期无效",
    );
    return {
      accessToken: result.access_token,
      refreshToken: result.refresh_token,
      expiresAt: Date.now() + seconds * 1000,
    };
  }
  async complete(query: URLSearchParams) {
    const state = query.get("state");
    check(
      typeof state === "string" && /^[A-Za-z0-9_-]{43}$/.test(state),
      400,
      "OAuth state 无效",
    );
    const { detail, expiresAt } = await this.store.mutate(
      (data) => {
        const index = data.states.findIndex((s) => s.hash === digest(state));
        check(index >= 0, 400, "授权状态不存在或已使用");
        const [stored] = data.states.splice(index, 1);
        return {
          expiresAt: stored.expiresAt,
          detail: this.store.unseal(stored.details),
        };
      },
      { configuration: false },
    );
    check(expiresAt > Date.now(), 400, "授权已过期");
    check(await this.actorActive(detail.actor), 403, "发起授权的会话已撤销");
    const row = this.store.find(detail.id);
    check(
      row.updatedAt === detail.configRevision,
      409,
      "连接器配置已改变，请重新授权",
    );
    if (query.has("error")) return { ok: false, returnTo: detail.returnTo };
    const expectedIssuer =
      detail.issuer ?? (!detail.dcr ? row.auth.issuer : undefined);
    if (expectedIssuer)
      check(
        query.get("iss") === expectedIssuer,
        400,
        "授权服务 Issuer 不匹配",
      );
    const code = query.get("code");
    check(tokenString(code), 400, "授权码无效");
    const runtime = hasDcr(detail)
      ? {
          ...pickDcrContext(detail),
          clientSecret: this.registrationSecret(detail),
        }
      : null;
    const tokens = await this.exchange(
      row,
      {
        grant_type: "authorization_code",
        code,
        redirect_uri: detail.redirectUri,
        code_verifier: detail.verifier,
      },
      runtime,
    );
    const savedCredential = {
      ...tokens,
      ...(hasDcr(detail) ? pickDcrContext(detail) : {}),
    };
    await this.store.mutate(() => {
      check(this.store.find(row.id) === row, 409, "连接器配置已改变");
      row.credential = this.store.seal(savedCredential);
      row.installed = true;
    });
    await this.changed(row.id);
    return { ok: true, returnTo: detail.returnTo };
  }
  async headers(row: ConnectorRow): Promise<Record<string, string>> {
    if (row.auth.type === "none") return {};
    const credential = this.store.unseal(row.credential);
    check(credential, 401, "连接器需要授权");
    let active = credential;
    if (
      row.auth.type === "oauth2" &&
      credential.expiresAt !== undefined &&
      credential.expiresAt < Date.now() + 30_000
    ) {
      let task = this.refreshes.get(row.id);
      if (!task) {
        task = (async () => {
          check(credential.refreshToken, 401, "连接器授权已过期，请重新授权");
          const runtime = hasDcr(credential)
            ? {
                ...pickDcrContext(credential),
                clientSecret: this.registrationSecret(credential),
              }
            : null;
          let next: Awaited<ReturnType<ConnectorOAuth["exchange"]>>;
          try {
            next = await this.exchange(
              row,
              {
                grant_type: "refresh_token",
                refresh_token: credential.refreshToken,
              },
              runtime,
            );
          } catch {
            await this.store.update(row, () => {
              row.credential = undefined;
            });
            throw new Error("连接器授权刷新失败，请重新授权");
          }
          const refreshed = {
            ...(hasDcr(credential) ? pickDcrContext(credential) : {}),
            ...next,
            refreshToken: next.refreshToken ?? credential.refreshToken,
          };
          await this.store.mutate(
            () => {
              check(this.store.find(row.id) === row, 409, "连接器配置已改变");
              row.credential = this.store.seal(refreshed);
            },
            { configuration: false },
          );
          return refreshed;
        })().finally(() => this.refreshes.delete(row.id));
        this.refreshes.set(row.id, task);
      }
      active = await task;
    }
    const token = row.auth.type === "oauth2" ? active.accessToken : active.secret;
    check(typeof token === "string" && token.length > 0, 401, "连接器需要授权");
    return row.auth.type === "api-key"
      ? { [row.auth.headerName]: token }
      : { authorization: `Bearer ${token}` };
  }
}
