import { AppCoordinator } from './app/AppCoordinator';
import type { FireBootstrap } from './types';
import '../styles.css';

function fireParam(): string | null {
  const fire = new URLSearchParams(window.location.search).get('fire');
  return fire && /^irwin:[0-9a-fA-F-]{20,40}$/.test(fire) ? fire : null;
}

/** The generic map always uses a live IRWIN catalog; the landing page owns fire selection. */
function catalogUrl(fire: string | null): string {
  if (fire) return `./api/catalog?fire=${encodeURIComponent(fire)}`;
  window.location.replace('./');
  return './api/catalog?fire=invalid';
}

function readBootstrap(): FireBootstrap | null {
  const node = document.getElementById('fire-bootstrap');
  if (!node?.textContent) return null;
  try {
    return JSON.parse(node.textContent) as FireBootstrap;
  } catch {
    return null;
  }
}

const fire = fireParam();
new AppCoordinator(catalogUrl(fire), readBootstrap(), fire).start();

/** Keeps the map page and the last fire's data readable without a signal. Best effort. */
if ('serviceWorker' in navigator) {
  void navigator.serviceWorker.register('./sw.js').catch((error: unknown) => {
    console.warn('Offline support is unavailable.', error);
  });
}
