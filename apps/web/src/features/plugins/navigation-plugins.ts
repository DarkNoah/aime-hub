import type { PluginStatus } from '@app/plugin-sdk';

export function navigationPlugins(plugins: PluginStatus[], admin = false) {
  return plugins.flatMap((plugin) => {
    if (!plugin.enabled) return [];
    const pages = plugin.pages.filter(
      (page) => page.navigation && (page.access === 'admin') === admin,
    );
    const chatThreads = admin ? undefined : plugin.chatThreads;
    const groupChat = !admin && plugin.groupChat && plugin.workspace;
    return pages.length || chatThreads || groupChat
      ? [{ ...plugin, pages, chatThreads, groupChat }]
      : [];
  });
}
