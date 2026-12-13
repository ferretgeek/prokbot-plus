#!/usr/bin/env node
// Command-line access to the Host admin API, for scripted or AI-driven deployments.
// Usage: node tools/host-admin.mjs <command> [options]   (run `help` for details)
// Secrets are read from environment variables or files, never from arguments.
import { readFileSync } from 'node:fs';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { EFFORTS, effortLevels } from '../runtime/model-policy.mjs';
import { API_FORMATS } from '../runtime/model-session.mjs';

const HELP = `用法：node tools/host-admin.mjs <命令> [选项]

环境变量
  GROKBOT_URL              Host 地址，默认 http://127.0.0.1:18080
  GROKBOT_ADMIN_PASSWORD   管理员密码（或用 --password-file 指定文件）
  GROKBOT_SETUP_KEY        初始化码（setup 命令；或用 --setup-key-file）
  MODEL_API_KEY            模型 API Key（或用 --api-key-file；为空时沿用 Host 已保存的 Key）

命令
  session                  查询是否已初始化
  setup                    用初始化码设置管理员密码（密码 12–128 位，取自 GROKBOT_ADMIN_PASSWORD）
  status                   Host、对话核心、模型、设备摘要
  model-show               当前模型配置（不含 Key）
  model-catalog            列出接口提供的模型、思考强度与上下文长度
  model-set                测试并保存模型配置，等待 Host 应用
  pair                     生成一次性配对码（6 位，5 分钟有效）
  cursor-plugin-list       列出已导入的 .cursor-plugin 插件
  cursor-plugin-show       查看指定 .cursor-plugin 插件详情（--id）
  cursor-plugin-install    从本地目录导入 .cursor-plugin 目录包（--dir，可选 --id / --disabled）
  cursor-plugin-update     启停、重新添加到客户端或回滚已导入的 .cursor-plugin 插件（--id，可选 --enabled / --installed / --restore）
  cursor-plugin-remove     删除已导入的 .cursor-plugin 插件（--id）
  cursor-plugin-sync       重新物化 .cursor-plugin 缓存并清理已退休版本

model-catalog / model-set 选项
  --format <openai|openai-responses|anthropic>   接口格式（默认沿用当前配置）
  --base-url <URL>        OpenAI 两种格式通常以 /v1 结尾；Anthropic 填根地址
  --model <ID>            模型 ID（model-set 必填，model-catalog 可选）

仅 model-set
  --effort <级别>         default、none、minimal、low、medium、high、xhigh、max（须为模型支持的值）
  --efforts <a,b,c>       手动指定模型支持的思考强度（接口不提供时使用）
  --context <tokens>      上下文长度，0–100000000 的整数，0 表示使用默认
  --test-only             只测试，不保存`;

const [command = 'help', ...args] = process.argv.slice(2);
const passwordFlags = ['password-file'] as const;
const modelFlags = [...passwordFlags, 'format', 'base-url', 'model', 'api-key-file'] as const;
const flags = {
  help: [], '--help': [], '-h': [], session: [], setup: [...passwordFlags, 'setup-key-file'],
  status: passwordFlags, 'model-show': passwordFlags, pair: passwordFlags, 'model-catalog': modelFlags,
  'model-set': [...modelFlags, 'effort', 'efforts', 'context', 'test-only'],
  'cursor-plugin-list': passwordFlags,
  'cursor-plugin-show': [...passwordFlags, 'id'],
  'cursor-plugin-install': [...passwordFlags, 'dir', 'id', 'disabled'],
  'cursor-plugin-update': [...passwordFlags, 'id', 'enabled', 'installed', 'restore'],
  'cursor-plugin-remove': [...passwordFlags, 'id'],
  'cursor-plugin-sync': passwordFlags,
} as const;

