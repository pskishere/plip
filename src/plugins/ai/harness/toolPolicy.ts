/**
 * Unified Tool Policy & Host Approval Engine for the Plip Reading Agent Harness.
 *
 * Classifies every tool into an explicit risk tier (`read`, `write-reversible`,
 * `high-risk`, `forbidden`), computes canonical argument hashes to prevent
 * approval tampering, and validates time-bounded approval tickets before side
 * effects execute.
 */

export type ToolRiskLevel = 'read' | 'write-reversible' | 'high-risk' | 'forbidden';

export interface ToolPolicyEntry {
  riskLevel: ToolRiskLevel;
  requiresApproval?: boolean;
  idempotentWrite?: boolean;
  description?: string;
}

export interface ToolApprovalRequest {
  ticketId: string;
  runId: string;
  toolCallId: string;
  toolName: string;
  riskLevel: ToolRiskLevel;
  args: Record<string, unknown>;
  canonicalArgsHash: string;
  summary: string;
  createdAt: number;
  expiresAt: number;
}

export interface ToolApprovalDecision {
  approved: boolean;
  ticketId: string;
  canonicalArgsHash: string;
  reason?: string;
  allowForSession?: boolean;
  decidedAt: number;
}

export type ToolApprovalHandler = (
  request: ToolApprovalRequest,
  signal?: AbortSignal
) => Promise<ToolApprovalDecision>;

export type ToolApprovalVerificationResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'denied' | 'ticket_mismatch' | 'args_mismatch' | 'expired';
      message: string;
    };

export const DEFAULT_APPROVAL_TTL_MS = 5 * 60 * 1000;

export const DEFAULT_PLIP_TOOL_POLICIES: Readonly<Record<string, ToolPolicyEntry>> = Object.freeze({
  // Read-only tools (no persistent side effects)
  list_library_books: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '列出本地书库与阅读进度',
  },
  rag_search_library: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '检索本地书库原文片段',
  },
  read_chapter_excerpt: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '读取指定章节原文内容',
  },
  get_book_overview: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '获取全书目录与章节脉络',
  },
  trace_term_in_book: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '追踪书中人物与概念脉络',
  },
  web_search: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '执行联网搜索',
  },
  web_fetch: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '读取公开网页内容',
  },
  search_book_source: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '在外部书源插件中检索书籍',
  },
  lookup_plugin_dictionary: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '调用词典插件查询释义',
  },
  get_reading_analytics: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '查看阅读时长与统计数据',
  },
  list_desktop_jobs: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '查看桌面后台任务列表',
  },
  get_webdav_sync_status: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '查看 WebDAV 同步连接状态',
  },
  search_my_notes: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '检索个人读书笔记与批注',
  },
  ask_user: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '向用户发起结构化澄清提问',
  },
  read_tool_artifact: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '分页或按关键词读取暂存的只读工具输出工件',
  },
  search_past_conversations: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '检索历史对话记录',
  },
  wiki_search_pages: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '检索本地知识维基页面',
  },
  wiki_read_page: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '读取本地知识维基页面内容',
  },
  wiki_list_index: {
    riskLevel: 'read',
    requiresApproval: false,
    idempotentWrite: false,
    description: '列出本地知识维基目录索引',
  },

  // Reversible local writes / UI controls
  create_reading_note: {
    riskLevel: 'write-reversible',
    requiresApproval: false,
    idempotentWrite: false,
    description: '创建读书笔记或批注',
  },
  wiki_write_page: {
    riskLevel: 'write-reversible',
    requiresApproval: false,
    idempotentWrite: false,
    description: '创建或更新本地知识维基页面',
  },
  wiki_flag_issue: {
    riskLevel: 'write-reversible',
    requiresApproval: false,
    idempotentWrite: false,
    description: '在知识维基中标记待核查或冲突问题',
  },
  open_book_passage: {
    riskLevel: 'write-reversible',
    requiresApproval: false,
    idempotentWrite: false,
    description: '打开并定位到阅读器章节段落',
  },
  control_audiobook: {
    riskLevel: 'write-reversible',
    requiresApproval: false,
    idempotentWrite: false,
    description: '控制语音听书播放与设置',
  },
  control_translation: {
    riskLevel: 'write-reversible',
    requiresApproval: false,
    idempotentWrite: false,
    description: '切换书籍双语对照翻译设置',
  },
  update_reading_appearance: {
    riskLevel: 'write-reversible',
    requiresApproval: false,
    idempotentWrite: false,
    description: '调整阅读排版字号与纸色主题',
  },

  // High-risk side effects (external quotas, deletions, compute jobs, exports)
  download_book_from_source: {
    riskLevel: 'high-risk',
    requiresApproval: true,
    idempotentWrite: true,
    description: '从外部书源下载书籍并导入书架',
  },
  clear_cloud_audiobook_pack: {
    riskLevel: 'high-risk',
    requiresApproval: true,
    idempotentWrite: true,
    description: '清除云端离线有声包',
  },
  enqueue_desktop_work: {
    riskLevel: 'high-risk',
    requiresApproval: true,
    idempotentWrite: true,
    description: '提交桌面后台计算任务',
  },
  export_notes_via_plugin: {
    riskLevel: 'high-risk',
    requiresApproval: true,
    idempotentWrite: true,
    description: '通过外部插件导出读书笔记',
  },
  import_article_to_library: {
    riskLevel: 'high-risk',
    requiresApproval: true,
    idempotentWrite: true,
    description: '将精选长文章或深度长推导入本地书架',
  },
});

