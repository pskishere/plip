import { translate } from "../../lib/i18n";
import type { BookMeta, LocalTtsModelVariant, LocalTtsQuality, TtsSettings } from "../../types/book";
import type { TranslationLanguage } from "../../lib/ai/translationTypes";
import type { DesktopComputeJob } from "../../lib/media/desktopComputeJobs";
import { formatAudiobookQuality } from "../../lib/media/resourceMeta";
import { isQwen3LocalVoice, resolveLocalPlaybackVoice } from "../../lib/audio/localVoices";
import { narrationVoice, supportsLocalZipVoice } from "../../lib/audio/edgeVoices";

export interface OfflineAudiobookPackParams {
  language: TranslationLanguage | null;
  engine: 'local_zipvoice' | 'edge';
  voice: string;
  quality?: LocalTtsQuality;
  modelVariant?: LocalTtsModelVariant;
}

export interface OfflineAudiobookPackSectionProps {
  embeddedInTab?: boolean;
  book: BookMeta;
  ttsSettings: TtsSettings;
  localTtsSupported?: boolean;
  localTtsModelVariant?: LocalTtsModelVariant;
  localTtsQwen3Supported?: boolean;
  narrationLanguage: TranslationLanguage | null;
  activeLanguage?: string | null;
  voiceLabel: string;
  onApplyPackParams?: (params: OfflineAudiobookPackParams) => void;
}

export interface UseOfflineAudiobookStateOptions {
  enabled?: boolean;
  book: BookMeta;
  ttsSettings: TtsSettings;
  localTtsSupported?: boolean;
  localTtsModelVariant?: LocalTtsModelVariant;
  narrationLanguage: TranslationLanguage | null;
  activeLanguage?: string | null;
  voiceLabel: string;
  onApplyPackParams?: (params: OfflineAudiobookPackParams) => void;
}

export type AudiobookPackBadgeStatus = 'offline' | 'generating' | 'partial' | 'cloud';

export interface VoicePackBadgeInfo {
  status: AudiobookPackBadgeStatus;
  exactQuality: boolean;
  downloaded: number;
  total: number;
  quality?: LocalTtsQuality;
}

export interface BookAudiobookPackEntry {
  packId: string;
  language: string | null;
  engine: string;
  voice: string;
  voiceLabel: string;
  quality?: string;
  modelVariant?: string;
  localBytes: number;
  totalBytes: number;
  downloaded: number;
  total: number;
  complete: boolean;
  isLocal: boolean;
  hasCloud: boolean;
  jobId?: string;
  jobStatus?: DesktopComputeJob['status'];
  isCurrent: boolean;
  status: AudiobookPackBadgeStatus;
}

export const TTS_CONTROL_GRID_CLASS =
  'grid grid-cols-[auto_minmax(0,15.5rem)] items-center justify-between gap-x-3 gap-y-2';
export const TTS_CONTROL_LABEL_CLASS =
  'text-xs font-medium text-[var(--plip-ink-soft)]';
export const TTS_SEGMENTED_TRACK_CLASS =
  'grid w-full items-center gap-[2px] rounded-[calc(var(--plip-control-radius-sm)+2px)] bg-[var(--plip-ctrl-fill)] p-[2px] text-[length:var(--plip-control-font-sm)]';
export const TTS_SEGMENTED_BUTTON_BASE_CLASS =
  'plip-press-control plip-nav-hit plip-segmented-hit relative inline-flex h-[calc(var(--plip-control-h-sm)-4px)] min-w-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--plip-control-radius-sm)] px-2 text-[length:var(--plip-control-font-sm)] leading-snug transition-colors focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-[var(--plip-accent)]';
export const TTS_SEGMENTED_BUTTON_ACTIVE_CLASS =
  'cursor-pointer bg-[var(--plip-surface)] font-medium text-[var(--plip-ink)] shadow-[var(--plip-elev-ctrl)] dark:bg-[color-mix(in_srgb,var(--plip-surface)_84%,white_16%)]';
export const TTS_SEGMENTED_BUTTON_INACTIVE_CLASS =
  'cursor-pointer font-medium text-[var(--plip-ink-muted)] [@media(hover:hover)]:hover:text-[var(--plip-ink)]';
export const TTS_SEGMENTED_BUTTON_DISABLED_CLASS =
  'cursor-not-allowed font-medium text-[var(--plip-ink-muted)] opacity-40';
export const TTS_VOICE_BADGE_BASE_CLASS =
  'inline-flex items-center rounded-full px-2.5 py-[3px] text-[11px] font-medium leading-tight tabular-nums';

const PACK_STATUS_RANK: Record<AudiobookPackBadgeStatus, number> = {
  offline: 4,
  generating: 3,
  partial: 2,
  cloud: 1,
};

export function packStatusDotClass(status: AudiobookPackBadgeStatus, muted = false): string {
  if (status === 'generating') {
    return muted
      ? 'bg-[var(--plip-accent)]/60 motion-safe:animate-pulse'
      : 'bg-[var(--plip-accent)] motion-safe:animate-pulse';
  }
  if (status === 'cloud') {
    return muted
      ? 'bg-[var(--plip-info)]/50'
      : 'bg-[var(--plip-info)]/85';
  }
  return muted
    ? 'bg-[var(--plip-success)]/50'
    : 'bg-[var(--plip-success)]/85';
}

