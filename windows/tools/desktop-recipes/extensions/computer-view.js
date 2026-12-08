
// Appended to the original 1.10.0 Computer settings module; h and d are its JSX runtime and
// section, and the recipe imports the row, button and type styles. The Host page manages the Bot's computer.
function GrokRemoteDesktop() {
  return (0, h.jsx)(d, { anchorId: 'bot-computer', title: grokText('远程桌面', 'Remote desktop'), children: (0, h.jsx)(GrokSettingsRow, {
    anchorId: null, label: grokText('Bot 的运行环境', 'Where your Bot runs'), variant: 'card',
    children: (0, h.jsx)(GrokButton, { onClick: () => window.localBot.openManagement(), size: 'md', style: GrokType.sm, type: 'button', variant: 'secondary', children: grokText('管理', 'Manage') }),
  }) });
}
