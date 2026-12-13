import { grokText as text } from './i18n.mjs';
import { normalizePairingCode } from './pairing-code.mjs';
type ConnectionStatus = { paired?: boolean; connected?: boolean; server?: string; tailcat?: boolean; error?: string };
const connection = window.connection as {
  locale: string;
  status(): Promise<ConnectionStatus>;
  pair(address: string, code: string, tailcat: boolean, edit: boolean): Promise<{ ok: boolean; error?: string }>;
  disconnect(): Promise<void>;
};

function $<T extends HTMLElement = HTMLElement>(selector: string) {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Missing connection control: ${selector}`);
  return element;
}

const server = $<HTMLInputElement>('#server');
const tailcat = $<HTMLInputElement>('#tailcat');
const key = $<HTMLInputElement>('#key');
const status = $('#status');
const connect = $<HTMLButtonElement>('#connect');
const disconnect = $<HTMLButtonElement>('#disconnect');
let saved: ConnectionStatus | null = null;
const canRetry = () => Boolean(saved && server.value === saved.server && tailcat.checked === saved.tailcat);
document.documentElement.lang = /^zh/i.test(connection.locale) ? 'zh-CN' : 'en';
document.title = text('连接 Grok Bot', 'Connect Grok Bot');
$('h1').textContent = text('连接你的 Grok Bot', 'Connect your Grok Bot');
$('[for=server]').textContent = text('Host 地址', 'Host address');
$('[for=key]').textContent = text('配对码', 'Pairing code');
key.placeholder = text('配对码', 'Pairing code');
connect.textContent = text('连接', 'Connect');
const updateRetry = () => {
  const retry = canRetry();
  key.required = !retry;
  key.placeholder = retry ? text('可留空以重新连接', 'Leave blank to reconnect') : text('配对码', 'Pairing code');
  if (saved) connect.textContent = retry && !key.value ? text('重新连接', 'Reconnect') : text('重新配对', 'Pair again');
};
const updateTransport = () => { server.placeholder = tailcat.checked ? 'tailcat://connect/…' : 'https://bot.example.com'; updateRetry(); };
tailcat.onchange = updateTransport;
server.addEventListener('input', updateRetry);
const tidyKey = () => { key.value = normalizePairingCode(key.value); updateRetry(); };
key.addEventListener('input', event => { if (!('isComposing' in event && event.isComposing)) tidyKey(); });
key.addEventListener('compositionend', tidyKey);
disconnect.textContent = text('退出连接', 'Disconnect');
connection.status().then(result => {
  saved = result.paired && !result.connected ? result : null;
  server.value = result.server ?? ''; tailcat.checked = result.tailcat === true; updateTransport();
  disconnect.hidden = !result.paired;
  if (result.error) status.textContent = result.error;
  if (result.connected) connect.textContent = text('重新配对', 'Pair again');
}).catch(error => { status.textContent = error instanceof Error ? error.message : String(error); });
$('#form').addEventListener('submit', async event => {
  event.preventDefault();
  if (connect.disabled) return;
  connect.disabled = true; disconnect.disabled = true;
  status.textContent = text('正在连接…', 'Connecting…'); status.style.color = '#aaa';
  try {
    const result = await connection.pair(server.value, key.value, tailcat.checked, canRetry() && !key.value);
    if (!result.ok) throw new Error(result.error);
    key.value = ''; status.textContent = text('已连接', 'Connected');
  } catch (error) { status.textContent = error instanceof Error ? error.message : String(error); status.style.color = '#f09b94'; }
  finally { connect.disabled = false; disconnect.disabled = false; }
});
disconnect.addEventListener('click', async () => {
  if (disconnect.disabled) return;
  connect.disabled = true; disconnect.disabled = true;
  try {
    await connection.disconnect(); key.value = ''; disconnect.hidden = true; saved = null; updateRetry();
    connect.textContent = text('连接', 'Connect'); status.textContent = text('已断开', 'Disconnected');
  } catch (error) { status.textContent = error instanceof Error ? error.message : String(error); status.style.color = '#f09b94'; }
  finally { connect.disabled = false; disconnect.disabled = false; }
});
