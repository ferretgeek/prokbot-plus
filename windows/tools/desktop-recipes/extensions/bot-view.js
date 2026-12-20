// Appended to the original 1.14.0 Bot settings module, whose cloud computer section shows this row.
// The recipe names its JSX runtime GrokJsx and imports the settings row, button and type styles.
// The Host page manages the Bot's computer.
function GrokRemoteDesktop() {
  return GrokJsx.jsx(GrokSettingsRow, {
    anchorId: null, label: grokText('Bot 的运行环境', 'Where your Bot runs'), variant: 'card',
    children: GrokJsx.jsx(GrokButton, { onClick: () => window.localBot.openManagement(), size: 'md', style: GrokType.sm, type: 'button', variant: 'secondary', children: grokText('管理', 'Manage') }),
  });
}
