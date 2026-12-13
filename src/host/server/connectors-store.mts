import {
  randomBytes,
  createCipheriv,
  createDecipheriv,
  createHash,
} from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { check } from "./security.mjs";
import { readJson, writePrivate } from "./storage.mjs";
import { isMetadataHostname, type Policy } from "./connectors-net.mjs";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

// The type parameter tracks plaintext only. The persisted envelope has exactly three fields.
declare const plaintext: unique symbol;
type Sealed<T> = { iv: string; tag: string; data: string; [plaintext]?: T };
type AuthMethod = "none" | "client_secret_basic" | "client_secret_post";
export type Registration = {
  authorizationServer: string;
  redirectUri: string;
  clientId: string;
  clientSecret?: Sealed<string>;
  tokenEndpointAuthMethod: AuthMethod;
  createdAt: number;
  expiresAt?: number;
};

type OAuthContext = {
  dcr?: boolean;
  tokenUrl?: string;
  resource?: string;
  clientId?: string;
  authorizationServer?: string;
  redirectUri?: string;
  tokenEndpointAuthMethod?: AuthMethod;
  policy?: Policy;
};
export type Credential = OAuthContext & (
  | { secret: string; accessToken?: never; refreshToken?: never; expiresAt?: never }
  | { secret?: never; accessToken: string; refreshToken?: string; expiresAt: number }
);
export type AuthorizationDetails = OAuthContext & {
  id: string;
  verifier: string;
  redirectUri: string;
  actor: { kind: "admin"; hash: string } | { kind: "device"; id: string };
  returnTo: string;
  configRevision: number;
  issuer?: string;
};

type OAuthFields = {
  authorizationUrl?: string;
  tokenUrl?: string;
  clientId?: string;
  resource?: string;
  issuer?: string;
};
type ConnectorAuth = OAuthFields & (
  | { type: "none" | "bearer" }
  | { type: "api-key"; headerName: string }
  | { type: "oauth2"; scopes: string[] }
);
type Skill = { id: string; name: string; description?: string; disableModelInvocation?: boolean };
type Localized = { en: string; "zh-CN": string };
type PluginField = { key: string; name: Localized; required: boolean; secret: boolean };
export type ConnectorRow = {
  id: string;
  name: string;
  description: string;
  transport: "streamable-http" | "sse";
  url: string;
  auth: ConnectorAuth;
  enabled: boolean;
  iconDataUrl: string | null;
  installed: boolean;
  customInstructions: string;
  disabledTools: string[];
  credential?: Sealed<Credential>;
  clientSecret?: Sealed<string>;
  updatedAt: number;
  tools: Pick<Tool, "name" | "description" | "inputSchema" | "annotations">[];
  connectionStatus: "unchecked" | "connected" | "error";
  allowedBotIds?: string[] | null;
  builtin?: boolean;
  pluginId?: string;
  pluginRevision?: string;
  pluginRuntime?: "remote-mcp" | "node-stdio" | "skills-only";
  localizedName?: Localized;
  localizedDescription?: Localized;
  bundledSkills?: Skill[];
  pluginFields?: PluginField[];
  pluginConfiguration?: Sealed<Record<string, string>>;
  pluginConfiguredKeys?: string[];
};
type Catalog = {
  version: 1;
  revision: number;
  connectors: ConnectorRow[];
  states: { hash: string; expiresAt: number; details: Sealed<AuthorizationDetails> }[];
  registrations: Registration[];
};
type MutationOptions = { configuration?: boolean };

function hasCode(error: unknown, code: string) {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}


export const connectorId = (value: unknown) => {
  check(
    typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value),
    400,
    "连接器 ID 格式无效",
  );
  return value;
};
export const numericId = (id: string) =>
  (
    BigInt(
      `0x${createHash("sha256").update(`host-connector:${id}`).digest("hex").slice(0, 7)}`,
    ) + 1n
  ).toString();
// Disjoint numeric ID namespace for .cursor-plugin packages ([0x40000000, 0x4fffffff]),
// separated from connector numericId ([1, 0x10000000]) and safe for signed int32.
export const cursorPluginNumericId = (id: string) =>
  (0x40000000n + BigInt(`0x${createHash("sha256").update(`cursor-plugin:${id}`).digest("hex").slice(0, 7)}`)).toString();
export const cursorPluginSkills = (plugin: { skills?: readonly Skill[] }) =>
  [...(plugin.skills ?? [])]
    .sort((a, b) => Number(Boolean(a.disableModelInvocation)) - Number(Boolean(b.disableModelInvocation)))
    .map(({ id, name, description }) => ({ id, name, description: description ?? "" }));
