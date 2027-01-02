import { invoke } from '@tauri-apps/api/core';
import { translate } from '../i18n';
import { chatGptError, type ChatGptStatus } from './chatgptConnection';
import { messagesFetch } from './messagesConnection';

export const claudeAccount = (action: 'status' | 'connect' | 'cancel' | 'disconnect') =>
  invoke<ChatGptStatus>('claude_account', { action });

export const getClaudeModels = () => invoke<string[]>('claude_models');

export function claudeError(reason: unknown) {
  switch (String(reason)) {
    case 'claudeCliMissing': return translate('请先安装 Claude 官方 ant CLI。');
    case 'claudeCancelled': return translate('已取消 Claude 授权。');
    case 'claudeBusy': return translate('正在处理 Claude 授权。');
    case 'claudeReconnect': return translate('请重新连接 Claude。');
    case 'claudeEnrollmentRequired': return translate('请让 Claude Console 管理员开通此设备的授权。');
    case 'claudeLimit': return translate('Claude 用量已达上限。');
    case 'chatgptStorageUnavailable': return chatGptError(reason);
    default: return translate('暂时无法连接 Claude，请重试。');
  }
}

export const claudeSdkBase = 'https://api.anthropic.com/v1';

export const claudeFetch = messagesFetch(claudeSdkBase, async (request) => {
  try {
    return await invoke('claude_chat', request);
  } catch (error) {
    throw new Error(claudeError(error));
  }
}, () => claudeError('claudeUnavailable'));
