import { posix } from 'node:path';
import { check } from './security.mjs';
import { isRecord, digest, packageId, packagePath, validateFiles, textField } from './package-files.mjs';
import { type ConnectorRow, validateConnector, connectorUrl } from './connectors-store.mjs';
import { assertPublicHttpsLiteral } from './connectors-net.mjs';

export const runnerDependencies: Readonly<Record<string, string>> = { '@modelcontextprotocol/sdk': '1.32.1', zod: '4.6.7' };
type Localized = NonNullable<ConnectorRow['localizedName']>;
type Runtime =
  | { kind: 'node-stdio'; entry: string }
  | ({ kind: 'remote-mcp' } & Pick<ConnectorRow, 'url' | 'transport' | 'auth'>)
  | { kind: 'skills-only' };
export type PluginPackage = ReturnType<typeof validatePlugin>;

function localized(value: unknown, max: number, label: string): Localized {
  if (typeof value === 'string') return { en: textField(value, max, label), 'zh-CN': value.trim() };
  check(isRecord(value), 400, `Invalid ${label}`);
  return {
    en: textField(value.en ?? value['zh-CN'], max, label),
    'zh-CN': textField(value['zh-CN'] ?? value.en, max, label),
  };
}

export function validatePlugin(input: unknown) {
  check(isRecord(input) && input.schemaVersion === 1 && (input.kind === 'grokbot-plugin' || input.kind === 'grokbot-app'), 400, 'Unsupported plugin format');
  const id = packageId(input.id);
  check(!['executor', 'preview', 'import', 'probe', 'app-builder'].includes(id), 400, 'Reserved plugin ID');
  const runtime = input.runtime ?? { kind: 'skills-only' };
  check(isRecord(runtime) && (runtime.kind === 'node-stdio' || runtime.kind === 'remote-mcp' || runtime.kind === 'skills-only'), 400, 'Unsupported plugin runtime');
  const files = runtime.kind === 'remote-mcp' && (input.files === undefined || (Array.isArray(input.files) && input.files.length === 0))
    ? []
    : validateFiles(input.files);
  const paths = new Map(files.map(file => [file.path, file]));
  const version = textField(input.version, 80, 'plugin version');
  check(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version), 400, 'Invalid plugin version');
  const name = localized(input.name, 100, 'plugin name');
  const description = localized(input.description, 2000, 'plugin description');
  const publisher = textField(input.publisher ?? 'Unknown', 100, 'publisher');
  const license = textField(input.license ?? 'UNLICENSED', 100, 'license');
  let icon: string | undefined;
  if (input.icon) {
    icon = packagePath(input.icon);
    const file = paths.get(icon);
    const ext = posix.extname(icon).slice(1).toLowerCase();
    check(file && ['png', 'jpg', 'jpeg', 'webp'].includes(ext) && file.bytes <= 250000, 400, 'Invalid plugin icon');
    const bytes = Buffer.from(file.content, file.encoding);
    check(ext === 'png' ? bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) :
      ext === 'webp' ? bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP' :
        bytes[0] === 255 && bytes[1] === 216, 400, 'Invalid plugin icon bytes');
  }
  let normalizedRuntime: Runtime = { kind: 'skills-only' };
  if (runtime.kind === 'node-stdio') {
    const entry = packagePath(runtime.entry);
    check(paths.has(entry) && /\.m?js$/.test(entry), 400, 'Plugin entry file is missing');
    normalizedRuntime = { kind: runtime.kind, entry };
  } else if (runtime.kind === 'remote-mcp') {
    const connector = validateConnector({ ...runtime, id, name: name.en, description: description.en });
    // Without a Client ID the Host registers itself (DCR) against whatever the package points at,
    // so those packages must name public HTTPS addresses. Packages with a Client ID keep the old rules.
    if (connector.auth.type === 'oauth2' && !connector.auth.clientId) {
      for (const [value, label] of [
        [connector.url, 'remote MCP URL'],
        [connector.auth.authorizationUrl, 'OAuth authorizationUrl'],
        [connector.auth.tokenUrl, 'OAuth tokenUrl'],
        [connector.auth.issuer, 'OAuth issuer'],
        [connector.auth.resource, 'OAuth resource'],
      ] as const) {
        if (value) assertPublicHttpsLiteral(value, label);
      }
    }
    normalizedRuntime = { kind: runtime.kind, url: connector.url, transport: connector.transport, auth: connector.auth };
    check(!(isRecord(runtime.auth) && runtime.auth.clientSecret), 400, 'Plugin packages must not contain credentials');
  }
  let auth: ConnectorRow['auth'] | undefined;
  if (input.auth) {
    check(runtime.kind === 'node-stdio' && isRecord(input.auth) && !input.auth.clientSecret, 400, 'Application packages must not contain authorization secrets');
    auth = validateConnector({ id, name: name.en, url: 'http://app.invalid/',
      auth: { ...input.auth, clientId: input.auth.clientId || 'unconfigured' } }).auth;
    if (auth.clientId === 'unconfigured') Reflect.deleteProperty(auth, 'clientId');
  }
  const dependencies = input.dependencies ?? {};
  check(isRecord(dependencies) &&
    Object.entries(dependencies).every(([name, version]) => runnerDependencies[name] === version), 400,
  'Bundle additional dependencies with your entry file; the runner provides the documented MCP SDK and Zod versions');
  const permissions = isRecord(input.permissions) ? input.permissions : {};
  const network = permissions.network ?? [];
  check(Array.isArray(network) && network.length <= 30 && (permissions.workspace === 'none' || permissions.workspace === undefined), 400, 'Invalid plugin permissions');
  const origins = network.map((value: unknown) => { const url = new URL(connectorUrl(value));
    check(url.pathname === '/', 400, 'Network permissions must be exact origins'); return url.origin; });
  const rawConfiguration = input.configuration ?? [];
  check(Array.isArray(rawConfiguration) && rawConfiguration.every(isRecord), 400, 'Invalid plugin configuration');
  const configuration: Record<string, unknown>[] = [...rawConfiguration];
  if (auth?.type === 'oauth2') for (const field of [
    { key: 'OAUTH_CLIENT_ID', name: 'OAuth Client ID', required: !auth.clientId, secret: false },
    { key: 'OAUTH_CLIENT_SECRET', name: 'OAuth Client Secret', required: false, secret: true },
  ]) if (!configuration.some(item => item.key === field.key)) configuration.push(field);
  check(configuration.length <= 30, 400, 'Invalid plugin configuration');
  const keys = new Set<string>();
  const fields = configuration.map(field => {
    check(typeof field.key === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(field.key) && !keys.has(field.key) &&
      !/^(NODE_|LD_|DYLD_|GROKBOT_|PATH$|HOME$|SHELL$)/.test(field.key), 400, 'Invalid configuration key'); keys.add(field.key);
    return { key: field.key, name: localized(field.name ?? field.key, 100, 'configuration label'),
      secret: field.secret === true, required: field.required === true };
  });
  check(runtime.kind === 'node-stdio' || !fields.length, 400, 'Remote MCP authorization uses its connector settings');
  const skills = input.skills ?? [];
  const skillIds = new Set<string>();
  check(Array.isArray(skills) && skills.length <= 50, 400, 'Invalid bundled skills');
  const bundled = skills.map((skill: unknown): {
    id: string; path: string; name: Localized; description: Localized; requiresTools: unknown[];
  } => {
    check(isRecord(skill), 400, 'Invalid bundled skill');
    const skillId = packageId(skill.id);
    const path = packagePath(skill.path);
    check(!skillIds.has(skillId) && posix.basename(path) === 'SKILL.md' && paths.get(path)?.encoding === 'utf8', 400, 'Invalid bundled skill');
    skillIds.add(skillId);
    const requiresTools: unknown = skill.requiresTools ?? [];
    check(Array.isArray(requiresTools) && requiresTools.length <= 100 && requiresTools.every((name: unknown) => /^[A-Za-z][\w.-]{0,100}$/.test(String(name))), 400, 'Invalid skill tool dependencies');
    return { id: skillId, path, name: localized(skill.name ?? skillId, 100, 'skill name'),
      description: localized(skill.description ?? description, 2000, 'skill description'), requiresTools };
  });
  check(runtime.kind !== 'skills-only' || bundled.length > 0, 400, 'Plugin has no tools or skills');
  return { schemaVersion: 1, kind: input.kind, id, version, name, description, publisher, license,
    ...(icon ? { icon } : {}), runtime: normalizedRuntime, ...(auth ? { auth } : {}), dependencies, permissions: { network: [...new Set(origins)], workspace: 'none' },
    configuration: fields, skills: bundled, files };
}

