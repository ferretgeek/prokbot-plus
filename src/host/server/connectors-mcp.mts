/// <reference lib="es2024.string" />
import type { ConnectorRow, ConnectorStore } from "./connectors-store.mjs";
import type { ConnectorOAuth } from "./connectors-oauth.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { HttpError, check } from "./security.mjs";

type Session = Pick<Client, "close" | "onclose" | "listTools" | "callTool">;
type SessionFactory = (row: ConnectorRow) => Session | Promise<Session>;
type ToolPage = Awaited<ReturnType<Session["listTools"]>>;

const CALL_FAILED_TEXT =
  "MCP 调用失败或超时。远程操作可能已经执行，请先核查结果，不要自动重试。";
const MAX_MCP_ERROR_SUMMARY_LENGTH = 300;

function isToolArguments(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRemoteMcp(row: ConnectorRow) {
  return !row.builtin && (!row.pluginId || row.pluginRuntime === "remote-mcp");
}

function truncateText(text: string, maxLength: number) {
  if (text.length <= maxLength) return text;
  let end = maxLength - 1;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

function formatMcpErrorSummary(error: McpError) {
  const prefix = `MCP error ${error.code}:`;
  const raw =
    typeof error.message === "string"
      ? error.message.startsWith(prefix)
        ? error.message.slice(prefix.length)
        : error.message
      : "";
  const detail = raw
    .toWellFormed()
    // biome-ignore lint/suspicious/noControlCharactersInRegex: remove terminal OSC sequences from remote errors
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: remove terminal CSI sequences from remote errors
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(
      // biome-ignore lint/suspicious/noControlCharactersInRegex: remove remaining control and bidi characters
      /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
      "",
    )
    .replace(/\s+/g, " ")
    .trim();
  const summary = detail ? `${prefix} ${detail}` : `MCP error ${error.code}`;
  return truncateText(summary, MAX_MCP_ERROR_SUMMARY_LENGTH);
}

/** Format a failed tool call without dropping side-effect warnings or leaking transport internals. */
function formatCallError(row: ConnectorRow, error: unknown) {
  if (
    row.builtin &&
    error instanceof HttpError &&
    Number.isInteger(error.status) &&
    error.status >= 400 &&
    error.status < 500
  ) {
    if (typeof error.message === "string" && error.message.trim()) {
      return error.message;
    }
    return CALL_FAILED_TEXT;
  }
  if (
    isRemoteMcp(row) &&
    error instanceof McpError &&
    Number.isInteger(error.code)
  ) {
    return `${CALL_FAILED_TEXT}\n远端返回：${formatMcpErrorSummary(error)}`;
  }
  return CALL_FAILED_TEXT;
}

/** True only when the transport explicitly rejects a stale session with HTTP 404. */
export function isStaleSessionError(error: unknown) {
  if (!error || typeof error !== "object") return false;
  if (error instanceof StreamableHTTPError || error instanceof SseError) {
    return error.code === 404;
  }
  const transport = error as {
    status?: unknown;
    response?: { status?: unknown };
    code?: unknown;
    message?: unknown;
  };
  if (transport.status !== undefined) return transport.status === 404;
  if (transport.response?.status !== undefined) return transport.response.status === 404;
  // SSEClientTransport.send() embeds response.status in a plain Error message.
  return (
    transport.code === undefined &&
    typeof transport.message === "string" &&
    transport.message.startsWith("Error POSTing to endpoint (HTTP 404):")
  );
}

export class ConnectorMcp {
  declare readonly store: ConnectorStore;
  declare readonly oauth: ConnectorOAuth;
  declare readonly sessions: Map<string, Promise<Session>>;
  declare readonly resolved: WeakMap<Promise<Session>, Session>;
  declare readonly inFlight: WeakMap<Session, number>;
  declare readonly evicted: WeakSet<Session>;
  declare builtinClient: SessionFactory;
  declare pluginClient: SessionFactory;

  constructor(store: ConnectorStore, oauth: ConnectorOAuth) {
    this.store = store;
    this.oauth = oauth;
    this.sessions = new Map();
    this.resolved = new WeakMap();
    this.inFlight = new WeakMap();
    this.evicted = new WeakSet();
  }
  async withClient<T>(client: Session, fn: (client: Session) => Promise<T>) {
    this.inFlight.set(client, (this.inFlight.get(client) ?? 0) + 1);
    try {
      return await fn(client);
    } finally {
      const remaining = (this.inFlight.get(client) ?? 1) - 1;
      if (remaining > 0) this.inFlight.set(client, remaining);
      else {
        this.inFlight.delete(client);
        if (this.evicted.delete(client)) await client.close().catch(() => {});
      }
    }
  }
  async close(id: string, expectedClient: Session | null = null) {
    const pending = this.sessions.get(id);
    if (!pending) return;
    if (expectedClient) {
      // Match and evict synchronously before any await so no concurrent client(row) receives this session.
      if (this.resolved.get(pending) !== expectedClient) return;
      this.sessions.delete(id);
      if ((this.inFlight.get(expectedClient) ?? 0) > 0) {
        this.evicted.add(expectedClient);
        return;
      }
      await expectedClient.close().catch(() => {});
      return;
    }
    this.sessions.delete(id);
    const client = await pending.catch(() => null);
    await client?.close().catch(() => {});
  }
  async shutdown() {
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
  }
  async client(row: ConnectorRow): Promise<Session> {
    check(row.enabled && row.installed, 403, "连接器尚未启用或授权");
    const existing = this.sessions.get(row.id);
    if (existing) return existing;
    const forget = () => {
      if (this.sessions.get(row.id) === pending) this.sessions.delete(row.id);
    };
    const remember = (client: Session) => {
      this.resolved.set(pending, client);
      return client;
    };
    const pending: Promise<Session> = (async () => {
      if (row.builtin) {
        const client = await this.builtinClient(row);
        return remember(client);
      }
      if (row.pluginId && row.pluginRuntime !== 'remote-mcp') {
        const client = await this.pluginClient(row);
        client.onclose = forget;
        return remember(client);
      }
      const origin = new URL(row.url).origin;
      const fetcher: typeof fetch = async (input, init = {}) => {
        const url = new URL(
          typeof input === "string" || input instanceof URL
            ? input
            : input.url,
        );
        check(url.origin === origin, 403, "连接器请求不可跨域");
        check(
          this.store.find(row.id) === row && row.installed && row.enabled,
          403,
          "连接器配置或授权已改变",
        );
        const headers = new Headers(init.headers);
        for (const [key, value] of Object.entries(
          await this.oauth.headers(row),
        ))
          headers.set(key, value);
        return fetch(input, {
          ...init,
          headers,
          redirect: "error",
          signal: init.signal
            ? AbortSignal.any([init.signal, AbortSignal.timeout(60_000)])
            : AbortSignal.timeout(60_000),
        });
      };
      const client = new Client(
        { name: "grokbot-selfhost", version: "1.0.0" },
        { capabilities: {} },
      );
      const transport =
        row.transport === "sse"
          ? new SSEClientTransport(new URL(row.url), {
              fetch: fetcher,
              eventSourceInit: { fetch: fetcher },
            })
          : new StreamableHTTPClientTransport(new URL(row.url), {
              fetch: fetcher,
            });
      try {
        await client.connect(transport, { timeout: 20_000 });
      } catch {
        await client.close().catch(() => {});
        throw new Error("MCP 连接失败，请检查服务地址、传输类型和授权");
      }
      client.onclose = forget;
      return remember(client);
    })();
    this.sessions.set(row.id, pending);
    pending.catch(forget);
    return pending;
  }
  async tools(id: string) {
    const row = this.store.find(id);
    const tools: ToolPage["tools"] = [];
    let client = await this.client(row);
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      let result: ToolPage;
      const list = (target: Session, pageCursor: string | undefined) =>
        this.withClient(target, (c) =>
          c.listTools(pageCursor ? { cursor: pageCursor } : undefined, { timeout: 20_000 }),
        );
      try { result = await list(client, cursor); }
      catch (error) {
        const canRecover = isRemoteMcp(row) || Boolean(row.pluginId);
        if (!canRecover || !isStaleSessionError(error)) throw error;
        await this.close(row.id, client);
        if (cursor) throw error;
        // Idle plugin containers only replay discovery; remote HTTP/SSE sessions also replay a rejected 404 call once.
        client = await this.client(row);
        try { result = await list(client, undefined); }
        catch (retryError) {
          if (isStaleSessionError(retryError)) await this.close(row.id, client);
          throw retryError;
        }
      }
      for (const tool of result.tools) {
        check(
          typeof tool.name === "string" &&
            tool.name.length <= 200 &&
            tool.inputSchema?.type === "object",
          502,
          "MCP 工具定义无效",
        );
        tools.push(tool);
      }
      check(tools.length <= 1000, 502, "MCP 工具数量过多");
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    check(!cursor, 502, "MCP 工具分页过多");
    await this.store.update(
      row,
      () => {
        row.tools = tools.map(
          ({ name, description, inputSchema, annotations }) => ({
            name,
            description: description?.slice(0, 8000) ?? "",
            inputSchema,
            annotations,
          }),
        );
        row.connectionStatus = "connected";
      },
      { configuration: false },
    );
    return tools;
  }
  async call(id: string, name: unknown, args: unknown) {
    const row = this.store.find(id);
    check(
      typeof name === "string" && isToolArguments(args),
      400,
      "MCP 工具请求无效",
    );
    check(!row.disabledTools.includes(name), 403, "此工具已禁用");
    const tools: readonly { name: string }[] = row.tools.length ? row.tools : await this.tools(id);
    check(
      tools.some((t) => t.name === name),
      404,
      "MCP 工具不存在",
    );
    const invoke = (target: Session) =>
      this.withClient(target, (c) =>
        c.callTool({ name, arguments: args }, undefined, { timeout: 60_000 }),
      );
    let client: Session | null = null;
    try {
      client = await this.client(row);
      return await invoke(client);
    } catch (error) {
      let finalError = error;
      if (isRemoteMcp(row) && isStaleSessionError(error)) {
        if (client) await this.close(row.id, client);
        let retryClient: Session | null = null;
        try {
          retryClient = await this.client(row);
          return await invoke(retryClient);
        } catch (retryError) {
          if (retryClient && isStaleSessionError(retryError))
            await this.close(row.id, retryClient);
          finalError = retryError;
        }
      }
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: formatCallError(row, finalError),
          },
        ],
      };
    }
  }
}
