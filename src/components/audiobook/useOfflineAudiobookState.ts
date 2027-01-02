import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { localizeLabel, translate } from "../../lib/i18n";
import type { LocalTtsModelVariant, LocalTtsQuality } from "../../types/book";
import type { TranslationLanguage } from "../../lib/ai/translationTypes";
import { isTauriApp } from "../../lib/native/runtimeEnv";
import { localizeNativeError } from "../../lib/native/localizedErrors";
import {
  buildAudiobookPackId,
  canRunDesktopComputeJobs,
  DESKTOP_JOBS_CHANGED_EVENT,
  enqueueDesktopAudiobookPackJob,
  getDesktopComputeJobsForBook,
  removeDesktopComputeJob,
  retryDesktopComputeJob,
  useCloudDriveConnected,
  type DesktopComputeJob,
} from "../../lib/media/desktopComputeJobs";
import { useHasOnlineDesktop, useLiveJobProgress } from "../../lib/media/deviceEventBus";
import {
  countChaptersInRanges,
  deleteOfflineAudiobookPack,
  downloadOfflineAudiobookPack,
  listenOfflineAudiobookDownloadProgress,
  listCloudOfflineAudiobookPacks,
  listLocalOfflineAudiobookPacks,
  OFFLINE_AUDIOBOOK_CHANGED_EVENT,
  type CloudAudiobookPackSummary,
  type LocalAudiobookPackSummary,
  type OfflineAudiobookDownloadProgress,
} from "../../lib/audio/offlineAudiobook";
import {
  getLocalVoiceById,
  isCustomLocalVoice,
  LOCAL_EN_VOICES,
  LOCAL_QWEN3_MULTI_VOICES,
  LOCAL_QWEN3_VOICES,
  LOCAL_QWEN3_ZH_VOICES,
  LOCAL_ZH_VOICES,
  LOCAL_ZIPVOICE_VOICES,
} from "../../lib/audio/localVoices";
import {
  EDGE_NEURAL_VOICES,
  narrationVoice,
  supportsLocalZipVoice,
} from "../../lib/audio/edgeVoices";
import { CHAPTER_TRANSLATION_UPDATED_EVENT } from "../../lib/ai/translationEvents";
import { getBookTranslationStorageStats } from "../../lib/storage/db";
import { triggerHaptic } from "../../lib/native/haptics";
import {
  formatEdgeVoiceFallbackLabel,
  isQwen3Pack,
  matchesPackSelection,
  normalizeQuality,
  normalizeSelectableLocalVariant,
  pickBestPack,
  resolveDefaultEngine,
  resolveDefaultVoice,
  resolvePackBadgeStatus,
  type AudiobookPackBadgeStatus,
  type BookAudiobookPackEntry,
  type UseOfflineAudiobookStateOptions,
  type VoicePackBadgeInfo,
} from "./offlineAudiobookHelpers";