const text = (value: unknown, maximum: number, label: string) => {
  check(
    typeof value === "string" &&
      value.length <= maximum &&
      !/[\0\r\n]/.test(value),
    400,
    `${label}格式无效`,
  );
  return value.trim();
};
function customInstructions(value: unknown) {
  check(
    typeof value === "string" && value.length <= 16000,
    400,
    "指令长度无效",
  );
  return value;
}
export const isManagedRemote = (row: Pick<ConnectorRow, "builtin" | "pluginId">) => !row.builtin && !row.pluginId;

function validateBotIds(ids: unknown): string[] | null {
  if (ids === null) return null;
  check(
    Array.isArray(ids) && ids.length <= 1024 &&
      ids.every((id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id)) &&
      new Set(ids).size === ids.length,
    400, "allowedBotIds 须为 null 或最多 1024 个不重复的有效 Bot ID",
  );
  return [...ids];
}
export function rawConnectorUrl(value: unknown, label = "服务地址") {
  const trimmed = text(value, 2048, label);
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    check(false, 400, `${label}格式无效`);
  }
  check(
    ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      !isMetadataHostname(url.hostname),
    400,
    `${label}须为不含凭证或查询参数的 HTTP(S) 地址`,
  );
  return trimmed;
}
export function connectorUrl(value: unknown, label = "服务地址") {
  return new URL(rawConnectorUrl(value, label)).href;
}
export function validateConnector(input: Record<string, unknown>, previous?: ConnectorRow | null): ConnectorRow {
  check(
    input && typeof input === "object" && !Array.isArray(input),
    400,
    "连接器定义无效",
  );
  const id = connectorId(input.id ?? previous?.id);
  check(!previous || previous.id === id, 400, "连接器 ID 不能修改");
  const name = text(input.name, 100, "名称");
  check(name, 400, "名称不能为空");
  const description = input.description ?? "";
  check(
    typeof description === "string" &&
      description.length <= 2000 &&
      !description.includes("\0"),
    400,
    "说明格式无效",
  );
  const transport = input.transport ?? "streamable-http";
  check(transport === "streamable-http" || transport === "sse", 400, "传输类型无效");
  const url = connectorUrl(input.url);
  const auth = input.auth ?? { type: "none" };
  check(
    typeof auth === "object" && "type" in auth &&
      (auth.type === "none" || auth.type === "bearer" || auth.type === "api-key" || auth.type === "oauth2"),
    400,
    "授权类型无效",
  );
  const fields: Record<string, unknown> = auth;
  let nextAuth: ConnectorAuth;
  if (auth.type === "api-key") {
    nextAuth = { type: auth.type, headerName: text(fields.headerName, 80, "API Key Header") };
    check(
      /^[a-zA-Z][a-zA-Z0-9-]*$/.test(nextAuth.headerName) &&
        !/^(host|cookie|connection|content-length|content-type|accept|origin|proxy-.+|mcp-.+)$/i.test(
          nextAuth.headerName,
        ),
      400,
      "API Key Header 不可覆盖传输头",
    );
  } else if (auth.type === "oauth2") {
    const endpoints: OAuthFields = {};
    const clientId =
      fields.clientId !== undefined && fields.clientId !== null
        ? text(fields.clientId, 512, "Client ID")
        : "";
    if (clientId) {
      endpoints.authorizationUrl = connectorUrl(fields.authorizationUrl, "授权地址");
      endpoints.tokenUrl = connectorUrl(fields.tokenUrl, "Token 地址");
      endpoints.clientId = clientId;
    } else {
      if (fields.authorizationUrl)
        endpoints.authorizationUrl = rawConnectorUrl(fields.authorizationUrl, "授权地址");
      if (fields.tokenUrl)
        endpoints.tokenUrl = rawConnectorUrl(fields.tokenUrl, "Token 地址");
    }
    const scopes = fields.scopes ?? [];
    check(
      Array.isArray(scopes) &&
        scopes.length <= 50 &&
        scopes.every(
          (s: unknown): s is string =>
            typeof s === "string" &&
            /^[\x21\x23-\x5B\x5D-\x7E]{1,200}$/.test(s),
        ),
      400,
      "Scopes 格式无效",
    );
    nextAuth = { type: auth.type, ...endpoints, scopes };
    if (fields.resource)
      nextAuth.resource = rawConnectorUrl(fields.resource, "Resource");
    if (fields.issuer) nextAuth.issuer = rawConnectorUrl(fields.issuer, "Issuer");
  } else {
    nextAuth = { type: auth.type };
  }
  const iconDataUrl = input.iconDataUrl ?? null;
  check(
    iconDataUrl === null ||
      (typeof iconDataUrl === "string" &&
        iconDataUrl.length < 400_000 &&
        /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(
          iconDataUrl,
        )),
    400,
    "图标须为 PNG/JPEG/WebP data URL",
  );
  return {
    id,
    name,
    description,
    transport,
    url,
    auth: nextAuth,
    enabled: input.enabled !== false,
    iconDataUrl,
    installed: previous?.installed ?? false,
    customInstructions: previous?.customInstructions ?? "",
    disabledTools: previous?.disabledTools ?? [],
    credential:
      previous?.url === url &&
      JSON.stringify(previous.auth) === JSON.stringify(nextAuth)
        ? previous.credential
        : undefined,
    clientSecret: auth.type === "oauth2" ? previous?.clientSecret : undefined,
    updatedAt: Date.now(),
    tools: [],
    connectionStatus: "unchecked",
  };
}
export class ConnectorStore {
  readonly directory: string;
  readonly filename: string;
  private tail: Promise<unknown>;
  private declare key: Buffer;
  declare data: Catalog;
  declare onChanged?: () => unknown;

