import { Channel, invoke } from '@tauri-apps/api/core';
import { translate } from '../i18n';
import { isIosDevice } from '../iosKeyboard';
import { isTauriApp } from '../native/tauriBridge';

export function isMobileModelApp() {
  return isTauriApp() && (isIosDevice() || /Android/i.test(navigator.userAgent));
}

export function supportsDesktopModelAccounts() {
  return isTauriApp() && !isMobileModelApp();
}

export const supportsChatGptLogin = isTauriApp;

export type ChatGptStatus = { connected: boolean; email: string | null; enrollmentCode?: string | null };

export const chatGptAccount = (action: 'status' | 'connect' | 'cancel' | 'disconnect') =>
  invoke<ChatGptStatus>('chatgpt_account', { action });

export const getChatGptModels = () => invoke<string[]>('chatgpt_models');

export const isGeminiConfigured = () => invoke<boolean>('gemini_configured');
export const geminiAccount = (action: 'status' | 'connect' | 'cancel' | 'disconnect') =>
  invoke<ChatGptStatus>('gemini_account', { action });
export const getGeminiModels = () => invoke<string[]>('gemini_models');

export function geminiError(error: unknown) {
  switch (String(error)) {
    case 'geminiCancelled': return translate('已取消 Gemini 授权。');
    case 'geminiReconnect': return translate('请重新连接 Gemini。');
    case 'geminiPermissionRequired': return translate('这个 Google 账号无法访问 Gemini 项目。');
    case 'geminiRevocationUnconfirmed': return translate('本机已断开连接。请在 Google 账号中撤销授权。');
    case 'geminiLimit': return translate('Gemini 用量已达上限。');
    case 'chatgptStorageUnavailable': return chatGptError(error);
    default: return translate('暂时无法连接 Gemini，请重试。');
  }
}

export function chatGptError(error: unknown) {
  const code = error instanceof Error ? error.message : String(error);
  switch (code) {
    case 'chatgptCancelled': return translate('已取消 ChatGPT 授权。');
    case 'chatgptReconnect': return translate('请重新连接 ChatGPT。');
    case 'chatgptBusy': return translate('正在处理 ChatGPT 授权。');
    case 'chatgptPermissionRequired': return translate('请授权 Plip 使用你的 ChatGPT 套餐。');
    case 'chatgptStorageUnavailable': return translate('无法访问系统凭据存储。');
    case 'chatgptLimit': return translate('ChatGPT 用量已达上限。');
    case 'chatgptRevocationUnconfirmed': return translate('本机已断开连接。请在 ChatGPT 设置中撤销授权。');
    default: return translate('暂时无法连接 ChatGPT，请重试。');
  }
}

type ResponseEvent = { type: 'start' } | { type: 'chunk'; data: number[] } | { type: 'end' };

export const GEMINI_SDK_BASE = 'https://aiplatform.googleapis.com/v1';
type RequestBody = Record<string, unknown>;

export type NativeStreamCommand =
  | 'chatgpt_response'
  | 'gemini_response'
  | 'kimi_cli_response'
  | 'qwen_cli_response'
  | 'mistral_cli_response';

export async function nativeModelFetch(
  request: Request,
  body: unknown,
  command: NativeStreamCommand,
  showError: (error: unknown) => string = command === 'chatgpt_response' ? chatGptError : geminiError,
) {
  request.signal.throwIfAborted();
  return new Promise<Response>((resolve, reject) => {
    const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    const events = new Channel<ResponseEvent>();
    let started = false;
    let done = false;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const cancelNative = () => { void invoke('chatgpt_cancel_response', { requestId }).catch(() => {}); };
    const finish = (error?: unknown) => {
      if (done) return;
      done = true;
      request.signal.removeEventListener('abort', abort);
      if (error !== undefined) {
        if (started) controller.error(error);
        else reject(error);
      } else {
        controller.close();
      }
    };
    const abort = () => {
      finish(request.signal.reason ?? new DOMException('Aborted', 'AbortError'));
      cancelNative();
    };
    const stream = new ReadableStream<Uint8Array>({
      start(value) { controller = value; },
      cancel() {
        done = true;
        request.signal.removeEventListener('abort', abort);
        cancelNative();
      },
    });
    events.onmessage = event => {
      if (done) return;
      if (event.type === 'start') {
        started = true;
        resolve(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }));
      } else if (event.type === 'chunk') {
        controller.enqueue(Uint8Array.from(event.data));
      } else {
        finish();
      }
    };
    request.signal.addEventListener('abort', abort, { once: true });
    void invoke(command, { requestId, body, events }).catch(error => {
      if (done) return;
      const message = showError(error);
      if (started) {
        finish(new Error(message));
        return;
      }
      const code = String(error);
      const status = code.endsWith('Reconnect') ? 401
        : code.endsWith('PermissionRequired') || code === 'qwenCliSubscriptionRequired' ? 403
        : code.endsWith('Limit') ? 429 : 503;
      finish();
      resolve(new Response(JSON.stringify({ error: { message } }), {
        status, headers: { 'content-type': 'application/json' },
      }));
    });
  });
}

