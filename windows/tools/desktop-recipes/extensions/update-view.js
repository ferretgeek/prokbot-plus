
// Appended to the original 1.10.1 Updates module; c is its JSX runtime and the recipe imports the settings section.
function GrokLocalVersion() {
  return (0, c.jsx)(GrokSettingsSection, { children: (0, c.jsxs)('div', { style: {
    display: 'flex', alignItems: 'center', gap: 16, padding: '22px 20px', minWidth: 0,
  }, children: [
    (0, c.jsx)('img', { src: new URL('../../../local-client/icon.png', import.meta.url).href, alt: '', style: { width: 48, height: 48, flexShrink: 0 } }),
    (0, c.jsxs)('div', { style: { display: 'grid', gap: 5, flex: 1, minWidth: 0 }, children: [
      (0, c.jsx)('strong', { style: { fontWeight: 550, fontSize: 16 }, children: 'Grok Bot' }),
      (0, c.jsx)('span', { style: { opacity: .55, fontSize: 13 }, children: '1.10.1' }),
    ] }),
    (0, c.jsx)('span', { style: { fontSize: 12, opacity: .55, whiteSpace: 'nowrap' }, children: grokText('本地版', 'Local') }),
  ] }) });
}