  constructor(dataDir: string) {
    this.directory = join(dataDir, "connectors");
    this.filename = join(this.directory, "catalog.json");
    this.tail = Promise.resolve();
  }
  async load() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const keyFile = join(this.directory, "encryption.key");
    try {
      this.key = await readFile(keyFile);
    } catch (e) {
      if (!hasCode(e, "ENOENT")) throw e;
      this.key = randomBytes(32);
      try {
        await writeFile(keyFile, this.key, { flag: "wx", mode: 0o600 });
      } catch (e) {
        if (!hasCode(e, "EEXIST")) throw e;
        this.key = await readFile(keyFile);
      }
    }
    check(this.key.length === 32, 500, "连接器加密密钥无效");
    this.data = await readJson(this.filename, {
      version: 1,
      revision: 0,
      connectors: [],
      states: [],
      registrations: [],
    }) as Catalog;
    this.data.registrations ??= [];
    return this;
  }
  seal<T>(value: T): Sealed<T> {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const bytes = Buffer.concat([
      cipher.update(JSON.stringify(value)),
      cipher.final(),
    ]);
    return {
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: bytes.toString("base64"),
    };
  }
  unseal<T>(value: Sealed<T>): T;
  unseal<T>(value: Sealed<T> | undefined | null): T | null;
  unseal<T>(value: Sealed<T> | undefined | null): T | null {
    if (!value) return null;
    const cipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      Buffer.from(value.iv, "base64"),
    );
    cipher.setAuthTag(Buffer.from(value.tag, "base64"));
    const bytes = Buffer.concat([
      cipher.update(Buffer.from(value.data, "base64")),
      cipher.final(),
    ]);
    return JSON.parse(bytes.toString("utf8")) as T;
  }
  mutate<T>(callback: (data: Catalog) => T | Promise<T>, { configuration = true }: MutationOptions = {}) {
    const run = this.tail
      .catch(() => {})
      .then(async () => {
        const before = structuredClone(this.data);
        let result: Awaited<T>;
        try {
          result = await callback(this.data);
          if (configuration) this.data.revision++;
          await writePrivate(
            this.filename,
            `${JSON.stringify(this.data, null, 2)}\n`,
          );
        } catch (error) {
          this.data = before;
          throw error;
        }
        await this.onChanged?.();
        return result;
      });
    this.tail = run;
    return run;
  }
  update<T>(row: ConnectorRow, callback: (row: ConnectorRow) => T | Promise<T>, options?: MutationOptions) {
    return this.mutate(() => {
      check(this.find(row.id) === row, 409, "连接器配置已改变，请重试");
      return callback(row);
    }, options);
  }
  find(id: string) {
    const row = this.data.connectors.find(
      (c) => c.id === id || numericId(c.id) === id,
    );
    check(row, 404, "连接器不存在");
    return row;
  }
  findRegistration(authorizationServer: string, redirectUri: string) {
    const now = Date.now();
    return (
      (this.data.registrations ?? []).find(
        (item) =>
          item.authorizationServer === authorizationServer &&
          item.redirectUri === redirectUri &&
          (!item.expiresAt || item.expiresAt > now + 60_000),
      ) ?? null
    );
  }
  unsealRegistrationSecret(authorizationServer: string, redirectUri: string, clientId: string) {
    const match = (this.data.registrations ?? []).find(
      (item) =>
        item.authorizationServer === authorizationServer &&
        item.redirectUri === redirectUri &&
        item.clientId === clientId,
    );
    return match?.clientSecret ? this.unseal(match.clientSecret) : null;
  }
  saveRegistration(record: Registration) {
    return this.mutate(
      (data) => {
        data.registrations ??= [];
        const now = Date.now();
        const activeKeys = new Set<string>();
        for (const row of data.connectors ?? []) {
          let cred = null;
          try {
            cred = this.unseal(row.credential);
          } catch {
            // One unreadable credential must not stop every registration from being saved.
          }
          if (cred?.dcr && cred.authorizationServer && cred.redirectUri) {
            activeKeys.add(JSON.stringify([cred.authorizationServer, cred.redirectUri]));
          }
        }
        data.registrations = data.registrations.filter(
          (item) =>
            !item.expiresAt ||
            item.expiresAt > now ||
            activeKeys.has(JSON.stringify([item.authorizationServer, item.redirectUri])),
        );
        const index = data.registrations.findIndex(
          (item) =>
            item.authorizationServer === record.authorizationServer &&
            item.redirectUri === record.redirectUri,
        );
        if (index >= 0) data.registrations[index] = record;
        else data.registrations.push(record);
        if (data.registrations.length > 200) {
          const keep = [];
          const evictable = [];
          for (const item of data.registrations) {
            const key = JSON.stringify([item.authorizationServer, item.redirectUri]);
            if (activeKeys.has(key) || (item.authorizationServer === record.authorizationServer && item.redirectUri === record.redirectUri)) {
              keep.push(item);
            } else {
              evictable.push(item);
            }
          }
          evictable.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
          const allowedEvictable = Math.max(0, 200 - keep.length);
          data.registrations = [
            ...keep,
            ...evictable.slice(evictable.length - allowedEvictable),
          ];
        }
        return record;
      },
      { configuration: false },
    );
  }
  forgetRegistration(authorizationServer: string, redirectUri: string, clientId: string) {
    const matches = (item: Registration) =>
      item.authorizationServer === authorizationServer &&
      item.redirectUri === redirectUri &&
      item.clientId === clientId;
    if (!(this.data.registrations ?? []).some(matches)) return Promise.resolve();
    return this.mutate(
      (data) => {
        data.registrations = (data.registrations ?? []).filter((item) => !matches(item));
      },
      { configuration: false },
    );
  }
  setCustomInstructions(id: string, input: unknown) {
    const value = customInstructions(input);
    // Instructions are read live via internal("instructions"), so avoid bumping
    // the runtime configuration revision and triggering a full MCP restart.
    return this.mutate(
      () => {
        this.find(id).customInstructions = value;
      },
      { configuration: false },
    );
  }
  setBotAccess(row: ConnectorRow, input: Record<string, unknown>) {
    check(isManagedRemote(row), 400, "仅手动添加的远端连接器支持按 Bot 授权");
    check(Object.keys(input).length === 1, 400, "请单独更新 allowedBotIds");
    const ids = validateBotIds(input.allowedBotIds);
    return this.update(row, () => { row.allowedBotIds = ids; });
  }
  public(row: ConnectorRow, { includeBotAccess = true } = {}) {
    const { credential, clientSecret, pluginConfiguration, disabledTools, allowedBotIds, ...visible } = row;
    const token = this.unseal(credential);
    return {
      ...visible,
      ...(includeBotAccess && isManagedRemote(row) ? { allowedBotIds: allowedBotIds ?? null } : {}),
      hasCredential: Boolean(token),
      auth: { ...row.auth, hasClientSecret: Boolean(clientSecret) },
      authorizationStatus: !row.installed
        ? "disconnected"
        : row.auth.type === "none"
          ? "connected"
          : token
            ? "connected"
            : "needs_auth",
      toolCount: row.tools?.length ?? 0,
      tools: row.tools ?? [],
    };
  }
  async save(input: Record<string, unknown>, id?: string) {
    const ids = input?.allowedBotIds === undefined ? undefined : validateBotIds(input.allowedBotIds);
    const instructions =
      input &&
      typeof input === "object" &&
      !Array.isArray(input) &&
      input.customInstructions !== undefined
        ? customInstructions(input.customInstructions)
        : undefined;
    return this.mutate((data) => {
      const previous = id ? this.find(id) : null;
      check(
        previous || data.connectors.length < 100,
        400,
        "连接器数量最多100个",
      );
      const row = validateConnector(input, previous);
      row.allowedBotIds = ids === undefined ? previous?.allowedBotIds ?? null : ids;
      if (instructions !== undefined) row.customInstructions = instructions;
      check(
        previous ||
          !data.connectors.some(
            (c) => c.id === row.id || numericId(c.id) === numericId(row.id),
          ),
        409,
        "连接器 ID 已存在",
      );
      if (input.auth && typeof input.auth === "object" && "clientSecret" in input.auth) {
        const secret = text(input.auth.clientSecret, 8192, "Client Secret");
        row.clientSecret = secret ? this.seal(secret) : undefined;
      }
      if (previous) data.connectors[data.connectors.indexOf(previous)] = row;
      else data.connectors.push(row);
      return this.public(row);
    });
  }
}
