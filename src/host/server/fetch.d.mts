// The MCP SDK names the Fetch header initializer globally. Node 22 exposes it on RequestInit.
declare global {
  type BufferSource = ArrayBufferView<ArrayBuffer> | ArrayBuffer;
  type HeadersInit = NonNullable<RequestInit['headers']>;
}

export {};