export const chatGptFetch: typeof fetch = async (input, init) => {
  if (!supportsChatGptLogin()) throw new Error(translate('请在 Plip App 中连接 ChatGPT。'));
  const request = new Request(input, init);
  if (request.url !== 'https://api.openai.com/v1/responses' || request.method !== 'POST') {
    throw new Error(chatGptError('chatgptUnavailable'));
  }
  return nativeModelFetch(request, await request.json(), 'chatgpt_response');
};

type WireToolCall = {
  id?: string;
  index?: number;
  extra_content?: { google?: { thought_signature?: string } };
};

type ToolHistoryMessage = { role?: string; tool_calls?: WireToolCall[]; reasoning_content?: string };

// Preserve provider-specific fields that the SDK drops when normalizing tool calls.
export function retainToolHistory(
  send: (request: Request, body: RequestBody) => Promise<Response>,
  mode: 'gemini' | 'reasoning',
): typeof fetch {
  const signatures = new Map<string, string>();
  const reasoningById = new Map<string, string>();
  return async (input, init) => {
    const request = new Request(input, init);
    const body = await request.json() as RequestBody & { messages?: ToolHistoryMessage[] };
    for (const message of body.messages ?? []) {
      if (message.role !== 'assistant') continue;
      for (const call of message.tool_calls ?? []) {
        if (!call.id) continue;
        if (mode === 'gemini') {
          const signature = signatures.get(call.id);
          if (signature) call.extra_content = { google: { thought_signature: signature } };
        } else {
          const reasoning = reasoningById.get(call.id);
          if (reasoning !== undefined) message.reasoning_content = reasoning;
        }
      }
    }
    const response = await send(request, body);
    if (!response.ok || !response.body) return response;
    if (body.stream !== true) {
      const result = await response.clone().json().catch(() => null) as { choices?: { message?: ToolHistoryMessage }[] } | null;
      const message = result?.choices?.[0]?.message;
      for (const call of message?.tool_calls ?? []) {
        if (!call.id) continue;
        const signature = call.extra_content?.google?.thought_signature;
        if (mode === 'gemini' && typeof signature === 'string') signatures.set(call.id, signature);
        if (mode === 'reasoning' && typeof message?.reasoning_content === 'string') {
          reasoningById.set(call.id, message.reasoning_content);
        }
      }
      return response;
    }
    const decoder = new TextDecoder();
    const ids = new Map<number, string>();
    let reasoning = '';
    let pending = '';
    function saveReasoning() {
      if (mode !== 'reasoning' || !reasoning) return;
      for (const id of ids.values()) reasoningById.set(id, reasoning);
    }
    function remember(line: string) {
      if (!line.startsWith('data:')) return;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') return;
      let event: { choices?: { delta?: ToolHistoryMessage; finish_reason?: string | null }[] };
      try { event = JSON.parse(data) as typeof event; } catch { return; }
      const choice = event.choices?.[0];
      const delta = choice?.delta;
      if (mode === 'reasoning' && typeof delta?.reasoning_content === 'string') reasoning += delta.reasoning_content;
      for (const call of delta?.tool_calls ?? []) {
        const index = call.index ?? 0;
        if (call.id) ids.set(index, call.id);
        const id = ids.get(index);
        const signature = call.extra_content?.google?.thought_signature;
        if (id && typeof signature === 'string') signatures.set(id, signature);
      }
      if (choice?.finish_reason) saveReasoning();
    }
    const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        pending += decoder.decode(chunk, { stream: true });
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        lines.forEach(remember);
        controller.enqueue(chunk);
      },
      flush() {
        remember(pending + decoder.decode());
        saveReasoning();
      },
    }));
    return new Response(stream, { headers: response.headers, status: response.status });
  };
}

export function createGeminiFetch(): typeof fetch {
  return retainToolHistory((request, body) => {
    if (!supportsChatGptLogin() || request.url !== GEMINI_SDK_BASE + '/chat/completions' || request.method !== 'POST') {
      throw new Error(geminiError('geminiUnavailable'));
    }
    return nativeModelFetch(request, body, 'gemini_response');
  }, 'gemini');
}
