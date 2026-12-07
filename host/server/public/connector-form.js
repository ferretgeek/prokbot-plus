import { t, html, locale } from './i18n.js';
import { $, errorText, filePicker } from './ui.js';
import { icon } from './icons.js';

const COMMON_URLS_HREF = locale === 'zh-CN'
  ? 'https://github.com/ferretgeek/prokbot-plus/blob/main/host/README.md#common-remote-mcp-urls'
  : 'https://github.com/ferretgeek/prokbot-plus/blob/main/host/README.en.md#common-remote-mcp-urls';

function probeStatusMessage(authType, supportsDcr) {
  if (authType === 'none') return t('探测完成：无需认证，确认信息后保存即可。');
  if (authType === 'bearer') return t('探测完成：需要 Bearer Token，保存后在授权时填写。');
  if (authType === 'oauth2') {
    return supportsDcr
      ? t('探测完成：已填入 OAuth 信息，支持动态注册（Client ID 可留空）。')
      : t('探测完成：已填入 OAuth 信息，此服务不支持动态注册，请手动填写 Client ID。');
  }
  return '';
}

export function createConnectorForm({ act, toast, api, onSave, getRedirectUri }) {
  const dialog = $('#connector-dialog');
  dialog.innerHTML = html(`<form id="connector-form">
    <div class="dialog-head"><h2 id="connector-form-title">添加应用</h2><button class="icon-btn" type="button" data-close aria-label="关闭应用编辑">${icon('close')}</button></div>
    <div class="dialog-body">
      <div class="field-grid"><label class="field">应用名称<input name="name" required maxlength="100" placeholder="你的应用名称" /></label><label class="field">应用 ID<input name="id" required maxlength="64" pattern="[a-z][a-z0-9_-]{0,63}" placeholder="my-app" spellcheck="false" /><span class="hint">小写字母、数字、短横线或下划线</span></label></div>
      <label class="field">说明<textarea name="description" rows="2" maxlength="1000" placeholder="说明这个应用提供的能力"></textarea></label>
      <div class="field-grid">
        <div class="field"><div class="field-head"><label for="connector-url">MCP 服务地址</label><a href="${COMMON_URLS_HREF}" target="_blank" rel="noopener noreferrer">常见服务地址</a></div><div class="inline-field"><input id="connector-url" name="url" type="url" required spellcheck="false" placeholder="https://app.example.com/mcp" data-private /><button id="connector-probe" type="button" class="btn">自动探测</button></div></div>
        <label class="field">连接协议<select name="transport"><option value="streamable-http">Streamable HTTP</option><option value="sse">SSE</option></select></label>
      </div>
      <p id="connector-probe-status" class="hint" hidden></p>
      <div class="field-grid"><label class="field">应用图标<input name="iconFile" type="file" accept="image/png,image/jpeg,image/webp" /><span class="hint">可选，最大 256 KiB。</span></label><label class="check"><input name="clearIcon" type="checkbox" />移除已有图标</label></div>
      <label class="field">认证方式<select name="authType"><option value="none">无需认证</option><option value="bearer">Bearer Token</option><option value="api-key">API Key</option><option value="oauth2">OAuth 2.0</option></select></label>
      <label id="connector-header-field" class="field" hidden>API Key 请求头<input name="headerName" placeholder="X-API-Key" spellcheck="false" /></label>
      <div id="connector-oauth-fields" class="dialog-group" hidden>
        <div class="field-grid"><label class="field">授权地址<input name="authorizationUrl" type="url" spellcheck="false" placeholder="https://app.example.com/oauth/authorize" /></label><label class="field">Token 地址<input name="tokenUrl" type="url" spellcheck="false" placeholder="https://app.example.com/oauth/token" /></label></div>
        <div class="field-grid"><label class="field">Client ID<input name="clientId" spellcheck="false" autocomplete="off" /><span class="hint">支持动态注册的服务可留空；不支持时请手动填写</span></label><label class="field">Client Secret<input name="clientSecret" type="password" autocomplete="new-password" placeholder="可选；留空保留已保存的值" /></label></div>
        <label class="check"><input name="clearClientSecret" type="checkbox" />清除已保存的 Client Secret</label>
        <div class="field-grid"><label class="field">授权范围<input name="scopes" spellcheck="false" placeholder="使用空格分隔，例如 read write" /></label><label class="field">资源地址<input name="resource" type="url" spellcheck="false" placeholder="可选" /></label></div>
        <label class="field">Host 回调地址<input name="redirectUri" readonly /><span class="hint">在应用中登记此回调地址</span></label>
      </div>
      <p id="connector-form-error" class="error" role="alert" hidden></p>
    </div>
    <div class="dialog-foot"><label class="check foot-check"><input name="enabled" type="checkbox" checked />启用应用</label><button type="button" class="btn" data-close>取消</button><button type="submit" class="btn btn-primary">保存应用</button></div>
  </form>`);
  const form = $('#connector-form');
  const probeButton = $('#connector-probe');
  const probeStatus = $('#connector-probe-status');
  const showIcon = filePicker(form.elements.iconFile);
  let editingId = null, originalIcon = null, discoveredIssuer = '', probeSupportsDcr = null, probeSeq = 0;
  function clearProbeStatus() {
    probeStatus.textContent = '';
    probeStatus.hidden = true;
  }
  function showAuth() {
    const type = form.elements.authType.value;
    $('#connector-header-field').hidden = type !== 'api-key';
    $('#connector-oauth-fields').hidden = type !== 'oauth2';
    form.elements.clientId.required = type === 'oauth2' && probeSupportsDcr === false;
    const manualOAuth = type === 'oauth2' && (Boolean(form.elements.clientId.value.trim()) || probeSupportsDcr === false);
    form.elements.authorizationUrl.required = manualOAuth;
    form.elements.tokenUrl.required = manualOAuth;
  }
  form.elements.authType.addEventListener('change', showAuth);
  form.elements.clientId.addEventListener('input', showAuth);
  form.elements.url.addEventListener('input', () => {
    probeSeq++;
    discoveredIssuer = '';
    probeSupportsDcr = null;
    clearProbeStatus();
    showAuth();
  });
  form.elements.transport.addEventListener('change', () => {
    probeSeq++;
    clearProbeStatus();
  });
  for (const key of ['authorizationUrl', 'tokenUrl']) {
    form.elements[key].addEventListener('input', () => { discoveredIssuer = ''; });
  }
  probeButton.addEventListener('click', () => {
    if (!form.elements.url.reportValidity()) return;
    const url = form.elements.url.value.trim();
    const seq = ++probeSeq;
    act(probeButton, async () => {
      $('#connector-form-error').hidden = true;
      clearProbeStatus();
      try {
        const result = await api('/admin/api/apps/probe', {
          method: 'POST',
          body: { url, transport: form.elements.transport.value },
        });
        if (seq !== probeSeq) return;
        if (result.transport) form.elements.transport.value = result.transport;
        const auth = result.auth || { type: 'none' };
        form.elements.authType.value = auth.type || 'none';
        if (auth.type === 'oauth2') {
          form.elements.authorizationUrl.value = auth.authorizationUrl || '';
          form.elements.tokenUrl.value = auth.tokenUrl || '';
          form.elements.scopes.value = (auth.scopes || []).join(' ');
          form.elements.resource.value = auth.resource || '';
          discoveredIssuer = auth.issuer || '';
          probeSupportsDcr = Boolean(result.supportsDcr);
        } else {
          discoveredIssuer = '';
          probeSupportsDcr = null;
        }
        showAuth();
        const message = probeStatusMessage(auth.type, result.supportsDcr);
        probeStatus.textContent = message;
        probeStatus.hidden = !message;
      } catch (error) {
        if (seq !== probeSeq) return;
        probeSupportsDcr = null;
        clearProbeStatus();
        errorText('#connector-form-error', error);
      }
    });
  });
  dialog.querySelectorAll('[data-close]').forEach(control => control.addEventListener('click', () => dialog.close()));
  dialog.addEventListener('close', () => { probeSeq++; form.elements.clientSecret.value = ''; form.elements.iconFile.value = ''; showIcon(); });
  form.addEventListener('submit', event => {
    event.preventDefault();
    act(form.querySelector('[type=submit]'), async () => {
      try {
        const value = name => form.elements[name].value.trim();
        const auth = { type: value('authType') };
        if (auth.type === 'api-key') auth.headerName = value('headerName') || 'X-API-Key';
        if (auth.type === 'oauth2') {
          for (const key of ['authorizationUrl', 'tokenUrl', 'clientId', 'resource']) if (value(key)) auth[key] = value(key);
          if (discoveredIssuer) auth.issuer = discoveredIssuer;
          auth.scopes = value('scopes').split(/[\s,]+/).filter(Boolean);
          if (form.elements.clearClientSecret.checked) auth.clientSecret = '';
          else if (value('clientSecret')) auth.clientSecret = value('clientSecret');
        }
        const body = { id: value('id'), name: value('name'), description: value('description'), url: value('url'),
          transport: value('transport'), enabled: form.elements.enabled.checked, auth, iconDataUrl: originalIcon };
        if (form.elements.clearIcon.checked) body.iconDataUrl = null;
        const file = form.elements.iconFile.files[0];
        if (file) {
          if (file.size > 256 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type))
            throw new Error(t('图标需要 256 KiB 以内的 PNG、JPEG 或 WebP 图片'));
          body.iconDataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(new Error(t('图标读取失败')));
            reader.readAsDataURL(file);
          });
        }
        await api(`/admin/api/apps${editingId ? `/${encodeURIComponent(editingId)}` : ''}`, { method: editingId ? 'PUT' : 'POST', body });
        dialog.close(); toast(t('应用已保存')); await onSave();
      } catch (error) { errorText('#connector-form-error', error); }
    });
  });
  return {
    open(connector) {
      probeSeq++;
      form.reset();
      editingId = connector?.id || null; originalIcon = connector?.iconDataUrl || null;
      probeSupportsDcr = null;
      form.elements.id.readOnly = Boolean(connector);
      $('#connector-form-error').hidden = true;
      clearProbeStatus();
      $('#connector-form-title').textContent = connector ? t('编辑应用') : t('添加应用');
      for (const key of ['id', 'name', 'description', 'url', 'transport']) form.elements[key].value = connector?.[key] || (key === 'transport' ? 'streamable-http' : '');
      form.elements.enabled.checked = connector?.enabled ?? true;
      const auth = connector?.auth || {};
      discoveredIssuer = auth.issuer || '';
      form.elements.authType.value = auth.type || 'none';
      for (const key of ['authorizationUrl', 'tokenUrl', 'clientId', 'headerName', 'resource']) form.elements[key].value = auth[key] || '';
      form.elements.scopes.value = (auth.scopes || []).join(' ');
      form.elements.redirectUri.value = getRedirectUri();
      form.elements.clientSecret.placeholder = auth.hasClientSecret || connector?.hasClientSecret ? t('已保存；留空保留') : t('可选，未保存');
      showAuth(); dialog.showModal(); form.elements.name.focus();
    },
    reset() { probeSeq++; dialog.close(); form.reset(); editingId = null; originalIcon = null; discoveredIssuer = ''; probeSupportsDcr = null; clearProbeStatus(); },
  };
}
