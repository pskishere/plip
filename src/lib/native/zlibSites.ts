import sites from '../../../shared/zlib-sites.json';

export const zlibSites = sites;
export const defaultZlibSite = sites[0];
const storageKey = 'plip.zlib.site';

export function loadZlibSite(): string {
  try {
    const site = localStorage.getItem(storageKey);
    if (site && sites.includes(site)) return site;
  } catch {
    // The current tab can still switch sites without persistent storage.
  }
  return defaultZlibSite;
}

export function saveZlibSite(site: string) {
  try {
    localStorage.setItem(storageKey, site);
  } catch {
    // Keep the selection in memory for this visit.
  }
}
