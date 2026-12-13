import { t } from './i18n.js';
import { $, node, empty, date, type PageContext, errorMessage } from './ui.js';

import type { DeviceState } from './devices.js';

export type NotificationApi = {
  (path: '/admin/api/notification-settings', options: { method: 'PUT'; body: { frequency: string } }): Promise<{ frequency: string }>;
  (path: '/admin/api/notifications'): Promise<{ items: { title: string; body: string; createdAt: string }[] }>;
  (path: '/admin/api/notifications/test', options: { method: 'POST'; body: { agentId: string } }): Promise<unknown>;
};

export function createNotifications({ api, toast, busy, refresh }: PageContext<NotificationApi>) {
  const frequency = $<HTMLSelectElement>('#notification-frequency');
  let saving = false;
  let selected = 'every-reply';
  function status(state: DeviceState) {
    if (!saving) frequency.value = selected = state.notifications.frequency ?? 'every-reply';
    const enabled = state.devices.filter(device => !device.revokedAt && device.push?.provider === 'bark' && device.push.enabled).length;
    $('#bark-status').textContent = enabled ? t('{0} 台设备启用', enabled) : t('尚无设备启用');
  }
  frequency.addEventListener('change', async () => {
    const previous = selected; saving = true;
    try {
      await busy(frequency, async () => {
        const result = await api('/admin/api/notification-settings', { method: 'PUT', body: { frequency: frequency.value } });
        frequency.value = selected = result.frequency; toast(t('已保存'));
      });
    } catch (error) { frequency.value = selected = previous; toast(errorMessage(error), true); }
    finally { saving = false; }
  });
  async function loadEvents() {
    const { items } = await api('/admin/api/notifications');
    if (!items.length) return $('#notification-list').replaceChildren(empty(t('暂时没有通知'), t('选择一个会话，发送测试通知。')));
    $('#notification-list').replaceChildren(...items.map(entry => {
      const row = node('div', 'item notification-row');
      const copy = node('div', 'item-copy');
      const time = node('time', 'item-meta', date(entry.createdAt));
      copy.append(node('span', 'item-title', entry.title), node('p', 'item-desc', entry.body));
      time.dateTime = entry.createdAt;
      row.append(copy, time);
      return row;
    }));
  }
  $<HTMLButtonElement>('#test-notification').addEventListener('click', () => busy($<HTMLButtonElement>('#test-notification'), async () => {
    try {
      await api('/admin/api/notifications/test', { method: 'POST', body: { agentId: $<HTMLSelectElement>('#device-test-agent').value } });
      toast(t('测试通知已保存并发送给在线客户端'));
      await refresh(); await loadEvents();
    } catch (error) { toast(errorMessage(error), true); }
  }));
  return { status, loadEvents, load: loadEvents };
}
