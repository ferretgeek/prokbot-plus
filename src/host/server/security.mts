import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type BinaryLike,
  type ScryptOptions,
  createHash,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
const scrypt = promisify<string, string, number, ScryptOptions, Buffer>(scryptCallback);
export const hash = (value: BinaryLike) => createHash("sha256").update(value).digest("hex");
export const secret = () => randomBytes(32).toString("base64url");
export const equal = (a: unknown, b: unknown) =>
  typeof a === "string" &&
  typeof b === "string" &&
  timingSafeEqual(Buffer.from(hash(a), "hex"), Buffer.from(hash(b), "hex"));
export class HttpError extends Error {
  declare status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export function check(condition: unknown, status: number, message: string): asserts condition {
  if (!condition) throw new HttpError(status, message);
}
export async function passwordHash(
  password: unknown,
  salt = randomBytes(16).toString("hex"),
) {
  check(
    typeof password === "string" &&
      password.length >= 12 &&
      password.length <= 128,
    400,
    "管理员密码需要 12–128 个字符",
  );
  const key = await scrypt(password, salt, 64, {
    N: 32768,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  });
  return { salt, hash: key.toString("hex") };
}
export async function verifyPassword(password: unknown, saved: Awaited<ReturnType<typeof passwordHash>>) {
  if (
    typeof password !== "string" ||
    password.length < 12 ||
    password.length > 128
  )
    return false;
  const computed = await passwordHash(password, saved.salt);
  return equal(computed.hash, saved.hash);
}
export function bearer(request: Pick<IncomingMessage, "headers">) {
  const value = request.headers.authorization;
  return typeof value === "string" &&
    /^Bearer [A-Za-z0-9_-]{32,256}$/.test(value)
    ? value.slice(7)
    : null;
}
export function cookie(request: Pick<IncomingMessage, "headers">, name: string) {
  return String(request.headers.cookie ?? "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}
export async function jsonBody(request: IncomingMessage, limit = 128 * 1024, { allowEmpty = false } = {}): Promise<Record<string, unknown>> {
  check(
    String(request.headers["content-type"] ?? "")
      .split(";")[0]
      .trim() === "application/json",
    415,
    "请发送 JSON 格式",
  );
  let size = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of request) {
    size += chunk.length;
    check(size <= limit, 413, "请求内容过大");
    chunks.push(chunk);
  }
  if (size === 0 && allowEmpty) return {};
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    check(
      value && typeof value === "object" && !Array.isArray(value),
      400,
      "请求需要 JSON 对象",
    );
    return value as Record<string, unknown>;
  } catch (error) {
    if (error && typeof error === "object" && "status" in error && error.status) throw error;
    throw new HttpError(400, "JSON 格式错误");
  }
}
export function sendJson(response: ServerResponse, status: number, value: unknown) {
  if (response.destroyed) return;
  if (response.headersSent) return response.destroy();
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(value));
}
/** Content Security Policy of the Host's own pages: the admin page and the web client's sign-in page. */
export const PAGE_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
export function securityHeaders(response: ServerResponse) {
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("x-frame-options", "SAMEORIGIN");
  response.setHeader("cache-control", "no-store");
}
export function originFor(request: Pick<IncomingMessage, "headers">, configured?: string | null) {
  if (configured) return configured;
  const origin = new URL(`http://${request.headers.host ?? "localhost"}`);
  check(
    !origin.username && !origin.password && origin.pathname === "/",
    400,
    "无效的服务地址",
  );
  return origin.origin;
}
export function adminMutation(request: Pick<IncomingMessage, "headers">, origin: string) {
  check(
    request.headers["x-grokbot-csrf"] === "1",
    403,
    "请从管理页面执行此操作",
  );
  check(
    !request.headers.origin || request.headers.origin === origin,
    403,
    "请求来源不匹配",
  );
}
export class RateLimit {
  readonly entries = new Map<string, { end: number; count: number }>();
  check(key: string, limit = 10, windowMs = 60_000) {
    const now = Date.now();
    if (this.entries.size > 2048)
      for (const [id, item] of this.entries)
        if (item.end <= now) this.entries.delete(id);
    check(
      this.entries.size < 4096 || this.entries.has(key),
      429,
      "请求过多，请稍后重试",
    );
    let item = this.entries.get(key);
    if (!item || item.end <= now) {
      item = { end: now + windowMs, count: 0 };
      this.entries.set(key, item);
    }
    check(++item.count <= limit, 429, "尝试次数过多，请稍后重试");
  }
}