/**
 * Deterministic canonical JSON serialization with sorted object keys and
 * omitted `undefined` object fields, suitable for fingerprinting and hashing.
 */
export function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (value === undefined) return 'null';
    if (typeof value === 'number' && !Number.isFinite(value)) return 'null';
    return JSON.stringify(value);
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableSerialize(v)}`).join(',')}}`;
}

// Pure-JS FIPS 180-4 SHA-256 (works synchronously in both browser webviews and Node.js).
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function sha256Hex(input: string): string {
  const utf8 = new TextEncoder().encode(input);
  const bitLen = utf8.length * 8;
  const paddedLen = Math.ceil((utf8.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(utf8);
  padded[utf8.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('');
}

/**
 * Deterministic cryptographic hash over tool name + canonically serialized arguments.
 * Used to bind host approval tickets to exact invocation arguments.
 */
export function canonicalArgsHash(
  toolName: string,
  args: Record<string, unknown>
): string {
  return `sha256:${sha256Hex(`${toolName}:${stableSerialize(args)}`)}`;
}

/**
 * Resolves the effective policy for a tool.
 * Unknown custom tools default conservatively to `'write-reversible'` unless
 * explicitly overridden.
 */
export function resolveToolPolicy(
  toolName: string,
  overrides?: Partial<Record<string, Partial<ToolPolicyEntry>>>
): ToolPolicyEntry {
  const base: ToolPolicyEntry = DEFAULT_PLIP_TOOL_POLICIES[toolName] ?? {
    riskLevel: 'write-reversible',
    requiresApproval: false,
    idempotentWrite: false,
  };
  const override = overrides?.[toolName];
  if (!override) {
    return { ...base };
  }
  const riskLevel = override.riskLevel ?? base.riskLevel;
  const requiresApproval =
    override.requiresApproval !== undefined
      ? override.requiresApproval
      : riskLevel === 'high-risk'
        ? true
        : riskLevel === 'read' || riskLevel === 'forbidden'
          ? false
          : base.requiresApproval ?? false;
  const idempotentWrite =
    override.idempotentWrite !== undefined
      ? override.idempotentWrite
      : riskLevel === 'high-risk'
        ? true
        : base.idempotentWrite ?? false;

  return {
    ...base,
    ...override,
    riskLevel,
    requiresApproval,
    idempotentWrite,
  };
}

let ticketSeq = 0;

function generateTicketId(now: number): string {
  ticketSeq += 1;
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `apr_${globalThis.crypto.randomUUID()}`;
  }
  return `apr_${now.toString(36)}_${ticketSeq.toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Builds a time-bounded, argument-bound approval request ticket for a tool call.
 */
export function createToolApprovalRequest(params: {
  runId: string;
  toolCallId: string;
  toolName: string;
  riskLevel: ToolRiskLevel;
  args: Record<string, unknown>;
  summary?: string;
  now?: number;
  ttlMs?: number;
  ticketId?: string;
}): ToolApprovalRequest {
  const createdAt = params.now ?? Date.now();
  const ttlMs = params.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
  const argsHash = canonicalArgsHash(params.toolName, params.args);
  const policyDesc = DEFAULT_PLIP_TOOL_POLICIES[params.toolName]?.description;
  const summary =
    params.summary ??
    (policyDesc ? `${policyDesc} (${params.toolName})` : `执行工具 ${params.toolName}`);

  return {
    ticketId: params.ticketId ?? generateTicketId(createdAt),
    runId: params.runId,
    toolCallId: params.toolCallId,
    toolName: params.toolName,
    riskLevel: params.riskLevel,
    args: params.args,
    canonicalArgsHash: argsHash,
    summary,
    createdAt,
    expiresAt: createdAt + ttlMs,
  };
}

/**
 * Verifies a host approval decision against the original request ticket.
 * Rejects unapproved decisions, ticket mismatches, tampered argument hashes,
 * and expired tickets.
 */
export function verifyApprovalDecision(
  request: ToolApprovalRequest,
  decision: ToolApprovalDecision | null | undefined,
  now = Date.now()
): ToolApprovalVerificationResult {
  if (!decision || decision.approved !== true) {
    return {
      ok: false,
      reason: 'denied',
      message: decision?.reason?.trim() || '用户已拒绝该高风险操作，未执行任何变更。',
    };
  }
  if (decision.ticketId !== request.ticketId) {
    return {
      ok: false,
      reason: 'ticket_mismatch',
      message: '审批凭证编号不匹配，已拒绝执行该操作。',
    };
  }
  if (decision.canonicalArgsHash !== request.canonicalArgsHash) {
    return {
      ok: false,
      reason: 'args_mismatch',
      message: '工具参数哈希与已审批内容不一致，已拦截执行以防止参数篡改。',
    };
  }
  if (!Number.isFinite(now) || now > request.expiresAt) {
    return {
      ok: false,
      reason: 'expired',
      message: '审批凭证已过期，请重新确认后再执行该操作。',
    };
  }
  return { ok: true };
}
