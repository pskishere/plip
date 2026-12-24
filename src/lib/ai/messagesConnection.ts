type ToolCall = { id: string; function: { name: string; arguments: string } };
type ChatBody = {
  model: string;
  stream?: boolean;
  messages: { role: string; content?: string | null; tool_calls?: ToolCall[]; tool_call_id?: string }[];
  tools?: { type: string; function: { name: string; description?: string; parameters?: unknown } }[];
};

export type MessagesResult = {
  id: string;
  model: string;
  content: ({ type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: unknown })[];
  stop_reason?: string;
  usage?: { input_tokens: number; output_tokens: number };
};

export function messagesFetch(
  base: string,
  complete: (input: {
    model: string;
    system: string;
    messages: { role: string; content: unknown[] }[];
    tools: { name: string; description?: string; input_schema: unknown }[];
  }, signal: AbortSignal) => Promise<MessagesResult>,
  invalidResponse: () => string,
): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== base + '/chat/completions' || request.method !== 'POST') {
      throw new Error(invalidResponse());
    }
    request.signal.throwIfAborted();
    const body = await request.json() as ChatBody;
    const messages: { role: string; content: unknown[] }[] = [];
    const system = body.messages.filter(message => message.role === 'system' || message.role === 'developer')
      .map(message => message.content ?? '').join('\n\n');
    for (const message of body.messages) {
      if (message.role === 'system' || message.role === 'developer') continue;
      const role = message.role === 'tool' ? 'user' : message.role;
      const content = message.role === 'tool'
        ? [{ type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content ?? '' }]
        : [
          ...(message.content ? [{ type: 'text', text: message.content }] : []),
          ...(message.tool_calls ?? []).map(call => ({
            type: 'tool_use', id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments || '{}'),
          })),
        ];
      if (!content.length) continue;
      const previous = messages.at(-1);
      if (previous?.role === role) previous.content.push(...content);
      else messages.push({ role, content });
    }
    const tools = body.tools?.filter(tool => tool.type === 'function').map(tool => ({
      name: tool.function.name, description: tool.function.description,
      input_schema: tool.function.parameters ?? { type: 'object', properties: {} },
    })) ?? [];
    let result: MessagesResult;
    try {
      result = await complete({ model: body.model, system, messages, tools }, request.signal);
    } catch (error) {
      request.signal.throwIfAborted();
      const message = error instanceof Error && error.message ? error.message : invalidResponse();
      return Response.json({ error: { message } }, { status: 400 });
    }
    request.signal.throwIfAborted();
    if (!Array.isArray(result.content)) throw new Error(invalidResponse());
    const content = result.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
    const calls = result.content.flatMap(part => part.type === 'tool_use' ? [{
      id: part.id, type: 'function' as const,
      function: { name: part.name, arguments: JSON.stringify(part.input ?? {}) },
    }] : []);
    const metadata = { id: result.id, model: result.model ?? body.model, created: Math.floor(Date.now() / 1000) };
    const finishReason = calls.length ? 'tool_calls' : result.stop_reason === 'max_tokens' ? 'length' : 'stop';
    const message = { role: 'assistant', content: content || null, ...(calls.length ? { tool_calls: calls } : {}) };
    if (!body.stream) {
      return Response.json({
        ...metadata, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: finishReason }],
        ...(result.usage && { usage: {
          prompt_tokens: result.usage.input_tokens, completion_tokens: result.usage.output_tokens,
          total_tokens: result.usage.input_tokens + result.usage.output_tokens,
        } }),
      });
    }
    const packet = (delta: object, finish_reason: string | null) =>
      'data: ' + JSON.stringify({ ...metadata, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
    const delta = {
      role: 'assistant', ...(content ? { content } : {}),
      ...(calls.length ? { tool_calls: calls.map((call, index) => ({ ...call, index })) } : {}),
    };
    return new Response(packet(delta, null) + packet({}, finishReason) + 'data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  };
}
