import { invoke } from '@tauri-apps/api/core';
import type { AgentMessage, AiChatMessage, Annotation, Bookmark } from '../../types/book';
import { isTauriApp } from '../native/tauriBridge';
import {
  decodeNativeEntry,
  decodeNativeRows,
  getKV,
  notifyLocalLibraryMutation,
  openDB,
  reqToPromise,
  STORES,
  txDone,
  type NativeJsonBytes,
  type NativeJsonRows,
} from './dbCore';

export function sortAnnotations(items: Annotation[]): Annotation[] {
  return items.sort((a, b) => {
    if (a.chapterIndex !== b.chapterIndex) return a.chapterIndex - b.chapterIndex;
    if (a.blockIndex !== b.blockIndex) return a.blockIndex - b.blockIndex;
    return a.startOffset - b.startOffset;
  });
}

export async function getAnnotationsForBook(bookId: string): Promise<Annotation[]> {
  if (isTauriApp()) {
    const rows = await invoke<NativeJsonRows>('db_get_annotations', { bookId });
    return sortAnnotations(decodeNativeRows<Annotation>(rows));
  }

  const db = await openDB();
  const tx = db.transaction(STORES.ANNOTATIONS, 'readonly');
  const index = tx.objectStore(STORES.ANNOTATIONS).index('bookId');
  const items = await reqToPromise<Annotation[]>(index.getAll(IDBKeyRange.only(bookId)));
  return sortAnnotations(items);
}

export async function getAllAnnotations(): Promise<Annotation[]> {
  if (isTauriApp()) {
    const rows = await invoke<NativeJsonRows>('db_get_annotations', { bookId: null });
    return decodeNativeRows<Annotation>(rows)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  const db = await openDB();
  const tx = db.transaction(STORES.ANNOTATIONS, 'readonly');
  const items = await reqToPromise<Annotation[]>(tx.objectStore(STORES.ANNOTATIONS).getAll());
  return items.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function saveAnnotation(annotation: Annotation): Promise<void> {
  if (isTauriApp()) {
    await invoke('db_save_annotation', {
      id: annotation.id,
      bookId: annotation.bookId,
      dataJson: JSON.stringify(annotation),
    });
    notifyLocalLibraryMutation('annotation.updated', annotation.bookId);
    return;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.ANNOTATIONS, 'readwrite');
  tx.objectStore(STORES.ANNOTATIONS).put(annotation);
  await txDone(tx);
  notifyLocalLibraryMutation('annotation.updated', annotation.bookId);
}

export async function deleteAnnotation(id: string): Promise<void> {
  if (isTauriApp()) {
    await invoke('db_delete_annotation', { id });
    notifyLocalLibraryMutation('annotation.updated');
    return;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.ANNOTATIONS, 'readwrite');
  tx.objectStore(STORES.ANNOTATIONS).delete(id);
  await txDone(tx);
  notifyLocalLibraryMutation('annotation.updated');
}

export async function getBookmarksForBook(bookId: string): Promise<Bookmark[]> {
  if (isTauriApp()) {
    const rows = await invoke<NativeJsonRows>('db_get_bookmarks', { bookId });
    return decodeNativeRows<Bookmark>(rows)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  const db = await openDB();
  const tx = db.transaction(STORES.BOOKMARKS, 'readonly');
  const index = tx.objectStore(STORES.BOOKMARKS).index('bookId');
  const items = await reqToPromise<Bookmark[]>(index.getAll(IDBKeyRange.only(bookId)));
  return items.sort((a, b) => b.createdAt - a.createdAt);
}

export async function getAllBookmarks(): Promise<Bookmark[]> {
  if (isTauriApp()) {
    const rows = await invoke<NativeJsonRows>('db_get_bookmarks', { bookId: null });
    return decodeNativeRows<Bookmark>(rows)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  const db = await openDB();
  const tx = db.transaction(STORES.BOOKMARKS, 'readonly');
  const items = await reqToPromise<Bookmark[]>(tx.objectStore(STORES.BOOKMARKS).getAll());
  return items.sort((a, b) => b.createdAt - a.createdAt);
}

export async function saveBookmark(bookmark: Bookmark): Promise<void> {
  if (isTauriApp()) {
    await invoke('db_save_bookmark', {
      id: bookmark.id,
      bookId: bookmark.bookId,
      dataJson: JSON.stringify(bookmark),
    });
    notifyLocalLibraryMutation('bookmark.updated', bookmark.bookId);
    return;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.BOOKMARKS, 'readwrite');
  tx.objectStore(STORES.BOOKMARKS).put(bookmark);
  await txDone(tx);
  notifyLocalLibraryMutation('bookmark.updated', bookmark.bookId);
}

export async function deleteBookmark(id: string): Promise<void> {
  if (isTauriApp()) {
    await invoke('db_delete_bookmark', { id });
    notifyLocalLibraryMutation('bookmark.updated');
    return;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.BOOKMARKS, 'readwrite');
  tx.objectStore(STORES.BOOKMARKS).delete(id);
  await txDone(tx);
  notifyLocalLibraryMutation('bookmark.updated');
}

export async function getAiChat(bookId: string): Promise<AiChatMessage[]> {
  if (isTauriApp()) {
    const raw = await invoke<NativeJsonBytes | string | null>('db_get_ai_chat', { bookId });
    return decodeNativeEntry<AiChatMessage[]>(raw) ?? [];
  }

  const db = await openDB();
  const tx = db.transaction(STORES.AI_CHATS, 'readonly');
  const row = await reqToPromise<{ bookId: string; messages: AiChatMessage[] } | undefined>(
    tx.objectStore(STORES.AI_CHATS).get(bookId),
  );
  return row?.messages ?? [];
}

export async function saveAiChat(bookId: string, messages: AiChatMessage[]): Promise<void> {
  if (isTauriApp()) {
    await invoke('db_save_ai_chat', {
      bookId,
      dataJson: JSON.stringify(messages),
    });
    return;
  }

  const db = await openDB();
  const tx = db.transaction(STORES.AI_CHATS, 'readwrite');
  tx.objectStore(STORES.AI_CHATS).put({ bookId, messages });
  await txDone(tx);
}

const GLOBAL_AGENT_CHAT_KEY = '__global_agent__';

export async function getAgentHistory(): Promise<AgentMessage[]> {
  if (isTauriApp()) {
    const raw = await invoke<NativeJsonBytes | string | null>('db_get_ai_chat', { bookId: GLOBAL_AGENT_CHAT_KEY });
    return decodeNativeEntry<AgentMessage[]>(raw) ?? [];
  }
  const saved = await getKV<AgentMessage[]>(GLOBAL_AGENT_CHAT_KEY);
  return saved ?? [];
}
