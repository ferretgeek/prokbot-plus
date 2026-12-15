
// Appended to the original 1.11.3 General settings module. Q, wt, Y and X are its JSX runtime,
// React, section and row (the same in every build); the recipe imports GrokToggle.
function GrokRealtimeVoiceSettings() {
  const [enabled, setEnabled] = wt.useState(false), [busy, setBusy] = wt.useState(true), [error, setError] = wt.useState('');
  wt.useEffect(() => {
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
  return Q.jsx(Y, { anchorId: 'outside-settings', title: grokText('语音', 'Voice'), children: Q.jsx(X, {
    anchorId: null, label, error: error || null, variant: 'card',
    children: Q.jsx(GrokToggle, { isChecked: enabled, isDisabled: busy, label, onToggle: toggle, size: 'md' }),
  }) });
}