export const pluginDigest = (pkg: PluginPackage) => digest(JSON.stringify({ ...pkg, kind: 'grokbot-app' }));
export function bundledSkills(pkg: PluginPackage, enabled: boolean) {
  return pkg.skills.map(skill => {
    const prefix = posix.dirname(skill.path);
    const pathPrefix = prefix === '.' ? '' : `${prefix}/`;
    const name = typeof skill.name === 'string' ? skill.name : skill.name.en;
    const description = typeof skill.description === 'string' ? skill.description : skill.description.en;
    return { id: `p-${pkg.id.slice(0, 20)}-${skill.id.slice(0, 20)}-${digest(`${pkg.id}/${skill.id}`).slice(0, 8)}`,
      name, description,
      ...(typeof skill.name === 'object' && skill.name ? { localizedName: skill.name } : {}),
      ...(typeof skill.description === 'object' && skill.description ? { localizedDescription: skill.description } : {}),
      enabled,
      requiresTools: skill.requiresTools.map(tool => `mcp.${pkg.id}.${tool}`),
      files: pkg.files.filter(file => file.path.startsWith(pathPrefix)).map(file => ({ ...file, path: file.path.slice(pathPrefix.length) })) };
  });
}
export function pluginIcon(pkg: PluginPackage) {
  const file = pkg.files.find(file => file.path === pkg.icon); if (!file) return null;
  const ext = posix.extname(file.path).slice(1).replace('jpg', 'jpeg');
  return `data:image/${ext};base64,${Buffer.from(file.content, file.encoding).toString('base64')}`;
}

export function validatePluginConfiguration(pkg: PluginPackage, input: unknown, previous: Record<string, string> = {}, { requireAll = true } = {}) {
  check(isRecord(input), 400, 'Invalid plugin configuration');
  const allowed = new Set(pkg.configuration.map(field => field.key));
  check(Object.keys(input).every(key => allowed.has(key)), 400, 'Unknown plugin configuration field');
  return Object.fromEntries(pkg.configuration.map(field => {
    const value = input[field.key] === undefined ? previous[field.key] ?? '' : input[field.key];
    check(typeof value === 'string' && value.length <= 16384 && !value.includes('\0'), 400, 'Invalid plugin configuration value');
    check(!requireAll || !field.required || value, 400, `Required plugin setting: ${field.key}`);
    return [field.key, value];
  }));
}