export function useOfflineAudiobookState({
  enabled = true,
  book,
  ttsSettings,
  localTtsSupported = true,
  localTtsModelVariant = 'compact',
  narrationLanguage,
  activeLanguage,
  voiceLabel,
  onApplyPackParams,
}: UseOfflineAudiobookStateOptions) {
  const isDesktop = canRunDesktopComputeJobs();
  const isNative = isTauriApp();
  const cloudConnected = useCloudDriveConnected();
  const activeCloud = enabled && cloudConnected;
  const hasOnlineDesktop = useHasOnlineDesktop();
  const [jobs, setJobs] = useState<DesktopComputeJob[]>([]);
  const [translationJobs, setTranslationJobs] = useState<DesktopComputeJob[]>([]);
  const [translatedLanguages, setTranslatedLanguages] = useState<TranslationLanguage[]>([]);

  const bookLanguage = useMemo(() => {
    const raw = Array.isArray(book.language) ? book.language[0] : book.language;
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    return trimmed || null;
  }, [book.language]);

  const allowLocalEngine = localTtsSupported || activeCloud || ttsSettings.engine === 'local_zipvoice';
  const initialLocalVariant = normalizeSelectableLocalVariant(localTtsModelVariant);
  const initialEffectiveLang = narrationLanguage ?? activeLanguage ?? bookLanguage;
  const initialEngine = resolveDefaultEngine(ttsSettings, initialEffectiveLang, allowLocalEngine, initialLocalVariant);

  const [selectedLanguage, setSelectedLanguage] = useState<TranslationLanguage | null>(narrationLanguage);
  const [selectedEngine, setSelectedEngine] = useState<'local_zipvoice' | 'edge'>(initialEngine);
  const [selectedLocalVariant, setSelectedLocalVariant] = useState<'fp32' | 'qwen3'>(initialLocalVariant);
  const [selectedVoice, setSelectedVoice] = useState<string>(() =>
    resolveDefaultVoice(initialEngine, initialEffectiveLang, ttsSettings, initialLocalVariant),
  );
  const [selectedQuality, setSelectedQuality] = useState<LocalTtsQuality>(() =>
    normalizeQuality(ttsSettings.localQuality),
  );

  const [localPacks, setLocalPacks] = useState<LocalAudiobookPackSummary[]>([]);
  const [cloudPacks, setCloudPacks] = useState<CloudAudiobookPackSummary[]>([]);
  const [hasCheckedCloud, setHasCheckedCloud] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [downloadingPackId, setDownloadingPackId] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<OfflineAudiobookDownloadProgress | null>(null);
  const [actionError, setActionError] = useState('');

  const selectedLanguageRef = useRef(selectedLanguage);
  selectedLanguageRef.current = selectedLanguage;
  const selectedEngineRef = useRef(selectedEngine);
  selectedEngineRef.current = selectedEngine;
  const selectedLocalVariantRef = useRef(selectedLocalVariant);
  selectedLocalVariantRef.current = selectedLocalVariant;
  const ttsSettingsRef = useRef(ttsSettings);
  ttsSettingsRef.current = ttsSettings;
  const activeLanguageRef = useRef(activeLanguage);
  activeLanguageRef.current = activeLanguage;
  const bookLanguageRef = useRef(bookLanguage);
  bookLanguageRef.current = bookLanguage;
  const prevBookIdRef = useRef(book.id);
  const prevNarrationLanguageRef = useRef(narrationLanguage);
  const prevTtsEngineRef = useRef(ttsSettings.engine);
  const prevLocalQualityRef = useRef(ttsSettings.localQuality);
  const prevLocalVariantRef = useRef(initialLocalVariant);

  // Sync language / defaults when switching books or changing narration language externally.
  useEffect(() => {
    const bookChanged = prevBookIdRef.current !== book.id;
    const langChanged = prevNarrationLanguageRef.current !== narrationLanguage;
    prevBookIdRef.current = book.id;
    prevNarrationLanguageRef.current = narrationLanguage;
    if (!bookChanged && !langChanged) return;

    const cfg = ttsSettingsRef.current;
    const nextEffectiveLang = narrationLanguage ?? activeLanguageRef.current ?? bookLanguageRef.current;
    if (bookChanged) {
      const nextVariant = normalizeSelectableLocalVariant(localTtsModelVariant);
      const nextEngine = resolveDefaultEngine(cfg, nextEffectiveLang, allowLocalEngine, nextVariant);
      setSelectedLanguage(narrationLanguage);
      setSelectedLocalVariant(nextVariant);
      setSelectedEngine(nextEngine);
      setSelectedVoice(resolveDefaultVoice(nextEngine, nextEffectiveLang, cfg, nextVariant));
      setSelectedQuality(normalizeQuality(cfg.localQuality));
      setHasCheckedCloud(false);
      return;
    }

    if ((selectedLanguageRef.current ?? null) !== (narrationLanguage ?? null)) {
      const activeVariant = selectedLocalVariantRef.current;
      const nextEngine: 'local_zipvoice' | 'edge' =
        selectedEngineRef.current === 'local_zipvoice' && !supportsLocalZipVoice(nextEffectiveLang, undefined, activeVariant)
          ? 'edge'
          : selectedEngineRef.current;
      setSelectedLanguage(narrationLanguage);
      if (nextEngine !== selectedEngineRef.current) {
        setSelectedEngine(nextEngine);
      }
      setSelectedVoice(resolveDefaultVoice(nextEngine, nextEffectiveLang, cfg, activeVariant));
    }
  }, [allowLocalEngine, book.id, localTtsModelVariant, narrationLanguage]);

  // Sync engine when toggled from the parent player menu while the popover stays open.
  useEffect(() => {
    if (prevTtsEngineRef.current === ttsSettings.engine) return;
    prevTtsEngineRef.current = ttsSettings.engine;
    const cfg = ttsSettingsRef.current;
    const nextEffectiveLang = selectedLanguageRef.current ?? activeLanguageRef.current ?? bookLanguageRef.current;
    const activeVariant = selectedLocalVariantRef.current;
    const nextEngine = resolveDefaultEngine(cfg, nextEffectiveLang, allowLocalEngine, activeVariant);
    if (nextEngine !== selectedEngineRef.current) {
      setSelectedEngine(nextEngine);
      setSelectedVoice(resolveDefaultVoice(nextEngine, nextEffectiveLang, cfg, activeVariant));
    }
  }, [allowLocalEngine, ttsSettings.engine]);

  // Sync quality if changed externally in settings while the drawer stays open.
  useEffect(() => {
    if (prevLocalQualityRef.current === ttsSettings.localQuality) return;
    prevLocalQualityRef.current = ttsSettings.localQuality;
    setSelectedQuality(normalizeQuality(ttsSettings.localQuality));
  }, [ttsSettings.localQuality]);

  // Sync voice if the active local model variant switches externally between ZipVoice and Qwen3.
  useEffect(() => {
    const normalized = normalizeSelectableLocalVariant(localTtsModelVariant);
    if (prevLocalVariantRef.current === normalized) return;
    prevLocalVariantRef.current = normalized;
    setSelectedLocalVariant(normalized);
    if (selectedEngineRef.current !== 'local_zipvoice') return;
    const nextEffectiveLang = selectedLanguageRef.current ?? activeLanguageRef.current ?? bookLanguageRef.current;
    setSelectedVoice(resolveDefaultVoice('local_zipvoice', nextEffectiveLang, ttsSettingsRef.current, normalized));
  }, [localTtsModelVariant]);

  const effectiveLang = selectedLanguage ?? activeLanguage ?? bookLanguage;
  const zipVoiceAllowed = supportsLocalZipVoice(effectiveLang, undefined, 'fp32');
  const qwen3Allowed = supportsLocalZipVoice(effectiveLang, undefined, 'qwen3');
  const localZipVoiceAllowed = selectedLocalVariant === 'qwen3' ? qwen3Allowed : zipVoiceAllowed;

  // Whenever the selected local engine doesn't support effectiveLang, coerce engine to 'edge'.
  useEffect(() => {
    if (!localZipVoiceAllowed && selectedEngine === 'local_zipvoice') {
      setSelectedEngine('edge');
      setSelectedVoice(narrationVoice(ttsSettingsRef.current.edgeVoice, effectiveLang));
    }
  }, [effectiveLang, localZipVoiceAllowed, selectedEngine]);

  const selectedQualityParam: LocalTtsQuality | undefined =
    selectedEngine === 'local_zipvoice'
      ? (selectedLocalVariant === 'qwen3' ? 'balanced' : selectedQuality)
      : undefined;

  const currentPackId = useMemo(
    () =>
      buildAudiobookPackId({
        bookId: book.id,
        engine: selectedEngine,
        voice: selectedVoice,
        language: selectedLanguage,
        quality: selectedQualityParam,
      }),
    [book.id, selectedEngine, selectedVoice, selectedLanguage, selectedQualityParam],
  );

  const handleSelectLanguage = (lang: TranslationLanguage | null) => {
    triggerHaptic('selection');
    setSelectedLanguage(lang);
    const nextEffectiveLang = lang ?? activeLanguage ?? bookLanguage;
    const nextEngine: 'local_zipvoice' | 'edge' =
      selectedEngine === 'local_zipvoice' && !supportsLocalZipVoice(nextEffectiveLang, undefined, selectedLocalVariant)
        ? 'edge'
        : selectedEngine;
    if (nextEngine !== selectedEngine) {
      setSelectedEngine(nextEngine);
    }
    setSelectedVoice(resolveDefaultVoice(nextEngine, nextEffectiveLang, ttsSettings, selectedLocalVariant));
  };

  const handleSelectEngine = (nextEngine: 'local_zipvoice' | 'edge', nextVariant?: LocalTtsModelVariant) => {
    const targetVariant: 'fp32' | 'qwen3' =
      nextEngine === 'local_zipvoice'
        ? (nextVariant ? normalizeSelectableLocalVariant(nextVariant) : selectedLocalVariant)
        : selectedLocalVariant;
    if (nextEngine === 'local_zipvoice' && !supportsLocalZipVoice(effectiveLang, undefined, targetVariant)) {
      return;
    }
    if (
      nextEngine === selectedEngine
      && (nextEngine !== 'local_zipvoice' || targetVariant === selectedLocalVariant)
    ) {
      return;
    }
    triggerHaptic('selection');
    setSelectedEngine(nextEngine);
    if (nextEngine === 'local_zipvoice' && targetVariant !== selectedLocalVariant) {
      setSelectedLocalVariant(targetVariant);
    }
    setSelectedVoice(resolveDefaultVoice(nextEngine, effectiveLang, ttsSettings, targetVariant));
  };

  useEffect(() => {
    if (!activeCloud) {
      setJobs([]);
      setTranslationJobs([]);
      setTranslatedLanguages([]);
      setLocalPacks([]);
      return;
    }
    let active = true;
    const refresh = () => {
      void Promise.all([
        getDesktopComputeJobsForBook(book.id, 'book_audiobook').catch(() => [] as DesktopComputeJob[]),
        getDesktopComputeJobsForBook(book.id, 'book_translation').catch(() => [] as DesktopComputeJob[]),
        listLocalOfflineAudiobookPacks(book.id).catch(() => [] as LocalAudiobookPackSummary[]),
        getBookTranslationStorageStats(book.id).catch(() => []),
      ]).then(([nextJobs, nextTransJobs, nextPacks, transStats]) => {
        if (!active) return;
        setJobs(nextJobs);
        setTranslationJobs(nextTransJobs);
        setLocalPacks(nextPacks);
        setTranslatedLanguages(transStats.map((entry) => entry.language));
      });
    };
    refresh();
    window.addEventListener(DESKTOP_JOBS_CHANGED_EVENT, refresh);
    window.addEventListener(OFFLINE_AUDIOBOOK_CHANGED_EVENT, refresh);
    window.addEventListener(CHAPTER_TRANSLATION_UPDATED_EVENT, refresh);
    window.addEventListener('plip:library-synced', refresh);
    return () => {
      active = false;
      window.removeEventListener(DESKTOP_JOBS_CHANGED_EVENT, refresh);
      window.removeEventListener(OFFLINE_AUDIOBOOK_CHANGED_EVENT, refresh);
      window.removeEventListener(CHAPTER_TRANSLATION_UPDATED_EVENT, refresh);
      window.removeEventListener('plip:library-synced', refresh);
    };
  }, [activeCloud, book.id]);

  // Phones only: once per book, quietly check whether the desktop already
  // prepared an audiobook pack in the cloud even when the live device bus or
  // the sync loop has not delivered it yet. The manual "检查云端" button
  // re-runs the same lookup through `checkCloud`.
  const [checkingCloud, setCheckingCloud] = useState(false);
  const checkCloud = useCallback(() => {
    if (!activeCloud || isDesktop || !isNative) return;
    setCheckingCloud(true);
    void listCloudOfflineAudiobookPacks(book.id)
      .then((nextCloudPacks) => {
        setCloudPacks(nextCloudPacks);
        setHasCheckedCloud(true);
      })
      .finally(() => {
        setCheckingCloud(false);
      });
  }, [activeCloud, book.id, isDesktop, isNative]);

  useEffect(() => {
    if (!activeCloud || isDesktop || !isNative) {
      setCloudPacks([]);
      setHasCheckedCloud(false);
      return;
    }
    let active = true;
    const initialCheck = window.setTimeout(() => {
      if (!active) return;
      setCheckingCloud(true);
      void listCloudOfflineAudiobookPacks(book.id)
        .then((nextCloudPacks) => {
          if (active) {
            setCloudPacks(nextCloudPacks);
            setHasCheckedCloud(true);
          }
        })
        .finally(() => {
          if (active) setCheckingCloud(false);
        });
    }, 1500);
    const onChanged = () => {
      if (!active) return;
      void listCloudOfflineAudiobookPacks(book.id)
        .then((nextCloudPacks) => {
          if (active) {
            setCloudPacks(nextCloudPacks);
            setHasCheckedCloud(true);
          }
        })
        .catch(() => {});
    };
    window.addEventListener(OFFLINE_AUDIOBOOK_CHANGED_EVENT, onChanged);
    return () => {
      active = false;
      window.clearTimeout(initialCheck);
      window.removeEventListener(OFFLINE_AUDIOBOOK_CHANGED_EVENT, onChanged);
    };
  }, [activeCloud, book.id, isDesktop, isNative]);

  useEffect(() => {
    if (!activeCloud || !isNative) return;
    let dispose: (() => void) | undefined;
    let active = true;
    void listenOfflineAudiobookDownloadProgress((progress) => {
      if (!active || progress.bookId !== book.id) return;
      setDownloadProgress(progress);
    }).then((unlisten) => {
      if (active) dispose = unlisten;
      else unlisten();
    });
    return () => {
      active = false;
      dispose?.();
    };
  }, [activeCloud, book.id, isNative]);

  // Build selectable language tracks for this book: original (`null`) plus
  // any translated language, queued translation job, or existing audiobook pack.
  const languageChoices = useMemo<Array<TranslationLanguage | null>>(() => {
    const seen = new Set<string>();
    const out: Array<TranslationLanguage | null> = [null];
    const pushLang = (lang: string | null | undefined) => {
      if (!lang || seen.has(lang)) return;
      seen.add(lang);
      out.push(lang as TranslationLanguage);
    };
    pushLang(narrationLanguage);
    pushLang(selectedLanguage);
    for (const lang of translatedLanguages) pushLang(lang);
    for (const job of translationJobs) {
      if (job.status === 'done' || job.status === 'running' || job.status === 'paused') {
        pushLang(job.targetLanguage);
      }
    }
    for (const job of jobs) pushLang(job.audiobookLanguage);
    for (const pack of localPacks) pushLang(pack.language);
    for (const pack of cloudPacks) pushLang(pack.language);
    return out;
  }, [cloudPacks, jobs, localPacks, narrationLanguage, selectedLanguage, translatedLanguages, translationJobs]);

  const packExistsForLanguage = (lang: TranslationLanguage | null): boolean =>
    localPacks.some((p) => (p.language ?? null) === lang)
    || cloudPacks.some((p) => (p.language ?? null) === lang)
    || jobs.some((j) => (j.audiobookLanguage ?? null) === lang && (j.status === 'done' || j.status === 'running' || j.status === 'pending'));

  const currentSelection = useMemo(
    () => ({
      packId: currentPackId,
      language: selectedLanguage,
      engine: selectedEngine,
      voice: selectedVoice,
      quality: selectedLocalVariant === 'qwen3' ? 'balanced' as const : selectedQuality,
    }),
    [currentPackId, selectedEngine, selectedLanguage, selectedLocalVariant, selectedQuality, selectedVoice],
  );

  // Strict exact-pack matching by packId first, falling back to exact
  // (language + engine + voice + quality) so packs built with legacy or
  // worker-resolved quality metadata still stay synchronized with controls.
  const matchingLocalPack = useMemo(
    () =>
      localPacks.find((p) => p.packId === currentPackId)
      ?? localPacks.find((p) => matchesPackSelection(p, currentSelection))
      ?? null,
    [currentPackId, currentSelection, localPacks],
  );

  const matchingJob = useMemo(() => {
    const jobMatches = (j: DesktopComputeJob) =>
      matchesPackSelection(
        {
          packId: j.audiobookPackId,
          language: j.audiobookLanguage,
          engine: j.audiobookEngine,
          voice: j.audiobookVoice,
          quality: j.audiobookQuality,
        },
        currentSelection,
      );
    const isActive = (j: DesktopComputeJob) => j.status === 'pending' || j.status === 'running';
    return (
      jobs.find((j) => j.audiobookPackId === currentPackId && isActive(j))
      ?? jobs.find((j) => jobMatches(j) && isActive(j))
      ?? jobs.find((j) => j.audiobookPackId === currentPackId)
      ?? jobs.find((j) => jobMatches(j))
      ?? null
    );
  }, [currentPackId, currentSelection, jobs]);

  const matchingCloudPack = useMemo(
    () =>
      !isDesktop
        ? (
            cloudPacks.find((p) => p.packId === currentPackId)
            ?? cloudPacks.find((p) => matchesPackSelection(p, currentSelection))
            ?? null
          )
        : null,
    [cloudPacks, currentPackId, currentSelection, isDesktop],
  );

  const matchedPackId =
    matchingJob?.audiobookPackId
    ?? matchingLocalPack?.packId
    ?? matchingCloudPack?.packId
    ?? currentPackId;

  const existingVoiceLabelForCurrent =
    matchingLocalPack?.voiceLabel
    || matchingCloudPack?.voiceLabel
    || matchingJob?.audiobookVoiceLabel
    || '';

  const resolvedVoiceLabel = useMemo(() => {
    if (selectedEngine === 'local_zipvoice') {
      const qwen = LOCAL_QWEN3_VOICES.find((v) => v.id === selectedVoice);
      if (qwen) return qwen.name;
      const custom = ttsSettings.customLocalVoices?.find((v) => v.id === selectedVoice);
      if (custom) return custom.name;
      const builtin = LOCAL_ZIPVOICE_VOICES.find((v) => v.id === selectedVoice);
      if (builtin) return builtin.name;
      if (existingVoiceLabelForCurrent) return existingVoiceLabelForCurrent;
      return getLocalVoiceById(selectedVoice, ttsSettings.customLocalVoices).name;
    }
    const normalizedEdgeId =
      selectedVoice === 'en-US-AndrewNeural' ? 'en-US-AndrewMultilingualNeural' : selectedVoice;
    const exactEdge = EDGE_NEURAL_VOICES.find((v) => v.id === normalizedEdgeId);
    if (exactEdge) return exactEdge.name;
    if (existingVoiceLabelForCurrent) return existingVoiceLabelForCurrent;
    return formatEdgeVoiceFallbackLabel(selectedVoice);
  }, [existingVoiceLabelForCurrent, selectedEngine, selectedVoice, ttsSettings.customLocalVoices]);

  const voiceSelectOptions = useMemo(() => {
    const normalizedLang = (effectiveLang ?? '').trim().toLowerCase();
    const isEnglishLang = normalizedLang === 'en' || normalizedLang.startsWith('en-');

    if (selectedEngine === 'local_zipvoice') {
      if (selectedLocalVariant === 'qwen3') {
        const knownIds = new Set<string>(LOCAL_QWEN3_VOICES.map((v) => v.id));
        const extra: Array<{ id: string; label: string }> = [];
        if (selectedVoice && !knownIds.has(selectedVoice)) {
          extra.push({
            id: selectedVoice,
            label: localizeLabel(
              existingVoiceLabelForCurrent
                || getLocalVoiceById(selectedVoice, ttsSettings.customLocalVoices).name,
            ),
          });
        }
        const zhGroup = {
          label: translate('中文音色'),
          voices: LOCAL_QWEN3_ZH_VOICES.map((v) => ({ id: v.id, label: localizeLabel(v.name) })),
        };
        const multiGroup = {
          label: translate('多语种音色'),
          voices: LOCAL_QWEN3_MULTI_VOICES.map((v) => ({ id: v.id, label: localizeLabel(v.name) })),
        };
        const groups = isEnglishLang || normalizedLang.startsWith('ja') || normalizedLang.startsWith('ko')
          ? [multiGroup, zhGroup]
          : [zhGroup, multiGroup];
        return { extra, groups };
      }
      const customVoices = ttsSettings.customLocalVoices ?? [];
      const knownIds = new Set<string>([
        ...LOCAL_ZIPVOICE_VOICES.map((v) => v.id),
        ...customVoices.map((v) => v.id),
      ]);
      const extra: Array<{ id: string; label: string }> = [];
      if (selectedVoice && !knownIds.has(selectedVoice)) {
        extra.push({
          id: selectedVoice,
          label: localizeLabel(
            existingVoiceLabelForCurrent
              || getLocalVoiceById(selectedVoice, customVoices).name,
          ),
        });
      }
      const zhGroup = {
        label: translate('中文音色'),
        voices: LOCAL_ZH_VOICES.map((v) => ({ id: v.id, label: localizeLabel(v.name) })),
      };
      const enGroup = {
        label: translate('英文音色'),
        voices: LOCAL_EN_VOICES.map((v) => ({ id: v.id, label: localizeLabel(v.name) })),
      };
      const groups = isEnglishLang ? [enGroup, zhGroup] : [zhGroup, enGroup];
      if (customVoices.length > 0) {
        groups.push({
          label: translate('我的人声'),
          voices: customVoices.map((v) => ({ id: v.id, label: v.name })),
        });
      }
      return { extra, groups };
    }

    const staticIds = new Set(EDGE_NEURAL_VOICES.map((v) => v.id));
    const resolvedDefaultEdge = narrationVoice(ttsSettings.edgeVoice, effectiveLang);
    const extra: Array<{ id: string; label: string }> = [];
    const seenExtra = new Set<string>();
    const pushExtraEdge = (id: string, fallbackLabel?: string) => {
      if (!id || staticIds.has(id) || seenExtra.has(id)) return;
      seenExtra.add(id);
      const normalizedId = id === 'en-US-AndrewNeural' ? 'en-US-AndrewMultilingualNeural' : id;
      const aliased = EDGE_NEURAL_VOICES.find((v) => v.id === normalizedId);
      extra.push({
        id,
        label: aliased
          ? localizeLabel(aliased.name)
          : fallbackLabel
            ? localizeLabel(fallbackLabel)
            : formatEdgeVoiceFallbackLabel(id),
      });
    };
    pushExtraEdge(selectedVoice, existingVoiceLabelForCurrent || undefined);
    pushExtraEdge(resolvedDefaultEdge);

    const intlVoices = EDGE_NEURAL_VOICES.filter((v) => v.category === 'international');
    const primaryIntlCode = /^(fr|de|es)\b/.exec(normalizedLang)?.[1];
    const sortedIntlVoices = primaryIntlCode
      ? [
          ...intlVoices.filter((v) => v.lang === primaryIntlCode),
          ...intlVoices.filter((v) => v.lang !== primaryIntlCode),
        ]
      : intlVoices;

    const rawGroups = [
      {
        key: 'multi',
        label: translate('多语种通用'),
        voices: EDGE_NEURAL_VOICES.filter((v) => v.category === 'english').map((v) => ({
          id: v.id,
          label: localizeLabel(v.name),
        })),
      },
      {
        key: 'zh',
        label: translate('中文音色'),
        voices: EDGE_NEURAL_VOICES.filter((v) => v.category === 'featured').map((v) => ({
          id: v.id,
          label: localizeLabel(v.name),
        })),
      },
      {
        key: 'dialect',
        label: translate('方言音色'),
        voices: EDGE_NEURAL_VOICES.filter((v) => v.category === 'dialect').map((v) => ({
          id: v.id,
          label: localizeLabel(v.name),
        })),
      },
      {
        key: 'ja',
        label: translate('日语音色'),
        voices: EDGE_NEURAL_VOICES.filter((v) => v.category === 'japanese').map((v) => ({
          id: v.id,
          label: localizeLabel(v.name),
        })),
      },
      {
        key: 'ko',
        label: translate('韩语音色'),
        voices: EDGE_NEURAL_VOICES.filter((v) => v.category === 'korean').map((v) => ({
          id: v.id,
          label: localizeLabel(v.name),
        })),
      },
      {
        key: 'intl',
        label: translate('其他语种'),
        voices: sortedIntlVoices.map((v) => ({
          id: v.id,
          label: localizeLabel(v.name),
        })),
      },
    ].filter((g) => g.voices.length > 0);

    const prioritizeKeys = (keys: string[]) => {
      const keySet = new Set(keys);
      const first = keys
        .map((k) => rawGroups.find((g) => g.key === k))
        .filter((g): g is (typeof rawGroups)[number] => Boolean(g));
      const rest = rawGroups.filter((g) => !keySet.has(g.key));
      return [...first, ...rest];
    };

    const orderedGroups = normalizedLang.startsWith('ja')
      ? prioritizeKeys(['ja', 'multi'])
      : normalizedLang.startsWith('ko')
        ? prioritizeKeys(['ko', 'multi'])
        : primaryIntlCode
          ? prioritizeKeys(['intl', 'multi'])
          : normalizedLang === 'zh-tw' || normalizedLang === 'zh-hant' || normalizedLang === 'zh_hant' || normalizedLang === 'zh-hk'
            ? prioritizeKeys(['dialect', 'zh', 'multi'])
            : normalizedLang === 'zh' || normalizedLang.startsWith('zh-')
              ? prioritizeKeys(['zh', 'multi', 'dialect'])
              : rawGroups;

    return {
      extra,
      groups: orderedGroups.map(({ label, voices }) => ({ label, voices })),
    };
  }, [
    effectiveLang,
    existingVoiceLabelForCurrent,
    selectedEngine,
    selectedLocalVariant,
    selectedVoice,
    ttsSettings.customLocalVoices,
    ttsSettings.edgeVoice,
  ]);

  const voiceIdsWithPack = useMemo(() => {
    const ids = new Set<string>();
    const matchesTrack = (
      lang: string | null | undefined,
      engine: string | undefined,
      voice?: string,
      modelVariant?: string,
    ) =>
      (lang ?? null) === (selectedLanguage ?? null)
      && engine === selectedEngine
      && (selectedEngine !== 'local_zipvoice' || isQwen3Pack({ voice, modelVariant }) === (selectedLocalVariant === 'qwen3'));
    for (const pack of localPacks) {
      if (matchesTrack(pack.language, pack.engine, pack.voice)) ids.add(pack.voice);
    }
    for (const pack of cloudPacks) {
      if (matchesTrack(pack.language, pack.engine, pack.voice)) ids.add(pack.voice);
    }
    for (const job of jobs) {
      if (
        job.audiobookVoice
        && matchesTrack(job.audiobookLanguage, job.audiobookEngine, job.audiobookVoice, job.audiobookModelVariant)
        && (job.status === 'done' || job.status === 'running' || job.status === 'pending')
      ) {
        ids.add(job.audiobookVoice);
      }
    }
    return ids;
  }, [cloudPacks, jobs, localPacks, selectedEngine, selectedLanguage, selectedLocalVariant]);

  const rawLiveProgress = useLiveJobProgress(matchingJob?.id);
  const liveProgress =
    matchingJob && (matchingJob.status === 'pending' || matchingJob.status === 'running')
      ? rawLiveProgress
      : undefined;
  const isGenerating =
    matchingJob?.status === 'pending' || matchingJob?.status === 'running';
  const activeGeneratingPackId =
    liveProgress?.packId ??
    matchingJob?.audiobookPackId ??
    matchingCloudPack?.packId ??
    matchingLocalPack?.packId ??
    null;
  const liveReadyCount = countChaptersInRanges(liveProgress?.availableChapters);
  const cloudReadyCount = matchingCloudPack
    ? new Set([...matchingCloudPack.downloadedChapters, ...matchingCloudPack.missingChapters]).size
    : 0;
  const downloadedCount = matchingLocalPack?.downloadedChapters.length ?? 0;
  const readyChaptersCount = Math.max(
    liveReadyCount,
    matchingJob?.completedChapters ?? 0,
    cloudReadyCount,
    matchingLocalPack?.availableChapters.length ?? 0,
  );
  const totalExpectedChapters = Math.max(
    book.totalChapters,
    liveProgress?.totalChapters ?? 0,
    matchingJob?.totalChapters ?? 0,
    matchingCloudPack?.totalChapters ?? 0,
    matchingLocalPack?.totalChapters ?? 0,
    readyChaptersCount,
  );
  const activeTotalBytes = Math.max(
    liveProgress?.totalBytes ?? 0,
    matchingLocalPack?.localBytes ?? 0,
    matchingLocalPack?.totalBytes ?? 0,
    matchingCloudPack?.totalBytes ?? 0,
    matchingJob?.totalBytes ?? 0,
  );
  const bookPacks = useMemo<BookAudiobookPackEntry[]>(() => {
    const byId = new Map<string, BookAudiobookPackEntry>();
    for (const pack of localPacks) {
      byId.set(pack.packId, {
        packId: pack.packId,
        language: pack.language ?? null,
        engine: pack.engine,
        voice: pack.voice,
        voiceLabel: pack.voiceLabel,
        quality: pack.quality,
        localBytes: pack.localBytes,
        totalBytes: pack.totalBytes,
        downloaded: pack.downloadedChapters.length,
        total: Math.max(pack.totalChapters, pack.downloadedChapters.length),
        complete: pack.complete,
        isLocal: true,
        hasCloud: false,
        isCurrent: false,
        status: 'offline',
      });
    }
    for (const pack of cloudPacks) {
      const existing = byId.get(pack.packId);
      if (existing) {
        existing.hasCloud = true;
        existing.total = Math.max(existing.total, pack.totalChapters);
        existing.totalBytes = Math.max(existing.totalBytes, pack.totalBytes);
        existing.complete = existing.complete || pack.complete;
        if (!existing.quality && pack.quality) existing.quality = pack.quality;
        continue;
      }
      byId.set(pack.packId, {
        packId: pack.packId,
        language: pack.language ?? null,
        engine: pack.engine,
        voice: pack.voice,
        voiceLabel: pack.voiceLabel,
        quality: pack.quality,
        localBytes: pack.localBytes,
        totalBytes: pack.totalBytes,
        downloaded: pack.downloadedChapters.length,
        total: Math.max(pack.totalChapters, pack.downloadedChapters.length),
        complete: pack.complete,
        isLocal: false,
        hasCloud: true,
        isCurrent: false,
        status: 'cloud',
      });
    }
    for (const job of jobs) {
      const packId = job.audiobookPackId;
      if (!packId) continue;
      const isActiveJob = job.status === 'pending' || job.status === 'running';
      const existing = byId.get(packId);
      if (existing) {
        if (!existing.modelVariant && job.audiobookModelVariant) {
          existing.modelVariant = job.audiobookModelVariant;
        }
        if (!existing.quality && job.audiobookQuality) {
          existing.quality = job.audiobookQuality;
        }
        if (typeof job.totalBytes === 'number' && job.totalBytes > existing.totalBytes) {
          existing.totalBytes = job.totalBytes;
        }
        if (isActiveJob) {
          existing.jobId = job.id;
          existing.jobStatus = job.status;
          existing.downloaded = Math.max(existing.downloaded, job.completedChapters ?? 0);
          existing.total = Math.max(existing.total, job.totalChapters ?? book.totalChapters, existing.downloaded);
        }
        continue;
      }
      if (!isActiveJob && (isDesktop || hasCheckedCloud || job.status !== 'done')) {
        continue;
      }
      byId.set(packId, {
        packId,
        language: job.audiobookLanguage ?? null,
        engine: job.audiobookEngine ?? 'edge',
        voice: job.audiobookVoice ?? '',
        voiceLabel: job.audiobookVoiceLabel ?? job.audiobookVoice ?? '',
        quality: job.audiobookQuality,
        modelVariant: job.audiobookModelVariant,
        localBytes: 0,
        totalBytes: job.totalBytes ?? 0,
        downloaded: job.completedChapters ?? 0,
        total: Math.max(job.totalChapters ?? 0, book.totalChapters, job.completedChapters ?? 0),
        complete: false,
        isLocal: false,
        hasCloud: job.status === 'done',
        jobId: job.id,
        jobStatus: job.status,
        isCurrent: false,
        status: isActiveJob ? 'generating' : 'cloud',
      });
    }
    const entries = Array.from(byId.values());
    for (const entry of entries) {
      if (liveProgress && matchingJob && entry.jobId === matchingJob.id) {
        entry.downloaded = Math.max(entry.downloaded, liveReadyCount, matchingJob.completedChapters ?? 0);
        entry.total = Math.max(entry.total, liveProgress.totalChapters ?? 0, entry.downloaded);
        entry.totalBytes = Math.max(entry.totalBytes, liveProgress.totalBytes ?? 0);
      }
      entry.isCurrent = matchesPackSelection(entry, currentSelection);
      entry.status = resolvePackBadgeStatus(entry);
    }
    return entries;
  }, [
    book.totalChapters,
    cloudPacks,
    currentSelection,
    hasCheckedCloud,
    isDesktop,
    jobs,
    liveProgress,
    liveReadyCount,
    localPacks,
    matchingJob,
  ]);

  const otherBookPacks = useMemo(
    () => bookPacks.filter((pack) => !pack.isCurrent),
    [bookPacks],
  );

  const getLanguagePackStatus = useCallback(
    (lang: TranslationLanguage | null): AudiobookPackBadgeStatus | null =>
      pickBestPack(bookPacks.filter((p) => (p.language ?? null) === (lang ?? null)))?.status ?? null,
    [bookPacks],
  );

  const getEnginePackStatus = useCallback(
    (engine: 'edge' | 'local_zipvoice', variant?: 'fp32' | 'qwen3'): AudiobookPackBadgeStatus | null =>
      pickBestPack(
        bookPacks.filter(
          (p) =>
            (p.language ?? null) === (selectedLanguage ?? null)
            && p.engine === engine
            && (engine !== 'local_zipvoice' || !variant || isQwen3Pack(p) === (variant === 'qwen3')),
        ),
      )?.status ?? null,
    [bookPacks, selectedLanguage],
  );

  const getQualityPackStatus = useCallback(
    (quality: LocalTtsQuality): AudiobookPackBadgeStatus | null =>
      pickBestPack(
        bookPacks.filter(
          (p) =>
            (p.language ?? null) === (selectedLanguage ?? null)
            && p.engine === 'local_zipvoice'
            && !isQwen3Pack(p)
            && normalizeQuality(p.quality) === quality,
        ),
      )?.status ?? null,
    [bookPacks, selectedLanguage],
  );

  const getVoicePackInfo = useCallback(
    (voiceId: string): VoicePackBadgeInfo | null => {
      const trackPacks = bookPacks.filter(
        (p) =>
          (p.language ?? null) === (selectedLanguage ?? null)
          && p.engine === selectedEngine
          && p.voice === voiceId,
      );
      if (trackPacks.length === 0) return null;
      if (selectedEngine === 'local_zipvoice') {
        const exactPacks = trackPacks.filter(
          (p) => normalizeQuality(p.quality) === selectedQuality,
        );
        if (exactPacks.length > 0) {
          const best = pickBestPack(exactPacks)!;
          return {
            status: best.status,
            exactQuality: true,
            downloaded: best.downloaded,
            total: best.total,
            quality: normalizeQuality(best.quality),
          };
        }
        const best = pickBestPack(trackPacks)!;
        return {
          status: best.status,
          exactQuality: false,
          downloaded: best.downloaded,
          total: best.total,
          quality: normalizeQuality(best.quality),
        };
      }
      const best = pickBestPack(trackPacks)!;
      return {
        status: best.status,
        exactQuality: true,
        downloaded: best.downloaded,
        total: best.total,
      };
    },
    [bookPacks, selectedEngine, selectedLanguage, selectedQuality],
  );

  const isPackLiveActive = useCallback(
    (pack: { language: string | null; engine: string; voice: string; modelVariant?: string }) => {
      if ((narrationLanguage ?? null) !== (pack.language ?? null)) return false;
      const packEffectiveLang = pack.language ?? activeLanguage ?? bookLanguage;
      if (pack.engine === 'local_zipvoice') {
        if (ttsSettings.engine !== 'local_zipvoice') return false;
        if (isQwen3Pack(pack)) {
          if (localTtsModelVariant !== 'qwen3') return false;
          return (ttsSettings.localQwenVoice ?? 'serena') === pack.voice;
        }
        if (localTtsModelVariant === 'qwen3') return false;
        const isEnLocal = LOCAL_EN_VOICES.some((v) => v.id === pack.voice);
        if (isEnLocal) {
          return (
            !isCustomLocalVoice(ttsSettings.localVoice)
            && (ttsSettings.localEnglishVoice ?? 'british-male') === pack.voice
          );
        }
        return ttsSettings.localVoice === pack.voice;
      }
      if (
        ttsSettings.engine !== 'edge'
        && supportsLocalZipVoice(packEffectiveLang, undefined, localTtsModelVariant)
      ) {
        return false;
      }
      const resolvedEdgeVoice = narrationVoice(ttsSettings.edgeVoice, packEffectiveLang);
      return resolvedEdgeVoice === pack.voice;
    },
    [
      activeLanguage,
      bookLanguage,
      localTtsModelVariant,
      localTtsSupported,
      narrationLanguage,
      ttsSettings.edgeVoice,
      ttsSettings.engine,
      ttsSettings.localEnglishVoice,
      ttsSettings.localQwenVoice,
      ttsSettings.localVoice,
    ],
  );

  const canDownloadPartialWhileGenerating = Boolean(
    !isDesktop && isNative && activeGeneratingPackId && readyChaptersCount > downloadedCount,
  );
  const downloadablePackId =
    !isGenerating && matchingJob?.status === 'done' && matchingJob.audiobookPackId
      ? matchingJob.audiobookPackId
      : !isGenerating && !isDesktop && matchingCloudPack && !matchingCloudPack.complete
        ? matchingCloudPack.packId
        : !isGenerating && !isDesktop && matchingLocalPack && !matchingLocalPack.complete
          ? matchingLocalPack.packId
          : null;
  const isDownloadingAny = downloadingPackId != null;
  const isDownloadingCurrent =
    downloadingPackId != null
    && (downloadingPackId === currentPackId || downloadingPackId === matchedPackId);

  const handleGenerate = async () => {
    if (!activeCloud || submitting) return;
    setActionError('');
    setSubmitting(true);
    try {
      if (matchingJob?.status === 'paused') {
        await retryDesktopComputeJob(matchingJob.id);
        return;
      }
      await enqueueDesktopAudiobookPackJob({
        bookId: book.id,
        bookTitle: book.title,
        engine: selectedEngine,
        voice: selectedVoice,
        voiceLabel: resolvedVoiceLabel || voiceLabel || selectedVoice,
        language: selectedLanguage,
        quality: selectedQualityParam,
        modelVariant: selectedEngine === 'local_zipvoice' ? selectedLocalVariant : undefined,
        totalChapters: book.totalChapters,
      });
    } catch (err) {
      setActionError(localizeNativeError(err) || translate('提交任务失败'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDownload = async (packId: string) => {
    if (isDownloadingAny) return;
    setActionError('');
    setDownloadingPackId(packId);
    setDownloadProgress(null);
    try {
      await downloadOfflineAudiobookPack(packId);
    } catch (err) {
      setActionError(localizeNativeError(err) || translate('下载语音失败'));
    } finally {
      setDownloadingPackId(null);
      setDownloadProgress(null);
    }
  };

  const handleDeleteLocal = async (packId: string) => {
    setActionError('');
    try {
      await deleteOfflineAudiobookPack(packId, false);
    } catch (err) {
      setActionError(localizeNativeError(err) || translate('清理语音失败'));
    }
  };

  const handleClearGenerated = async (packId: string) => {
    setActionError('');
    try {
      await deleteOfflineAudiobookPack(packId, true);
      const matched = jobs.find((job) => job.audiobookPackId === packId);
      if (matched && matched.status !== 'running') {
        await removeDesktopComputeJob(matched.id);
      }
    } catch (err) {
      setActionError(localizeNativeError(err) || translate('清理语音失败'));
    }
  };

  const handleApplyPack = (pack: {
    language: string | null;
    engine: string;
    voice: string;
    quality?: string;
    modelVariant?: string;
  }) => {
    const nextEngine: 'local_zipvoice' | 'edge' =
      pack.engine === 'local_zipvoice' ? 'local_zipvoice' : 'edge';
    const nextVariant: 'fp32' | 'qwen3' | undefined =
      nextEngine === 'local_zipvoice'
        ? (isQwen3Pack(pack) ? 'qwen3' : 'fp32')
        : undefined;
    const nextLanguage = (pack.language ?? null) as TranslationLanguage | null;
    const nextQuality: LocalTtsQuality | undefined =
      nextEngine === 'local_zipvoice' ? normalizeQuality(pack.quality) : undefined;
    const nextEffectiveLang = nextLanguage ?? activeLanguage ?? bookLanguage;
    const nextVoice = pack.voice || resolveDefaultVoice(nextEngine, nextEffectiveLang, ttsSettings, nextVariant);

    setSelectedLanguage(nextLanguage);
    setSelectedEngine(nextEngine);
    if (nextVariant) {
      setSelectedLocalVariant(nextVariant);
    }
    setSelectedVoice(nextVoice);
    if (nextQuality) {
      setSelectedQuality(nextQuality);
    }

    onApplyPackParams?.({
      language: nextLanguage,
      engine: nextEngine,
      voice: nextVoice,
      quality: nextQuality,
      modelVariant: nextVariant,
    });
  };

  return {
    activeCloud,
    isDesktop,
    isNative,
    hasOnlineDesktop,
    checkingCloud,
    checkCloud,
    languageChoices,
    packExistsForLanguage,
    selectedLanguage,
    effectiveLang,
    handleSelectLanguage,
    selectedEngine,
    selectedLocalVariant,
    zipVoiceAllowed,
    qwen3Allowed,
    localZipVoiceAllowed,
    handleSelectEngine,
    selectedVoice,
    setSelectedVoice,
    voiceSelectOptions,
    voiceIdsWithPack,
    selectedQuality,
    setSelectedQuality,
    activeTotalBytes,
    bookPacks,
    otherBookPacks,
    getLanguagePackStatus,
    getEnginePackStatus,
    getQualityPackStatus,
    getVoicePackInfo,
    isPackLiveActive,
    currentPackId,
    matchedPackId,
    matchingLocalPack,
    matchingCloudPack,
    matchingJob,
    liveProgress,
    resolvedVoiceLabel,
    isGenerating,
    activeGeneratingPackId,
    readyChaptersCount,
    totalExpectedChapters,
    canDownloadPartialWhileGenerating,
    downloadablePackId,
    isDownloadingAny,
    isDownloadingCurrent,
    downloadingPackId,
    downloadProgress,
    submitting,
    actionError,
    handleGenerate,
    handleDownload,
    handleDeleteLocal,
    handleClearGenerated,
    handleApplyPack,
  };
}

export type OfflineAudiobookState = ReturnType<typeof useOfflineAudiobookState>;
