// Appended to the original 1.15.0 General settings module, whose Updates section shows this card:
// the local build has no updater. GrokJsx is the module's JSX runtime (see general-pane.js).
function GrokLocalVersion() {
  return GrokJsx.jsxs('div', { style: {
    display: 'flex', alignItems: 'center', gap: 16, padding: '22px 20px', minWidth: 0,
  }, children: [
    GrokJsx.jsx('img', { src: new URL('../../../local-client/icon.png', import.meta.url).href, alt: '', style: { width: 48, height: 48, flexShrink: 0 } }),
    GrokJsx.jsxs('div', { style: { display: 'grid', gap: 5, flex: 1, minWidth: 0 }, children: [
      GrokJsx.jsx('strong', { style: { fontWeight: 550, fontSize: 16 }, children: 'Grok Bot' }),
      GrokJsx.jsx('span', { style: { opacity: .55, fontSize: 13 }, children: '1.15.0' }),
    ] }),
    GrokJsx.jsx('span', { style: { fontSize: 12, opacity: .55, whiteSpace: 'nowrap' }, children: grokText('本地版', 'Local') }),
  ] });
}