type Flag = (typeof flags)[keyof typeof flags][number];
const switches = ['test-only', 'disabled'] as const;
type Switch = typeof switches[number];
type RawOptions = { [K in Flag]?: K extends Switch ? boolean : string };
type Options = Omit<RawOptions, 'context' | 'efforts' | 'enabled' | 'installed'> & {
  context?: number;
  efforts?: (typeof EFFORTS[number])[];
  enabled?: boolean;
  installed?: boolean;
};

let options: Options;
const origin = (process.env.GROKBOT_URL || 'http://127.0.0.1:18080').replace(/\/+$/, '');
let cookie = '';

class CliError extends Error {}
function fail(message: string): never { throw new CliError(message); }
function errorCode(error: unknown) {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}
function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
function isEffort(value: string): value is typeof EFFORTS[number] {
  return EFFORTS.some(level => level === value);
}
function parseOptions(): Options {
  if (!Object.hasOwn(flags, command)) fail(`未知命令 ${command}\n\n${HELP}`);
  const names: readonly Flag[] = flags[command as keyof typeof flags];
  const schema: ParseArgsOptionsConfig = Object.fromEntries(names.map(name => [
    name, { type: switches.some(flag => flag === name) ? 'boolean' : 'string' },
  ]));
  const config = { args, options: schema, tokens: true } as const;
  let parsed: ReturnType<typeof parseArgs<typeof config>>;
  try { parsed = parseArgs(config); }
  catch (error) { fail(errorCode(error) === 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL' ? '不接受位置参数，请使用命令支持的选项' : errorMessage(error)); }
  const seen = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== 'option') fail('不接受额外参数');
    if (seen.has(token.name)) fail(`--${token.name} 不能重复指定`);
    seen.add(token.name);
    if (token.value !== undefined && !token.value.trim()) fail(`--${token.name} 需要非空参数`);
  }
  // parseArgs enforces the per-command schema, but Object.fromEntries erases its literal keys.
  const values = parsed.values as RawOptions;
  const { context, efforts, enabled, installed, ...rest } = values;
  const normalized: Options = rest;
  if (command === 'model-set' && !values.model) fail('请用 --model 指定模型 ID');
  if (values.model && (values.model.length > 256 || /[\r\n\0]/.test(values.model))) fail('--model 需要有效的模型 ID');
  if (values.format && !API_FORMATS.some(format => format === values.format)) fail(`--format 只支持 ${API_FORMATS.join('、')}`);
  if (values['base-url']) {
    let url: URL;
    try { url = new URL(values['base-url']); } catch { fail('--base-url 需要有效的 HTTP(S) 地址'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
        values['base-url'].length > 2048 || /[\r\n\0]/.test(values['base-url']))
      fail('--base-url 需要 HTTP(S) 地址，不能包含凭证或查询参数');
  }
  if (context !== undefined) {
    if (!/^\d+$/.test(context) || Number(context) > 100_000_000) fail('--context 需要 0–100000000 的整数');
    normalized.context = Number(context);
  }
  if (values.effort && values.effort !== 'default' && !isEffort(values.effort)) fail('--effort 不是支持的思考强度');
  if (efforts) {
    const levels = efforts.split(',').map(value => value.trim());
    if (!levels.every(isEffort) || new Set(levels).size !== levels.length)
      fail('--efforts 需要以逗号分隔的有效思考强度，不能有空项或重复项');
    if (values.effort && values.effort !== 'default' && !levels.some(level => level === values.effort)) fail('--effort 不在指定的 --efforts 中');
    normalized.efforts = levels;
  }
  if (['cursor-plugin-show', 'cursor-plugin-update', 'cursor-plugin-remove'].includes(command) && !values.id) {
    fail('请用 --id 指定插件 ID');
  }
  if (values.id && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(values.id)) fail('--id 需要有效的小写插件 ID');
  if (values.dir?.includes('\0')) fail('--dir 需要有效的目录路径');
  for (const flag of ['enabled', 'installed'] as const) {
    if (values[flag] === undefined) continue;
    if (!['true', 'false'].includes(values[flag])) fail(`--${flag} 只接受 true 或 false`);
    normalized[flag] = values[flag] === 'true';
  }
  if (values.restore !== undefined && !/^(previous|[a-f0-9]{64})$/.test(values.restore)) {
    fail('--restore 需要 previous 或完整的 64 位版本摘要');
  }
  if (command === 'cursor-plugin-update' && enabled === undefined && installed === undefined && values.restore === undefined) {
    fail('cursor-plugin-update 需要指定 --enabled、--installed 或 --restore');
  }
  return normalized;
}
function secret(envName: string, fileOption: Extract<Flag, `${string}-file`>) {
  if (options[fileOption]) {
    try { return readFileSync(options[fileOption], 'utf8').trim(); }
    catch (error) { fail(`无法读取 --${fileOption} 指定的文件（${errorCode(error)}）`); }
  }
  return (process.env[envName] || '').trim();
}
type Models = import('../server/models.mjs').Models;
type PublicModel = Awaited<ReturnType<Models['publicConfig']>>;
type Catalog = Awaited<ReturnType<Models['catalog']>>;
type Status = {
  publicUrl: string;
  host?: { connected: boolean; waitingForExecutionNode?: boolean };
  model: Pick<PublicModel, 'apiFormat' | 'baseUrl' | 'model' | 'policy' | 'hasApiKey'> & {
    reload?: { status: string; message?: string };
  };
  devices?: { name: string; platform: string; kind: string; revokedAt?: number | null }[];
  pairingKeys?: unknown[];
};

// Mutations need the CSRF header; Origin is omitted so access through a tunnel or another address still works.
function api(path: '/admin/api/model'): Promise<PublicModel>;
function api(path: '/admin/api/status'): Promise<Status>;
function api(path: '/admin/api/session'): Promise<{ publicUrl?: string }>;
function api(path: '/admin/api/model/catalog', method: 'POST', body: unknown): Promise<Catalog>;
function api(path: '/admin/api/model/test', method: 'POST', body: unknown): Promise<{ ok?: boolean }>;
function api(path: '/admin/api/pairing-keys', method: 'POST', body: unknown): Promise<Record<string, unknown>>;
function api(path: string, method?: string, body?: unknown): Promise<unknown>;
async function api(path: string, method = 'GET', body?: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(origin + path, { method, redirect: 'manual', signal: AbortSignal.timeout(180_000),
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(method !== 'GET' ? { 'x-grokbot-csrf': '1' } : {}), ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined });
  } catch (error) { fail(`无法连接 ${origin}：${errorCode(error instanceof Error ? error.cause : undefined) ?? errorMessage(error)}`); }
  const set = response.headers.getSetCookie?.() ?? [];
  if (set.length) cookie = set.map(value => value.split(';')[0]).join('; ');
  const summary = `${method} ${path} → HTTP ${response.status}`;
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    fail(data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' && data.error.trim() ? `${summary} ${data.error}` : summary);
  }
  if (response.status === 204) return {};
  try { return await response.json(); } catch { fail(`${summary}：管理服务返回了无效响应`); }
}
async function login() {
  const password = secret('GROKBOT_ADMIN_PASSWORD', 'password-file');
  if (!password) fail('请设置 GROKBOT_ADMIN_PASSWORD 或使用 --password-file');
  await api('/admin/api/login', 'POST', { password });
}
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function loginForModel({ listing = false } = {}) {
  const apiKey = secret('MODEL_API_KEY', 'api-key-file');
  await login();
  const current = await api('/admin/api/model');
  const apiFormat = options.format ?? current.apiFormat;
  const baseUrl = options['base-url'] ?? current.baseUrl;
  // Listing does not depend on the model, but the Host validates a complete configuration.
  const model = options.model || current.model || (listing ? 'model-list' : '');
  if (!baseUrl) fail('请用 --base-url 指定模型接口地址');
  if (!model) fail('请用 --model 指定模型 ID');
  return { request: { apiFormat, baseUrl, model, apiKey, jevApiKey: '' }, current };
}
async function efforts(config: Awaited<ReturnType<typeof loginForModel>>['request']): Promise<{ efforts: string[]; contextWindowTokens?: number; source?: string }> {
  if (options.efforts) return { efforts: options.efforts };
  try {
    const { models } = await api('/admin/api/model/catalog', 'POST', config);
    const entry = models.find(item => item.id === config.model);
    if (entry) {
      return {
        efforts: entry.efforts,
        contextWindowTokens: entry.contextSource === 'provider' ? entry.contextWindowTokens : 0,
        source: entry.source,
      };
    }
    console.error(`提示：模型列表中没有 ${config.model}，改用内置参考值`);
  } catch (error) { console.error(`提示：读取模型列表失败（${errorMessage(error)}），改用内置参考值`); }
  return { efforts: effortLevels(config.model), source: 'reference' };
}

