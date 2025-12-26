/* global chrome, browser */

// Background entry point.
// Chrome MV3 uses the service worker (declared in manifest.json).
// Firefox MV2 uses background scripts (manifest.firefox.json).
const api = typeof browser !== 'undefined' ? browser : chrome;

api.runtime.onInstalled.addListener(() => {
  console.log('[Jellyfin Sync/bg] installed');
});
