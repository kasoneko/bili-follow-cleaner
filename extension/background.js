const dashboard = chrome.runtime.getURL("dashboard.html");
let opening = false;

async function openDashboard() {
  const contexts = await chrome.runtime.getContexts?.({
    contextTypes: ["TAB"],
    documentUrls: [dashboard]
  }).catch(() => []);
  const existing = contexts?.find(({ tabId }) => tabId >= 0);
  if (existing) {
    try {
      await chrome.tabs.update(existing.tabId, { active: true });
      await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
      return;
    } catch {
      // The dashboard tab may have just closed.
    }
  }
  await chrome.tabs.create({ url: dashboard });
}

chrome.action.onClicked.addListener(async () => {
  if (opening) return;
  opening = true;
  try {
    await openDashboard();
  } finally {
    opening = false;
  }
});