async function main() {
switch (command) {
  case 'session':
    print(await api('/admin/api/session'));
    break;
  case 'setup': {
    const setupKey = secret('GROKBOT_SETUP_KEY', 'setup-key-file');
    const password = secret('GROKBOT_ADMIN_PASSWORD', 'password-file');
    if (!setupKey) fail('请设置 GROKBOT_SETUP_KEY（容器内 /data/setup-key 的内容）');
    if (password.length < 12 || password.length > 128) fail('GROKBOT_ADMIN_PASSWORD 需要 12–128 位');
    await api('/admin/api/setup', 'POST', { setupKey, password });
    console.log('管理员已设置');
    break;
  }
  case 'status': {
    await login();
    const status = await api('/admin/api/status');
    print({ publicUrl: status.publicUrl, hostConnected: status.host?.connected, waitingForExecutionNode: status.host?.waitingForExecutionNode,
      model: { apiFormat: status.model.apiFormat, baseUrl: status.model.baseUrl, model: status.model.model,
        effort: status.model.policy?.effort, mode: status.model.policy?.mode, reload: status.model.reload?.status, hasApiKey: status.model.hasApiKey },
      devices: (status.devices ?? []).filter(device => !device.revokedAt).map(device => ({ name: device.name, platform: device.platform, kind: device.kind })),
      pendingPairingKeys: (status.pairingKeys ?? []).length });
    break;
  }
  case 'model-show':
    await login();
    print(await api('/admin/api/model'));
    break;
  case 'model-catalog': {
    const { request } = await loginForModel({ listing: true });
    const { models } = await api('/admin/api/model/catalog', 'POST', request);
    for (const item of models) {
      console.log(`${item.id}\t${item.efforts.join(',') || '-'}\t${item.contextSource === 'provider' ? item.contextWindowTokens : ''}`);
    }
    break;
  }
  case 'model-set': {
    const { request: base, current } = await loginForModel();
    const levels = await efforts(base);
    const effort = options.effort ?? 'default';
    if (effort !== 'default' && !levels.efforts.includes(effort))
      fail(`${base.model} 支持的思考强度为 [${levels.efforts.join(', ') || '无'}]；可用 --efforts 手动指定`);
    const activeProfileId = current.defaultRoute?.profileId ?? 'default';
    const activeProfile = (current.profiles ?? []).find(item => item.id === activeProfileId);
    const contextMode = options.context !== undefined
      ? 'manual'
      : (activeProfile?.contextMode === 'auto' ? 'auto' : undefined);
    const effortsMode = options.efforts !== undefined
      ? 'manual'
      : (activeProfile?.effortsMode === 'auto' ? 'auto' : undefined);
    const contextWindowTokens = Number(options.context ?? levels.contextWindowTokens ?? 0);
    const config = {
      ...base,
      contextWindowTokens,
      ...(contextMode ? { contextMode } : {}),
      ...(effortsMode ? { effortsMode } : {}),
      policy: {
        mode: 'manual',
        effort,
        classifierModel: 'jev-latest',
        models: [{
          id: base.model,
          efforts: levels.efforts,
          ...(effortsMode ? { effortsMode } : {}),
          ...(contextWindowTokens ? { contextWindowTokens } : options.context !== undefined ? { contextWindowTokens: 0 } : {}),
          ...(contextMode ? { contextMode } : {}),
        }],
        routes: Object.fromEntries(['routine', 'reasoning', 'expert'].map(tier => [tier, { model: base.model, effort: 'auto' }])),
      },
    };
    console.log(`测试 ${config.apiFormat} ${config.baseUrl} ${config.model} effort=${effort}（可用：${levels.efforts.join(',') || '无'}）`);
    const tested = await api('/admin/api/model/test', 'POST', config);
    if (tested?.ok !== true) fail('模型测试未确认成功，配置未保存');
    print(tested);
    if (options['test-only']) break;
    await api('/admin/api/model', 'PUT', config);
    console.log('已保存，等待 Host 应用（正在运行的任务结束后生效）…');
    for (let attempt = 0; attempt < 60; attempt++) {
      const status = await api('/admin/api/status');
      if (status.model.reload?.status === 'applied' && status.host?.connected) return console.log('已应用');
      if (status.host?.waitingForExecutionNode) return console.log('模型配置已保存；请在管理页的执行环境中连接独立执行节点后再开始聊天。');
      if (status.model.reload?.status === 'error') fail(`应用失败：${status.model.reload.message ?? '请查看 Host 日志'}`);
      await sleep(3000);
    }
    fail('3 分钟内未应用，请查看 Host 日志');
    break;
  }
  case 'pair': {
    await login();
    const pairing = await api('/admin/api/pairing-keys', 'POST', {});
    // Clients must enter the Host's public address, which may differ from the address used here.
    const { publicUrl } = await api('/admin/api/session');
    print({ ...pairing, hostUrl: publicUrl || origin });
    break;
  }
  case 'cursor-plugin-list':
    await login();
    print(await api('/admin/api/cursor-plugins'));
    break;
  case 'cursor-plugin-show':
    await login();
    print(await api(`/admin/api/cursor-plugins/${options.id}`));
    break;
  case 'cursor-plugin-install': {
    const dir = options.dir;
    if (!dir) fail('请用 --dir 指定本地 .cursor-plugin 目录');
    let pkg: Awaited<ReturnType<typeof import('../server/cursor-plugins.mjs').readCursorPluginDirectory>>;
    try {
      const { readCursorPluginDirectory } = await import('../server/cursor-plugins.mjs');
      pkg = await readCursorPluginDirectory(dir, { ...(options.id ? { id: options.id } : {}) });
    } catch (error) { fail(`读取插件目录失败：${errorMessage(error)}`); }
    await login();
    print(await api('/admin/api/cursor-plugins', 'POST', {
      id: pkg.id,
      enabled: !options.disabled,
      files: pkg.files.map(({ path, encoding, content }) => ({ path, encoding, content })),
    }));
    break;
  }
  case 'cursor-plugin-update':
    await login();
    print(await api(`/admin/api/cursor-plugins/${options.id}`, 'PATCH', {
      ...(options.enabled !== undefined ? { enabled: options.enabled } : {}),
      ...(options.installed !== undefined ? { installed: options.installed } : {}),
      ...(options.restore !== undefined ? { restore: options.restore } : {}),
    }));
    break;
  case 'cursor-plugin-remove':
    await login();
    print(await api(`/admin/api/cursor-plugins/${options.id}`, 'DELETE'));
    break;
  case 'cursor-plugin-sync':
    await login();
    print(await api('/admin/api/cursor-plugins/sync', 'POST', {}));
    break;
  case 'help': case '--help': case '-h':
    console.log(HELP);
    break;
}
}

try { options = parseOptions(); await main(); }
catch (error) {
  console.error(`错误：${error instanceof CliError ? error.message : error instanceof Error ? error.stack ?? error : error}`);
  process.exitCode = 1;
}
