
// Appended to the original 1.11.0 General settings module. Q, Z, J and Y are its JSX runtime,
// React, section and row (the same in every build); the recipe imports GrokToggle.
function GrokRealtimeVoiceSettings() {
  const [enabled, setEnabled] = Z.useState(false), [busy, setBusy] = Z.useState(true), [error, setError] = Z.useState('');
  Z.useEffect(() => {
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
  return Q.jsx(J, { anchorId: 'outside-settings', title: grokText('语音', 'Voice'), children: Q.jsx(Y, {
    anchorId: null, label, error: error || null, variant: 'card',
    children: Q.jsx(GrokToggle, { isChecked: enabled, isDisabled: busy, label, onToggle: toggle, size: 'md' }),
  }) });
}
