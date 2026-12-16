import { bookFileType } from './lib/parsers/bookFormats';
import { parseTitleAndAuthorFromFilename, pickCoverTheme } from './lib/parsers/coverGenerator';
import { translate } from './lib/i18n';
import { READING_STATS_ENABLED, ZLIBRARY_ENABLED } from './lib/distribution';
import { uid } from './lib/utils';
import type { PendingBookImport } from './components/bookshelf/ShelfBookCards';

export type AppTab = 'shelf' | 'search' | 'news' | 'agent' | 'notes' | 'profile';
export type AiSettingsPanel = 'chat' | 'knowledge' | 'tasks' | 'news';
export type ImportFailure = { name: string; reason: string };

export const ZLIB_LOGIN_HASH = '#/search/login';

export function pendingBookImport(name: string, title?: string, author?: string): PendingBookImport {
  const kind = bookFileType(name);
  const guessed = parseTitleAndAuthorFromFilename(name);
  const displayTitle = title || guessed.title;
  const displayAuthor = author || guessed.author;
  return {
    id: uid('import'),
    name,
    progress: 0,
    status: translate("等待导入"),
    cover: kind && {
      title: displayTitle,
      author: displayAuthor,
      format: kind.format,
      coverTheme: pickCoverTheme(displayTitle + displayAuthor),
    },
  };
}

export function isZLibraryRoute(hash: string) {
  return hash === '#/search' || hash === '#/shelf/search' || hash === ZLIB_LOGIN_HASH;
}

export function readAppTab(): AppTab {
  const path = window.location.hash.slice(2);
  if (ZLIBRARY_ENABLED && isZLibraryRoute(window.location.hash)) return 'search';
  if (path === 'news') return 'news';
  if (path === 'agent') return 'agent';
  if (path === 'notes') return 'notes';
  if (path === 'profile' || path.startsWith('profile/')) return 'profile';
  return 'shelf';
}

export function readProfileSection(): 'stats' | 'settings' {
  if (!READING_STATS_ENABLED) return 'settings';
  return window.location.hash.slice(2).startsWith('profile/') ? 'settings' : 'stats';
}

export function readAiSettingsPanel(): AiSettingsPanel | undefined {
  const panel = window.location.hash.split('/')[3];
  if (
    window.location.hash.startsWith('#/profile/settings/') &&
    (panel === 'chat' || panel === 'knowledge' || panel === 'tasks' || panel === 'news')
  ) {
    return panel;
  }
}
