import { startServer } from './fixtures.mjs';

export async function loopback(t, reply) {
  const requests = [];
  const { origin } = await startServer(t, async (req, res) => {
    let text = '';
    req.setEncoding('utf8');
    for await (const chunk of req) text += chunk;
    requests.push({ path: req.url, body: JSON.parse(text) });
    await reply(res, requests.length);
  });
  return { baseUrl: origin + '/v1', requests };
}

export const harness = {
  PrivacyMode: { NO_STORAGE: 'no-storage' },
  Code: { ResourceExhausted: 8, Unavailable: 14, Internal: 13 },
  ConnectError: class extends Error {},
  ActionRequiredError: class extends Error {},
  InputTokenLimitError: class extends Error {},
  NonRetriableError: class extends Error {
    constructor(message, options) {
      super(message, options);
      this.displayInfo = options?.displayInfo;
    }
  },
};

export async function runTurn(session, turn, content) {
  const result = session.getExecutor([{ role: 'user', content }]).stream({}, turn, []);
  await Array.fromAsync(result.fullStream);
  return result;
}

export function resetAfter(body, error) {
  let sent = false;
  return new Response(new ReadableStream({
    pull(controller) {
      if (sent) return controller.error(error);
      sent = true;
      controller.enqueue(new TextEncoder().encode(body));
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

export const frame = value => `data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`;
export const frames = events => events.map(frame).join('');
