import { fetchWithTimeout } from '../network/fetch';
import {
  alertText,
  growthText,
  heatText,
  outsideText,
  parseSituation,
  passText,
  perimeterText,
  sizeText,
  type SituationView
} from './situationModel';

type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const MIN_REFRESH_MS = 120_000;
const EXPORTS = [
  { id: 'export-kmz-24', format: 'kmz', hours: 24 },
  { id: 'export-kmz-72', format: 'kmz', hours: 72 },
  { id: 'export-kml-24', format: 'kml', hours: 24 },
  { id: 'export-geojson-24', format: 'geojson', hours: 24 }
] as const;

function element<T extends HTMLElement>(root: Document, id: string): T {
  const found = root.getElementById(id);
  if (!found) throw new Error(`Missing required element #${id}`);
  return found as T;
}

/**
 * Situation section of the details panel plus an always-visible fire-weather banner.
 * Everything is written with textContent, so upstream text can never become markup.
 */
export class SituationPanel {
  private lastRefresh = 0;
  private pending: Promise<void> | null = null;
  private readonly section: HTMLElement;
  private readonly banner: HTMLElement;
  private readonly alertsList: HTMLUListElement;
  private readonly notesList: HTMLUListElement;

  constructor(
    private readonly fireId: string,
    private readonly root: Document = document,
    private readonly fetcher: Fetcher = fetchWithTimeout,
    private readonly clock: () => number = Date.now
  ) {
    this.section = element(root, 'situation');
    this.banner = element(root, 'fire-weather-banner');
    this.alertsList = element(root, 'situation-alerts');
    this.notesList = element(root, 'situation-notes');
    this.configureExports();
  }

  /** Reloads the summary, at most once per two minutes unless forced. */
  refresh(force = false): Promise<void> {
    if (this.pending) return this.pending;
    if (!force && this.clock() - this.lastRefresh < MIN_REFRESH_MS) return Promise.resolve();
    this.lastRefresh = this.clock();
    this.pending = this.load().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  render(view: SituationView): void {
    this.text('situation-size', sizeText(view));
    this.text('situation-perimeter', perimeterText(view));
    this.text('situation-pass', passText(view));
    this.text('situation-heat', heatText(view));
    this.text('situation-outside', outsideText(view));
    this.text('situation-growth', growthText(view));
    this.element('situation-outside').dataset.alert = String((view.heat.outside?.cellCount ?? 0) > 0);
    this.renderAlerts(view);
    this.renderList(this.notesList, view.notes);
    this.section.hidden = false;
  }

  private async load(): Promise<void> {
    const url = `./api/situation?fire=${encodeURIComponent(this.fireId)}`;
    try {
      const response = await this.fetcher(url, { cache: 'no-cache' });
      if (!response.ok) throw new Error(`Situation request returned ${response.status}`);
      const view = parseSituation(await response.json());
      if (response.headers.get('X-Offline-Copy') === '1') {
        view.notes.unshift(`Offline copy from ${view.generatedAt.slice(0, 16).replace('T', ' ')} UTC. Reconnect for current data.`);
      }
      this.render(view);
    } catch (error) {
      this.text('situation-outside', 'Situation summary unavailable right now');
      console.warn('Situation refresh failed.', error);
    }
  }

  private renderAlerts(view: SituationView): void {
    const fireAlerts = view.weather.alerts.filter((alert) => alert.fireWeather);
    const lines = view.weather.checked
      ? view.weather.alerts.map((alert) => alertText(alert))
      : ['NWS alerts could not be checked'];
    this.renderList(this.alertsList, lines.length > 0 ? lines : ['No active NWS alerts at the origin']);
    this.banner.hidden = fireAlerts.length === 0;
    this.banner.dataset.level = view.weather.redFlag ? 'red-flag' : 'watch';
    this.banner.textContent = fireAlerts.length > 0 ? alertText(fireAlerts[0]!) : '';
  }

  private renderList(list: HTMLUListElement, lines: readonly string[]): void {
    list.replaceChildren(...lines.map((line) => {
      const item = this.root.createElement('li');
      item.textContent = line;
      return item;
    }));
  }

  private configureExports(): void {
    const fire = encodeURIComponent(this.fireId);
    for (const entry of EXPORTS) {
      const link = this.element<HTMLAnchorElement>(entry.id);
      link.href = `./api/export?fire=${fire}&format=${entry.format}&hours=${entry.hours}`;
      link.setAttribute('download', '');
    }
  }

  private element<T extends HTMLElement = HTMLElement>(id: string): T {
    return element<T>(this.root, id);
  }

  private text(id: string, value: string): void {
    this.element(id).textContent = value;
  }
}