export function formatPackStatusLabel(
  status: AudiobookPackBadgeStatus,
  downloaded?: number,
  total?: number,
): string {
  if (status === 'offline') return translate('已离线');
  if (status === 'generating') {
    return total && total > 0
      ? translate('制作中 {done}/{total}', { done: downloaded ?? 0, total })
      : translate('制作中');
  }
  if (status === 'partial') {
    return total && total > 0
      ? translate('已离线 {done}/{total}', { done: downloaded ?? 0, total })
      : translate('已离线');
  }
  return translate('云端');
}

export function formatVoicePackBadge(info: VoicePackBadgeInfo): string {
  if (!info.exactQuality && info.quality) {
    const qualityLabel = formatAudiobookQuality(info.quality);
    const shortStatus =
      info.status === 'generating'
        ? translate('制作中')
        : info.status === 'cloud'
          ? translate('云端')
          : translate('已离线');
    return qualityLabel ? `${qualityLabel} · ${shortStatus}` : shortStatus;
  }
  return formatPackStatusLabel(info.status, info.downloaded, info.total);
}

export function voicePackBadgeClass(info: VoicePackBadgeInfo, rowActive: boolean): string {
  if (!info.exactQuality) {
    return rowActive
      ? 'bg-[var(--plip-surface)] text-[var(--plip-ink-soft)] shadow-[var(--plip-elev-ctrl)]'
      : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)]';
  }
  if (info.status === 'offline' || info.status === 'partial') {
    return 'bg-[var(--plip-success-soft)] text-[var(--plip-success-ink)]';
  }
  if (info.status === 'generating') {
    return rowActive
      ? 'bg-[var(--plip-surface)] text-[var(--plip-accent)] shadow-[var(--plip-elev-ctrl)]'
      : 'bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)]';
  }
  return rowActive
    ? 'bg-[var(--plip-surface)] text-[var(--plip-ink-soft)] shadow-[var(--plip-elev-ctrl)]'
    : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)]';
}

export function formatEdgeVoiceFallbackLabel(voiceId: string): string {
  const match = /^([a-z]{2,3}-[A-Z]{2})(?:-[a-z]+)?-([A-Za-z0-9]+?)(?:Multilingual)?Neural$/i.exec(voiceId);
  if (match) {
    return `${match[2]} (${match[1]})`;
  }
  return voiceId;
}

export function normalizeQuality(quality?: string | null): LocalTtsQuality {
  if (quality === 'fast' || quality === 'high') return quality;
  return 'balanced';
}

export function resolvePackBadgeStatus(pack: {
  complete: boolean;
  isLocal: boolean;
  downloaded: number;
  hasCloud: boolean;
  jobStatus?: DesktopComputeJob['status'];
}): AudiobookPackBadgeStatus {
  if (pack.jobStatus === 'pending' || pack.jobStatus === 'running') {
    return 'generating';
  }
  if (pack.complete && pack.isLocal) {
    return 'offline';
  }
  if (pack.isLocal && pack.downloaded > 0) {
    return 'partial';
  }
  return 'cloud';
}

export function matchesPackSelection(
  candidate: {
    packId?: string | null;
    language?: string | null;
    engine?: string | null;
    voice?: string | null;
    quality?: string | null;
  },
  selection: {
    packId: string;
    language: TranslationLanguage | null;
    engine: 'local_zipvoice' | 'edge';
    voice: string;
    quality: LocalTtsQuality;
  },
): boolean {
  if (candidate.packId && candidate.packId === selection.packId) return true;
  if ((candidate.language ?? null) !== (selection.language ?? null)) return false;
  if (candidate.engine !== selection.engine) return false;
  if (candidate.voice !== selection.voice) return false;
  if (selection.engine === 'local_zipvoice') {
    return normalizeQuality(candidate.quality) === selection.quality;
  }
  return true;
}

export function pickBestPack(packs: BookAudiobookPackEntry[]): BookAudiobookPackEntry | null {
  let best: BookAudiobookPackEntry | null = null;
  for (const pack of packs) {
    if (!best || PACK_STATUS_RANK[pack.status] > PACK_STATUS_RANK[best.status]) {
      best = pack;
    }
  }
  return best;
}

export function isQwen3Pack(pack: { modelVariant?: string; voice?: string }): boolean {
  return pack.modelVariant === 'qwen3' || isQwen3LocalVoice(pack.voice);
}

export function normalizeSelectableLocalVariant(variant?: LocalTtsModelVariant): 'fp32' | 'qwen3' {
  return variant === 'qwen3' ? 'qwen3' : 'fp32';
}

export function resolveDefaultEngine(
  ttsSettings: TtsSettings,
  effectiveLang: string | null,
  localTtsSupported: boolean,
  localTtsModelVariant?: LocalTtsModelVariant,
): 'local_zipvoice' | 'edge' {
  return localTtsSupported && ttsSettings.engine === 'local_zipvoice' && supportsLocalZipVoice(effectiveLang, undefined, localTtsModelVariant)
    ? 'local_zipvoice'
    : 'edge';
}

export function resolveDefaultVoice(
  engine: 'local_zipvoice' | 'edge',
  effectiveLang: string | null,
  ttsSettings: TtsSettings,
  localTtsModelVariant?: LocalTtsModelVariant,
): string {
  return engine === 'local_zipvoice'
    ? resolveLocalPlaybackVoice(ttsSettings, effectiveLang, undefined, localTtsModelVariant)
    : narrationVoice(ttsSettings.edgeVoice, effectiveLang);
}

