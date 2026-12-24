/**
 * Where each kind of asset lives inside the user's cloud app folder.
 *
 * The drive is organised by book: everything one book owns sits in one folder
 * named after that book. The name of a file never changed, only the folder it
 * sits in, so a drive an older build filled still works — a lookup falls back
 * to the flat root when the foldered copy is not there yet.
 *
 * The rules here mirror `src-tauri/src/cloud_paths.rs`.
 */

export const BOOKS_FOLDER = 'books';
export const GLOBAL_FOLDER = 'global';
export const TMP_FOLDER = 'tmp';

/** The file that carries the AI conversations of every device. */
export const AGENT_CONVERSATIONS_ASSET = 'plip-agent-v1.json';
/** The file that carries the shared collections. */
export const COLLECTIONS_ASSET = 'plip-collections-v1.json';

/** The first 32 hex digits of the SHA-256 of a book's id, its folder name. */
export async function bookHash(bookId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bookId));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
}

/** The 32 hex digits of the book hash inside an asset name, if it has one. */
function bookHashOf(assetName: string): string | null {
  const match = /[0-9a-f]{32}/i.exec(assetName);
  return match ? match[0] : null;
}

/** The path an asset lives at inside the app folder. */
export function assetPath(assetName: string): string {
  if (assetName.startsWith('plip-part-v1-') || assetName.startsWith('plip-parts-v1-')) {
    return `${TMP_FOLDER}/${assetName}`;
  }
  if (assetName === COLLECTIONS_ASSET || assetName.startsWith('plip-agent-v1')) {
    return `${GLOBAL_FOLDER}/${assetName}`;
  }
  const hash = bookHashOf(assetName);
  if (hash) return `${BOOKS_FOLDER}/${hash}/${assetName}`;
  return assetName;
}

/** The flat root path an asset used to live at, when it now lives in a folder. */
export function legacyPath(assetName: string): string | null {
  const path = assetPath(assetName);
  return path === assetName ? null : assetName;
}

/** Every path an asset may live at, newest first. */
export function candidatePaths(assetName: string): string[] {
  const legacy = legacyPath(assetName);
  return legacy ? [assetPath(assetName), legacy] : [assetPath(assetName)];
}

/** The folder of a book on the drive. */
export async function bookFolder(bookId: string): Promise<string> {
  return `${BOOKS_FOLDER}/${await bookHash(bookId)}`;
}

/** The path of one file inside a folder; an empty folder means the root. */
export function folderPath(folder: string, fileName: string): string {
  const trimmed = folder.replace(/^\/+|\/+$/g, '');
  return trimmed ? `${trimmed}/${fileName}` : fileName;
}

/** The pack id inside an offline-voice file name, if it is one. */
export function audiobookPackId(name: string): string | null {
  const rest = name.startsWith('plip-audiobook-v1-') ? name.slice('plip-audiobook-v1-'.length) : null;
  if (rest === null) return null;
  if (rest.endsWith('-manifest.json')) {
    const packId = rest.slice(0, -'-manifest.json'.length);
    return packId ? packId : null;
  }
  const split = rest.lastIndexOf('-ch');
  if (split <= 0) return null;
  const chapter = rest.slice(split + 3);
  if (!/^\d+\.plipaud$/.test(chapter)) return null;
  return rest.slice(0, split);
}

/** The book folder a path already lives in, when it is `books/<hash>/…`. */
export function bookFolderOfPath(path: string): string | null {
  const [root, hash] = path.split('/');
  if (root !== BOOKS_FOLDER || !hash || !/^[0-9a-f]{32}$/i.test(hash)) return null;
  return `${BOOKS_FOLDER}/${hash}`;
}

export interface ListedCloudFile {
  name: string;
  path: string;
  size: number;
  /** When the drive last wrote the file, `2026-01-02T03:04:05Z`. Empty if unknown. */
  modified?: string;
}

export interface LayoutChange {
  moves: { from: string; to: string }[];
  /** A newer copy of a whole file. The folder copy is removed, then this one moves in. */
  replaces: { from: string; to: string }[];
  /** Both copies of a book record hold edits, so they are combined. */
  merges: { from: string; to: string }[];
  removals: string[];
}

function desiredPath(file: ListedCloudFile, voiceFolders: Record<string, string>): string {
  const packId = audiobookPackId(file.name);
  if (packId) {
    const folder = voiceFolders[packId];
    return folder ? folderPath(folder, file.name) : file.path;
  }
  return assetPath(file.name);
}

/**
 * Which existing files move into their folder, and which flat copies are only
 * a duplicate of a file that is already there.
 *
 * A second copy is removed only when it is the same size.
 */
export function planLayout(files: ListedCloudFile[], voiceFolders: Record<string, string>): LayoutChange {
  const atHome = new Set<string>();
  const homeSize = new Map<string, number>();
  const homeModified = new Map<string, string>();
  for (const file of files) {
    const desired = desiredPath(file, voiceFolders);
    if (file.path === desired) {
      atHome.add(desired);
      homeSize.set(desired, file.size);
      homeModified.set(desired, file.modified ?? '');
    }
  }
  const moves: { from: string; to: string }[] = [];
  const replaces: { from: string; to: string }[] = [];
  const merges: { from: string; to: string }[] = [];
  const removals: string[] = [];
  const claimed = new Set<string>();
  for (const file of files) {
    const desired = desiredPath(file, voiceFolders);
    if (file.path === desired) continue;
    if (atHome.has(desired) || claimed.has(desired)) {
      const sameSize = homeSize.get(desired) === file.size;
      const homeTime = homeModified.get(desired) ?? '';
      const modified = file.modified ?? '';
      const older = modified !== '' && homeTime !== '' && modified <= homeTime;
      if (sameSize || older) {
        removals.push(file.path);
      } else if (modified > homeTime && homeTime !== '') {
        if (file.name.startsWith('plip-book-v2-') && file.name.endsWith('.json')) merges.push({ from: file.path, to: desired });
        else replaces.push({ from: file.path, to: desired });
      }
      continue;
    }
    moves.push({ from: file.path, to: desired });
    claimed.add(desired);
    homeSize.set(desired, file.size);
    homeModified.set(desired, file.modified ?? '');
  }
  return { moves, replaces, merges, removals };
}

/** Refuse a path that could reach outside the app folder. */
export function isSafePath(path: string): boolean {
  if (!path || path.length > 200) return false;
  return path.split('/').every((segment) =>
    segment.length > 0 && segment !== '.' && segment !== '..' && /^[A-Za-z0-9._-]+$/.test(segment));
}
