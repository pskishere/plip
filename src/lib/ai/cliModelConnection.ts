import { Channel, invoke } from '@tauri-apps/api/core';
import type { AiSettings, ChatProvider, CliChatProvider } from '../../types/book';
import { translate, type Message } from '../i18n';
import {
  chatGptError,
  nativeModelFetch,
  retainToolHistory,
  supportsChatGptLogin,
  type ChatGptStatus,
  type NativeStreamCommand,
} from './chatgptConnection';

type CliAction = 'status' | 'connect' | 'cancel' | 'disconnect';

export const cliModelAccounts = {
  'kimi-account': {
    command: 'kimi_cli',
    streamCommand: 'kimi_cli_response' as NativeStreamCommand,
    errors: 'kimiCli',
    field: 'kimiModel',
    models: ['kimi-for-coding'],
  },
  'qwen-account': {
    command: 'qwen_cli',
    streamCommand: 'qwen_cli_response' as NativeStreamCommand,
    errors: 'qwenCli',
    field: 'qwenModel',
    models: ['qwen3.8-max'],
  },
  'mistral-account': {
    command: 'mistral_cli',
    streamCommand: 'mistral_cli_response' as NativeStreamCommand,
    errors: 'mistralCli',
    field: 'mistralModel',
    models: ['mistral-large-4-0', 'mistral-vibe-cli-latest'],
  },
} as const satisfies Record<CliChatProvider, {
  command: string;
  streamCommand: NativeStreamCommand;
  errors: string;
  field: keyof AiSettings;
  models: readonly string[];
}>;

export const cliModelBase = 'https://plip-model-cli.invalid/v1';

export function cliModelProvider(provider: ChatProvider | undefined): CliChatProvider | null {
  return provider && Object.hasOwn(cliModelAccounts, provider) ? provider as CliChatProvider : null;
}

export function cliAccount(provider: CliChatProvider, action: CliAction, onEvent?: (value: string) => void) {
  const events = new Channel<string>();
  if (onEvent) events.onmessage = onEvent;
  return invoke<ChatGptStatus>(`${cliModelAccounts[provider].command}_account`, { action, events });
}

export function getCliModels(provider: CliChatProvider) {
  return invoke<string[]>(`${cliModelAccounts[provider].command}_models`);
}

export function cliAccountError(provider: CliChatProvider, error: unknown) {
  const reason = String(error);
  if (reason === 'chatgptStorageUnavailable') return chatGptError(reason);
  const prefix = cliModelAccounts[provider].errors;
  const messages: Partial<Record<string, Message>> = {
    [`${prefix}Missing`]: '请先安装该厂商的官方命令行工具。',
    [`${prefix}Cancelled`]: '已取消模型账号授权。',
    [`${prefix}Busy`]: '正在处理模型账号授权。',
    [`${prefix}Reconnect`]: '请重新连接模型账号。',
    [`${prefix}Limit`]: '当前模型账号用量已达上限。',
    qwenCliSubscriptionRequired: '千问账号授权需要有效的 Plus 或 Pro 订阅。',
  };
  return translate(messages[reason] ?? '暂时无法连接模型账号，请重试。');
}

export function createCliModelFetch(provider: CliChatProvider): typeof fetch {
  const { streamCommand } = cliModelAccounts[provider];
  const mapError = (error: unknown) => cliAccountError(provider, error);
  return retainToolHistory((request, body) => {
    if (!supportsChatGptLogin() || request.url !== cliModelBase + '/chat/completions' || request.method !== 'POST') {
      throw new Error(translate('请在 Plip App 中连接此账号。'));
    }
    return nativeModelFetch(request, body, streamCommand, mapError);
  }, 'reasoning');
}
