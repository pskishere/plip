import { Channel, invoke } from '@tauri-apps/api/core';
import { chatGptError, type ChatGptStatus } from './chatgptConnection';
import { localizeLabel, translate } from '../i18n';
import { isTauriApp } from '../native/tauriBridge';
import { messagesFetch, type MessagesResult } from './messagesConnection';
import { webModelChat, webModelError } from './webModelConnection';

export const miniMaxModels = ['MiniMax-M3.1-Flash', 'MiniMax-M3'] as const;
export const miniMaxSdkBase = 'https://api.minimax.io/v1';

export const getMiniMaxModels = () => invoke<string[]>('minimax_models');

export function miniMaxAccount(action: 'status' | 'connect' | 'cancel' | 'disconnect', region?: 'global' | 'cn', onCode?: (code: string) => void) {
  const events = new Channel<string>();
  if (onCode) events.onmessage = onCode;
  return invoke<ChatGptStatus>('minimax_account', { action, region, events });
}

export function miniMaxError(reason: unknown) {
  switch (String(reason)) {
    case 'miniMaxCancelled': return translate('已取消 MiniMax 授权。');
    case 'miniMaxCliMissing': return translate('请先安装 MiniMax 官方 CLI。');
    case 'miniMaxBusy': return translate('正在处理 MiniMax 授权。');
    case 'miniMaxReconnect': return translate('请重新连接 MiniMax。');
    case 'miniMaxLimit': return translate('MiniMax 用量已达上限。');
    case 'chatgptStorageUnavailable': return chatGptError(reason);
    default: return translate('暂时无法连接 MiniMax，请重试。');
  }
}

export const miniMaxFetch = messagesFetch(miniMaxSdkBase, async ({ model, system, messages, tools }, signal) => {
  if (!isTauriApp()) {
    try {
      return await webModelChat<MessagesResult>('minimax', {
        model, messages, max_tokens: 4096, stream: false,
        ...(system && { system }),
        ...(tools.length && { tools }),
      }, signal);
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(localizeLabel(webModelError(error)));
    }
  }
  try {
    return await invoke('minimax_chat', {
      model, messages: [...(system ? [{ role: 'system', content: system }] : []), ...messages], tools,
    });
  } catch (error) {
    throw new Error(miniMaxError(error));
  }
}, () => miniMaxError('miniMaxUnavailable'));
