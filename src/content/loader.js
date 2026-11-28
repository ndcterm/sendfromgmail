// Content scripts cannot be modules, so load the real one.
(async () => {
  if (window.top !== window) return;
  const api = globalThis.browser ?? chrome;
  const { start } = await import(api.runtime.getURL('src/content/main.js'));
  start(api);
})();
