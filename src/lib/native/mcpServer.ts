/**
 * Desktop-only, App-Store-safe client bridge for the opt-in Local Loopback MCP Server.
 *
 * In `app-store` builds, `LOCAL_MCP_BUILD_ENABLED` folds to `false` at build time
 * so all `mcp_server_*` Tauri invoke calls are dead-code eliminated from the bundle.
 */

import { invoke } from '@tauri-apps/api/core';
import { isAndroidRuntime, isIosRuntime, isTauriApp } from './tauriBridge';

export interface LocalMcpServerStatus {
  readonly running: boolean;
  readonly endpoint: string | null;
  readonly port: number | null;
  readonly token: string | null;
  readonly allowWrites: boolean;
}

const LOCAL_MCP_BUILD_ENABLED =
  typeof import.meta.env === 'undefined' || import.meta.env.MODE !== 'app-store';

const STOPPED_MCP_STATUS: LocalMcpServerStatus = Object.freeze({
  running: false,
  endpoint: null,
  port: null,
  token: null,
  allowWrites: false,
});

export function isLocalMcpSupported(): boolean {
  if (!LOCAL_MCP_BUILD_ENABLED) return false;
  if (!isTauriApp()) return false;
  return !isIosRuntime() && !isAndroidRuntime();
}

export async function getLocalMcpStatus(): Promise<LocalMcpServerStatus> {
  if (!LOCAL_MCP_BUILD_ENABLED || !isLocalMcpSupported()) {
    return STOPPED_MCP_STATUS;
  }
  return invoke<LocalMcpServerStatus>('mcp_server_status');
}

export async function startLocalMcpServer(options?: {
  port?: number;
  allowWrites?: boolean;
}): Promise<LocalMcpServerStatus> {
  if (!LOCAL_MCP_BUILD_ENABLED || !isLocalMcpSupported()) {
    throw new Error('mcp_desktop_only');
  }
  return invoke<LocalMcpServerStatus>('mcp_server_start', {
    port: options?.port ?? null,
    allowWrites: options?.allowWrites ?? false,
  });
}

export async function stopLocalMcpServer(): Promise<LocalMcpServerStatus> {
  if (!LOCAL_MCP_BUILD_ENABLED || !isLocalMcpSupported()) {
    return STOPPED_MCP_STATUS;
  }
  return invoke<LocalMcpServerStatus>('mcp_server_stop');
}

export function buildLocalMcpClientConfig(
  status: Pick<LocalMcpServerStatus, 'running' | 'endpoint' | 'token'>,
): string | null {
  if (!status.running) return null;
  const endpoint = status.endpoint?.trim();
  const token = status.token?.trim();
  if (!endpoint || !token) return null;

  return JSON.stringify(
    {
      mcpServers: {
        plip: {
          url: endpoint,
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      },
    },
    null,
    2,
  );
}
