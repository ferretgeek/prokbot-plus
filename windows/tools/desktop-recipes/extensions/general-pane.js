
// Appended to the original 1.14.0 General settings module. The recipe names its JSX runtime, React,
// settings section and settings row GrokJsx, GrokReact, GrokSection and GrokRow and imports GrokToggle.
function GrokRealtimeVoiceSettings() {
  const [enabled, setEnabled] = GrokReact.useState(false), [busy, setBusy] = GrokReact.useState(true), [error, setError] = GrokReact.useState('');
  GrokReact.useEffect(() => {
    let alive = true;
    void window.localBot.getVoicePreference().then(value => { if (alive) { setEnabled(value === true); setBusy(false); } })
      .catch(() => { if (alive) setError(grokText('无法读取设置', 'Could not load setting')); });
    const release = window.localBot.onVoicePreferenceChanged(value => { if (alive) setEnabled(value === true); });
    return () => { alive = false; release(); };
  }, []);
  const toggle = async () => {
    setBusy(true); setError('');
    try { setEnabled(await window.localBot.setVoicePreference(!enabled)); }
    catch { setError(grokText('无法保存设置', 'Could not save setting')); }
    finally { setBusy(false); }
  };
  const label = grokText('实时语音（实验性）', 'Realtime voice (Experimental)');
  return GrokJsx.jsx(GrokSection, { anchorId: 'outside-settings', title: grokText('语音', 'Voice'), children: GrokJsx.jsx(GrokRow, {
    anchorId: null, label, error: error || null, variant: 'card',
    children: GrokJsx.jsx(GrokToggle, { isChecked: enabled, isDisabled: busy, label, onToggle: toggle, size: 'md' }),
  }) });
}
