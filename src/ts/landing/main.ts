import { startLandingPage } from './controller';

void startLandingPage(document, fetch);

// The same worker the map registers: keeps the incident list and map page readable offline.
if ('serviceWorker' in navigator) {
  void navigator.serviceWorker.register('./sw.js').catch(() => undefined);
}
