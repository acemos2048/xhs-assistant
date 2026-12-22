// 点扩展图标直接在侧边栏打开面板，不弹 popup
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch(() => {
    /* 低版本 Chrome 不支持，靠下面的 onClicked 兜底 */
  });

// 兜底：setPanelBehavior 失败时，点击图标手动打开侧边栏
chrome.action.onClicked.addListener((tab) => {
  if (!tab || !tab.windowId) return;
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {
    /* 需要用户手势，这里已是点击触发，一般不会失败 */
  });
});
