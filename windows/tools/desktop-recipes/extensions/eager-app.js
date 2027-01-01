
// Appended to the original 1.17.1 app module part that holds the Bot settings card (index.eager-app-3;
// 1.15.x kept it in index.eager-app-2). The recipe names its React, JSX runtime and multi-line Bot
// field (imported from index.eager-app-2) GrokReact, GrokJsx and GrokTextField and imports
// GrokDialog, GrokButton and the plain text input GrokInput. 1.15.0 has no
// single-line Bot field any more, so the title keeps its own draft in the original input.
// 1.17.0 opens the card from the Bot pane through GrokBotSettingsButton.
const GrokLibraryFiles = GrokReact.lazy(() => import(new URL(GROK_LIBRARY_CHUNK, import.meta.url).href)
  .then(module => ({ default: module.GrokLibraryFiles })));
function GrokTitleField({ value, onCommit }) {
  const [draft, setDraft] = GrokReact.useState(value);
  const focused = GrokReact.useRef(false), cancelled = GrokReact.useRef(false);
  GrokReact.useEffect(() => { if (!focused.current) setDraft(value); }, [value]);
  const commit = text => {
    const next = text.trim();
    if (cancelled.current || next.length === 0 || next === value.trim()) { cancelled.current = false; setDraft(value); return; }
    setDraft(next); onCommit(next);
  };
  return GrokJsx.jsx(GrokInput, {
    'aria-label': grokText('Bot 标题', 'Bot title'), placeholder: grokText('简短描述这个 Bot', 'Short description'), spellCheck: false, value: draft,
    onFocus: () => { focused.current = true; },
    onChange: event => setDraft(event.currentTarget.value),
    onBlur: event => { focused.current = false; commit(event.currentTarget.value); },
    onKeyDown: event => {
      if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.blur(); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelled.current = true; event.currentTarget.blur(); }
    },
  });
}
function GrokLocalSettings({ agent }) {
  const [filesOpen, setFilesOpen] = GrokReact.useState(false);
  const [error, setError] = GrokReact.useState('');
  const [saving, setSaving] = GrokReact.useState(false);
  const save = async fields => {
    setSaving(true); setError('');
    try { await window.localBot.updateProfile(agent.id, fields); }
    catch (failure) { setError(failure.message || grokText('保存失败，请重试。', 'Could not save. Try again.')); }
    finally { setSaving(false); }
  };
  const label = text => GrokJsx.jsx('div', { className: 'sand-1y1aw1k sand-jkvuk6 sand-mzvs34 sand-f159sx sand-1wm8ruf sand-10jubzo sand-1o0liin', children: text });
  const filesLabel = grokText('资料库文件', 'Library files');
  return GrokJsx.jsxs('div', { className: 'sand-agent-settings', style: { display: 'grid', gap: 12, marginTop: 8, padding: '0 8px 8px' }, children: [
    label(grokText('标题', 'Title')),
    GrokJsx.jsx(GrokTitleField, { value: agent.title ?? '', onCommit: title => save({ title }) }),
    label(grokText('指令', 'Instructions')),
    GrokJsx.jsx(GrokTextField, { ariaLabel: grokText('Bot 指令', 'Bot instructions'), isEditable: true, kind: 'description', value: agent.description ?? '', placeholder: grokText('这个 Bot 应遵循的指令', 'Instructions for this Bot'), onCommit: description => save({ description }) }),
    GrokJsx.jsx('button', { type: 'button', onClick: () => setFilesOpen(true), style: { border: '1px solid currentColor', borderRadius: 8, padding: '10px 12px', background: 'transparent', color: 'inherit', textAlign: 'left', cursor: 'pointer' }, children: filesLabel }),
    saving ? GrokJsx.jsx('p', { role: 'status', children: grokText('正在保存…', 'Saving…') }) : null,
    error ? GrokJsx.jsx('p', { role: 'alert', style: { color: '#f09b94' }, children: error }) : null,
    filesOpen ? GrokJsx.jsxs(GrokDialog.Root, { open: true, onOpenChange: setFilesOpen, size: 'lg', 'aria-label': filesLabel, children: [
      GrokJsx.jsx(GrokDialog.Header, { children: GrokJsx.jsx(GrokDialog.Title, { children: filesLabel }) }),
      GrokJsx.jsx(GrokDialog.CloseButton, {}),
      GrokJsx.jsx(GrokDialog.Body, { children: GrokJsx.jsx(GrokReact.Suspense, {
        fallback: GrokJsx.jsx('p', { role: 'status', children: grokText('正在读取资料库…', 'Loading library…') }),
        children: GrokJsx.jsx(GrokLibraryFiles, { agent }) }) }),
    ] }) : null,
  ] });
}
function GrokBotSettingsButton({ onClick }) {
  return GrokJsx.jsx(GrokButton, { onClick, size: 'sm', type: 'button', variant: 'secondary', children: grokText('设置', 'Settings') });
}
