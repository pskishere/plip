import { useEffect, useState, type ComponentType } from 'react';
import {
  createPluginContext,
  type PlipPluginContext,
} from '../../core/plugins/pluginContext';
import { compareSemver } from '../../core/plugins/pluginRegistry';
import {
  isFeaturePluginManifest,
  type SourcePluginManifest,
} from '../../core/plugins/sourceProtocol';
import { isTauriApp } from './tauriBridge';

declare const __PLIP_DEFAULT_PLUGIN_VERSIONS__: Readonly<Record<string, string>> | undefined;
const BUNDLED_DEFAULT_PLUGIN_VERSIONS: Readonly<Record<string, string>> =
  typeof __PLIP_DEFAULT_PLUGIN_VERSIONS__ !== 'undefined' ? __PLIP_DEFAULT_PLUGIN_VERSIONS__ : {};

export const NOTES_FEATURE_PLUGIN_ID = 'plip.notes';
export const AI_FEATURE_PLUGIN_ID = 'plip.ai';

const FALLBACK_DEFAULT_FEATURE_PLUGIN_VERSIONS: Readonly<Record<string, string>> = Object.freeze({
  [NOTES_FEATURE_PLUGIN_ID]: '1.0.171',
  [AI_FEATURE_PLUGIN_ID]: '1.0.171',
});

export interface DefaultFeaturePluginSeed {
  readonly id: string;
  readonly assetPath: string;
  readonly version?: string;
}

export const DEFAULT_FEATURE_PLUGIN_SEEDS: ReadonlyArray<DefaultFeaturePluginSeed> = Object.freeze([
  {
    id: NOTES_FEATURE_PLUGIN_ID,
    assetPath: 'default-plugins/plip.notes.plipx',
    version:
      BUNDLED_DEFAULT_PLUGIN_VERSIONS[NOTES_FEATURE_PLUGIN_ID]
      ?? FALLBACK_DEFAULT_FEATURE_PLUGIN_VERSIONS[NOTES_FEATURE_PLUGIN_ID],
  },
  {
    id: AI_FEATURE_PLUGIN_ID,
    assetPath: 'default-plugins/plip.ai.plipx',
    version:
      BUNDLED_DEFAULT_PLUGIN_VERSIONS[AI_FEATURE_PLUGIN_ID]
      ?? FALLBACK_DEFAULT_FEATURE_PLUGIN_VERSIONS[AI_FEATURE_PLUGIN_ID],
  },
]);

const SEEDED_DEFAULT_PLUGINS_STORAGE_KEY = 'plip.default-feature-plugins.seeded.v1';

export function readSeededDefaultPluginIds(
  storageKey = SEEDED_DEFAULT_PLUGINS_STORAGE_KEY,
): Set<string> {
  const target = typeof window !== 'undefined' ? window.localStorage : null;
  if (!target) return new Set();
  try {
    const raw = target.getItem(storageKey);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0));
  } catch {
    return new Set();
  }
}

function writeSeededDefaultPluginIds(
  ids: ReadonlySet<string>,
  storageKey = SEEDED_DEFAULT_PLUGINS_STORAGE_KEY,
): void {
  const target = typeof window !== 'undefined' ? window.localStorage : null;
  if (!target) return;
  try {
    target.setItem(storageKey, JSON.stringify([...ids].sort()));
  } catch {
    // Ignore storage quota / restricted webview failures.
  }
}

interface SeedDefaultFeaturePluginsDeps {
  readonly seeds?: ReadonlyArray<DefaultFeaturePluginSeed>;
  readonly installedIds: ReadonlySet<string>;
  readonly installedVersions?: ReadonlyMap<string, string>;
  readonly needsTrustMigrationIds?: ReadonlySet<string>;
  readonly refreshInstalled?: boolean;
  readonly storageKey?: string;
  readonly loadArchive: (assetPath: string) => Promise<Uint8Array>;
  readonly installArchive: (bytes: Uint8Array, seed: DefaultFeaturePluginSeed) => Promise<boolean | void>;
}

/**
 * Install default first-party plugins once on first launch, and upgrade already-installed
 * defaults when the app bundles a newer version, when a legacy pre-trust install needs
 * migration to a verified bundled package, or in dev mode. Plugins explicitly uninstalled
 * by the user stay recorded as seeded so they are never reinstalled against the user's
 * choice, and newer user-installed versions are never downgraded.
 */
export async function seedDefaultFeaturePlugins({
  seeds = DEFAULT_FEATURE_PLUGIN_SEEDS,
  installedIds,
  installedVersions,
  needsTrustMigrationIds,
  refreshInstalled = false,
  storageKey = SEEDED_DEFAULT_PLUGINS_STORAGE_KEY,
  loadArchive,
  installArchive,
}: SeedDefaultFeaturePluginsDeps): Promise<boolean> {
  const seeded = readSeededDefaultPluginIds(storageKey);
  let seededChanged = false;
  let installedAny = false;

  for (const seed of seeds) {
    if (installedIds.has(seed.id)) {
      if (!seeded.has(seed.id)) {
        seeded.add(seed.id);
        seededChanged = true;
      }
      const installedVersion = installedVersions?.get(seed.id);
      const isInstalledNewer = Boolean(
        installedVersion && seed.version && compareSemver(installedVersion, seed.version) > 0,
      );
      const hasNewerBundle = Boolean(
        seed.version && installedVersion && compareSemver(seed.version, installedVersion) > 0,
      );
      const needsTrustMigration = Boolean(needsTrustMigrationIds?.has(seed.id));
      if (isInstalledNewer || (!refreshInstalled && !hasNewerBundle && !needsTrustMigration)) {
        continue;
      }
      try {
        const bytes = await loadArchive(seed.assetPath);
        const installed = await installArchive(bytes, seed);
        if (installed !== false) installedAny = true;
      } catch (err) {
        console.warn(`Failed to update default feature plugin ${seed.id}:`, err);
      }
      continue;
    }
    if (seeded.has(seed.id)) continue;

    try {
      const bytes = await loadArchive(seed.assetPath);
      const installed = await installArchive(bytes, seed);
      seeded.add(seed.id);
      seededChanged = true;
      if (installed !== false) installedAny = true;
    } catch (err) {
      console.warn(`Failed to seed default feature plugin ${seed.id}:`, err);
    }
  }

  if (seededChanged) {
    writeSeededDefaultPluginIds(seeded, storageKey);
  }
  return installedAny;
}

const RECOVERABLE_FEATURE_TRUST_ERRORS = new Set([
  'untrusted_feature_plugin',
  'feature_signature_required',
]);

function isRecoverableFeatureTrustError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : String(err);
  return RECOVERABLE_FEATURE_TRUST_ERRORS.has(raw.trim());
}

export interface FeaturePluginActivationRecord {
  readonly manifest: SourcePluginManifest;
  readonly enabled?: boolean;
  readonly hasRollback?: boolean;
  readonly archiveSha256?: string;
  readonly needsTrustMigration?: boolean;
}

interface ReadFeaturePluginEntryWithMigrationDeps {
  readonly record: FeaturePluginActivationRecord;
  readonly seeds?: ReadonlyArray<DefaultFeaturePluginSeed>;
  readonly retriedIds: Set<string>;
  readonly readEntry: (pluginId: string) => Promise<string>;
  readonly loadArchive: (assetPath: string) => Promise<Uint8Array>;
  readonly installArchive: (bytes: Uint8Array) => Promise<SourcePluginManifest | void>;
  readonly onMigrated?: () => Promise<void>;
  readonly getInstalledManifest?: (pluginId: string) => SourcePluginManifest | undefined;
}

/**
 * Read a feature plugin's entry script for activation. As a belt-and-suspenders fallback
 * for legacy pre-trust default plugins, if activation fails with `untrusted_feature_plugin`
 * or `feature_signature_required`, the plugin is enabled, matches a bundled default seed
 * with `installedVersion <= seed.version`, and has not already been retried this session,
 * reinstall once from the app-bundled archive and retry reading the entry. Tampered
 * plugins (`plugin_integrity_mismatch`), newer user-installed versions, disabled plugins,
 * and non-default plugins are strictly rejected without retry.
 */
export async function readFeaturePluginEntryWithDefaultMigration({
  record,
  seeds = DEFAULT_FEATURE_PLUGIN_SEEDS,
  retriedIds,
  readEntry,
  loadArchive,
  installArchive,
  onMigrated,
  getInstalledManifest,
}: ReadFeaturePluginEntryWithMigrationDeps): Promise<{
  readonly source: string;
  readonly manifest: SourcePluginManifest;
  readonly migrated: boolean;
}> {
  const { id, version } = record.manifest;
  try {
    const source = await readEntry(id);
    return { source, manifest: record.manifest, migrated: false };
  } catch (err) {
    if (record.enabled === false || !isRecoverableFeatureTrustError(err) || retriedIds.has(id)) {
      throw err;
    }
    const seed = seeds.find((item) => item.id === id);
    if (!seed?.version || compareSemver(version, seed.version) > 0) {
      throw err;
    }
    retriedIds.add(id);
    let committedManifest: SourcePluginManifest | void;
    try {
      const bytes = await loadArchive(seed.assetPath);
      committedManifest = await installArchive(bytes);
      await onMigrated?.();
    } catch (migrationErr) {
      console.warn(`Failed to migrate legacy default feature plugin ${id}:`, migrationErr);
      throw err;
    }
    const effectiveManifest =
      (committedManifest && typeof committedManifest === 'object' && 'id' in committedManifest
        ? committedManifest
        : undefined)
      ?? getInstalledManifest?.(id)
      ?? record.manifest;
    const source = await readEntry(id);
    return { source, manifest: effectiveManifest, migrated: true };
  }
}

export const FEATURE_PLUGIN_CRASH_GUARD_STORAGE_KEY = 'plip.feature-plugin.crash-guard.v1';
export const FEATURE_PLUGIN_SAFE_MODE_THRESHOLD = 2;

export interface FeaturePluginCrashGuardEntry {
  readonly failures: number;
  readonly safeMode: boolean;
  readonly lastError?: string;
  readonly lastVersion?: string;
  readonly lastArchiveSha256?: string;
  readonly updatedAt: number;
}

export function readFeaturePluginCrashGuard(
  storageKey = FEATURE_PLUGIN_CRASH_GUARD_STORAGE_KEY,
): Record<string, FeaturePluginCrashGuardEntry> {
  const target = typeof window !== 'undefined' ? window.localStorage : null;
  if (!target) return {};
  try {
    const raw = target.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, FeaturePluginCrashGuardEntry> = {};
    for (const [pluginId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!pluginId || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      const obj = value as Record<string, unknown>;
      const failures = typeof obj.failures === 'number' && Number.isFinite(obj.failures) && obj.failures >= 0
        ? Math.floor(obj.failures)
        : 0;
      const safeMode = obj.safeMode === true;
      const lastError = typeof obj.lastError === 'string' && obj.lastError ? obj.lastError : undefined;
      const lastVersion = typeof obj.lastVersion === 'string' && obj.lastVersion ? obj.lastVersion : undefined;
      const lastArchiveSha256 =
        typeof obj.lastArchiveSha256 === 'string' && obj.lastArchiveSha256
          ? obj.lastArchiveSha256
          : undefined;
      const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt)
        ? obj.updatedAt
        : 0;
      out[pluginId] = {
        failures,
        safeMode,
        ...(lastError ? { lastError } : {}),
        ...(lastVersion ? { lastVersion } : {}),
        ...(lastArchiveSha256 ? { lastArchiveSha256 } : {}),
        updatedAt,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function writeFeaturePluginCrashGuard(
  entries: Record<string, FeaturePluginCrashGuardEntry>,
  storageKey = FEATURE_PLUGIN_CRASH_GUARD_STORAGE_KEY,
): void {
  const target = typeof window !== 'undefined' ? window.localStorage : null;
  if (!target) return;
  try {
    target.setItem(storageKey, JSON.stringify(entries));
  } catch {
    // Ignore storage quota / restricted webview failures.
  }
}

export function readFeaturePluginSafeModeIds(
  storageKey = FEATURE_PLUGIN_CRASH_GUARD_STORAGE_KEY,
): Set<string> {
  const guard = readFeaturePluginCrashGuard(storageKey);
  const out = new Set<string>();
  for (const [pluginId, entry] of Object.entries(guard)) {
    if (entry.safeMode) out.add(pluginId);
  }
  return out;
}

function clearFeaturePluginCrashGuardEntry(
  pluginId: string,
  storageKey = FEATURE_PLUGIN_CRASH_GUARD_STORAGE_KEY,
): boolean {
  const guard = readFeaturePluginCrashGuard(storageKey);
  if (!Object.hasOwn(guard, pluginId)) return false;
  delete guard[pluginId];
  writeFeaturePluginCrashGuard(guard, storageKey);
  return true;
}

function recordFeaturePluginActivationFailure(
  pluginId: string,
  details: {
    readonly error: string;
    readonly version?: string;
    readonly archiveSha256?: string;
    readonly threshold?: number;
  },
  storageKey = FEATURE_PLUGIN_CRASH_GUARD_STORAGE_KEY,
): FeaturePluginCrashGuardEntry {
  const threshold = Math.max(1, details.threshold ?? FEATURE_PLUGIN_SAFE_MODE_THRESHOLD);
  const guard = readFeaturePluginCrashGuard(storageKey);
  const prev = guard[pluginId];
  const failures = (prev?.failures ?? 0) + 1;
  const entry: FeaturePluginCrashGuardEntry = {
    failures,
    safeMode: prev?.safeMode === true || failures >= threshold,
    lastError: details.error,
    ...(details.version ? { lastVersion: details.version } : {}),
    ...(details.archiveSha256 ? { lastArchiveSha256: details.archiveSha256 } : {}),
    updatedAt: Date.now(),
  };
  guard[pluginId] = entry;
  writeFeaturePluginCrashGuard(guard, storageKey);
  return entry;
}

export interface FeaturePluginDiagnosticsSink {
  record: (input: {
    pluginId: string;
    category: 'log' | 'call' | 'http' | 'lifecycle';
    level: 'info' | 'warn' | 'error';
    message: string;
    meta?: { errorCode?: string };
  }) => unknown;
}

export interface ActivateFeaturePluginWithRecoveryDeps {
  readonly record: FeaturePluginActivationRecord;
  readonly crashGuardStorageKey?: string;
  readonly safeModeThreshold?: number;
  readonly rollbackAttemptedIds: Set<string>;
  readonly loadEntry: (
    record: FeaturePluginActivationRecord,
  ) => Promise<{
    readonly source: string;
    readonly manifest: SourcePluginManifest;
    readonly archiveSha256?: string;
  }>;
  readonly createContext: (
    pluginId: string,
    manifest: SourcePluginManifest,
  ) => PlipPluginContext;
  readonly createHostResolver: (
    capabilities: ReadonlyArray<SourcePluginManifest['capabilities'][number]>,
  ) => Promise<(specifier: string) => unknown>;
  readonly rollbackPlugin?: (pluginId: string) => Promise<SourcePluginManifest>;
  readonly onRolledBack?: () => Promise<void>;
  readonly getInstalledRecord?: (pluginId: string) => FeaturePluginActivationRecord | undefined;
  readonly diagnostics?: FeaturePluginDiagnosticsSink;
}

export type ActivateFeaturePluginWithRecoveryResult =
  | {
      readonly status: 'activated';
      readonly manifest: SourcePluginManifest;
      readonly archiveSha256?: string;
      readonly exports: Readonly<Record<string, unknown>>;
      readonly context: PlipPluginContext;
      readonly recoveredViaRollback: boolean;
    }
  | {
      readonly status: 'safe-mode';
      readonly manifest: SourcePluginManifest;
      readonly error: string;
      readonly failures: number;
    }
  | {
      readonly status: 'failed';
      readonly manifest: SourcePluginManifest;
      readonly error: string;
      readonly failures: number;
      readonly enteredSafeMode: boolean;
      readonly rollbackAttempted: boolean;
    };

/**
 * Activate a single installed Feature plugin with crash-loop safe-mode protection and
 * single-shot automatic rollback when `record.hasRollback === true`.
 */
export async function activateFeaturePluginWithRecovery({
  record,
  crashGuardStorageKey = FEATURE_PLUGIN_CRASH_GUARD_STORAGE_KEY,
  safeModeThreshold = FEATURE_PLUGIN_SAFE_MODE_THRESHOLD,
  rollbackAttemptedIds,
  loadEntry,
  createContext,
  createHostResolver,
  rollbackPlugin,
  onRolledBack,
  getInstalledRecord,
  diagnostics,
}: ActivateFeaturePluginWithRecoveryDeps): Promise<ActivateFeaturePluginWithRecoveryResult> {
  const { id } = record.manifest;
  const guard = readFeaturePluginCrashGuard(crashGuardStorageKey);
  const existingGuard = guard[id];
  if (existingGuard?.safeMode) {
    return {
      status: 'safe-mode',
      manifest: record.manifest,
      error: existingGuard.lastError ?? 'feature_safe_mode',
      failures: existingGuard.failures,
    };
  }

  const attemptActivation = async (
    targetRecord: FeaturePluginActivationRecord,
  ): Promise<{
    readonly manifest: SourcePluginManifest;
    readonly archiveSha256?: string;
    readonly exports: Readonly<Record<string, unknown>>;
    readonly context: PlipPluginContext;
  }> => {
    const loaded = await loadEntry(targetRecord);
    const effectiveManifest = loaded.manifest;
    const effectiveArchiveSha256 = loaded.archiveSha256 ?? targetRecord.archiveSha256;
    const ctx = createContext(id, effectiveManifest);
    try {
      const requireHost = await createHostResolver(effectiveManifest.capabilities);
      const mod: { exports: Record<string, unknown> } = { exports: {} };
      const factory = new Function('require', 'module', 'exports', loaded.source);
      factory(requireHost, mod, mod.exports);
      const activateFn =
        typeof mod.exports.activate === 'function'
          ? (mod.exports.activate as (pluginCtx: PlipPluginContext) => void | (() => void))
          : undefined;
      const maybeDispose = activateFn ? activateFn(ctx) : undefined;
      if (typeof maybeDispose === 'function') {
        ctx.onDispose(maybeDispose);
      }
      return {
        manifest: effectiveManifest,
        ...(effectiveArchiveSha256 ? { archiveSha256: effectiveArchiveSha256 } : {}),
        exports: mod.exports,
        context: ctx,
      };
    } catch (err) {
      ctx.dispose();
      throw err;
    }
  };

  try {
    const activated = await attemptActivation(record);
    clearFeaturePluginCrashGuardEntry(id, crashGuardStorageKey);
    diagnostics?.record({
      pluginId: id,
      category: 'lifecycle',
      level: 'info',
      message: `Feature plugin activated (v${activated.manifest.version})`,
    });
    return {
      status: 'activated',
      ...activated,
      recoveredViaRollback: false,
    };
  } catch (initialErr) {
    const initialMessage = initialErr instanceof Error ? initialErr.message : String(initialErr);
    const canRollback =
      record.hasRollback === true
      && typeof rollbackPlugin === 'function'
      && !rollbackAttemptedIds.has(id);

    if (canRollback) {
      rollbackAttemptedIds.add(id);
      diagnostics?.record({
        pluginId: id,
        category: 'lifecycle',
        level: 'warn',
        message: `Feature plugin v${record.manifest.version} failed to activate (${initialMessage}); rolling back to previous version`,
        meta: { errorCode: 'auto_rollback' },
      });
      try {
        const rolledBackManifest = await rollbackPlugin(id);
        await onRolledBack?.();
        const refreshedRecord = getInstalledRecord?.(id);
        const retryRecord: FeaturePluginActivationRecord = refreshedRecord ?? {
          manifest: rolledBackManifest,
          enabled: true,
          hasRollback: false,
        };
        const recovered = await attemptActivation(retryRecord);
        clearFeaturePluginCrashGuardEntry(id, crashGuardStorageKey);
        diagnostics?.record({
          pluginId: id,
          category: 'lifecycle',
          level: 'info',
          message: `Feature plugin recovered via automatic rollback (v${recovered.manifest.version})`,
          meta: { errorCode: 'auto_rollback' },
        });
        return {
          status: 'activated',
          ...recovered,
          recoveredViaRollback: true,
        };
      } catch (rollbackErr) {
        const rollbackMessage = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        const combinedMessage = `${initialMessage} (rollback failed: ${rollbackMessage})`;
        const updatedGuard = recordFeaturePluginActivationFailure(
          id,
          {
            error: combinedMessage,
            version: record.manifest.version,
            archiveSha256: record.archiveSha256,
            threshold: safeModeThreshold,
          },
          crashGuardStorageKey,
        );
        diagnostics?.record({
          pluginId: id,
          category: 'lifecycle',
          level: 'error',
          message: updatedGuard.safeMode
            ? `Feature plugin entered safe mode after ${updatedGuard.failures} consecutive failures: ${combinedMessage}`
            : `Feature plugin activation and rollback failed: ${combinedMessage}`,
          meta: { errorCode: updatedGuard.safeMode ? 'feature_safe_mode' : 'feature_load_failed' },
        });
        return {
          status: 'failed',
          manifest: record.manifest,
          error: combinedMessage,
          failures: updatedGuard.failures,
          enteredSafeMode: updatedGuard.safeMode,
          rollbackAttempted: true,
        };
      }
    }

    const updatedGuard = recordFeaturePluginActivationFailure(
      id,
      {
        error: initialMessage,
        version: record.manifest.version,
        archiveSha256: record.archiveSha256,
        threshold: safeModeThreshold,
      },
      crashGuardStorageKey,
    );
    diagnostics?.record({
      pluginId: id,
      category: 'lifecycle',
      level: 'error',
      message: updatedGuard.safeMode
        ? `Feature plugin entered safe mode after ${updatedGuard.failures} consecutive failures: ${initialMessage}`
        : `Feature plugin activation failed: ${initialMessage}`,
      meta: { errorCode: updatedGuard.safeMode ? 'feature_safe_mode' : 'feature_load_failed' },
    });
    return {
      status: 'failed',
      manifest: record.manifest,
      error: initialMessage,
      failures: updatedGuard.failures,
      enteredSafeMode: updatedGuard.safeMode,
      rollbackAttempted: false,
    };
  }
}

interface NotesFeatureExports {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  NotesCenterView?: ComponentType<any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ThoughtDrawer?: ComponentType<any>;
  activate?: (ctx: PlipPluginContext) => void | (() => void);
}

interface AiFeatureExports {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  PlipAgentDrawer?: ComponentType<any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  AiCompanionDrawer?: ComponentType<any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  KnowledgeBaseSettings?: ComponentType<any>;
  activate?: (ctx: PlipPluginContext) => void | (() => void);
}

export interface ActiveFeaturePluginInfo {
  readonly id: string;
  readonly version: string;
  readonly archiveSha256?: string;
  readonly revision: number;
  readonly manifest: SourcePluginManifest;
  readonly exports: Readonly<Record<string, unknown>>;
}

interface ActiveFeaturePluginEntry extends ActiveFeaturePluginInfo {
  readonly context: PlipPluginContext;
}

/**
 * Determine whether an already-active Feature plugin must be unloaded and re-activated
 * because either its semantic `version` or its verified `archiveSha256` content digest changed.
 */
export function shouldReloadActiveFeaturePlugin(
  active: Pick<ActiveFeaturePluginInfo, 'version' | 'archiveSha256'>,
  incoming: Pick<FeaturePluginActivationRecord, 'archiveSha256'> & {
    readonly manifest: Pick<SourcePluginManifest, 'version'>;
  },
): boolean {
  if (incoming.manifest.version !== active.version) return true;
  const prevDigest = active.archiveSha256?.trim().toLowerCase() || undefined;
  const nextDigest = incoming.archiveSha256?.trim().toLowerCase() || undefined;
  return prevDigest !== nextDigest;
}

interface ActiveFeaturePluginsSnapshot {
  readonly hydrated: boolean;
  /** Generic map of every active external feature `.plipx` plugin keyed by `manifest.id`. */
  readonly plugins: Readonly<Record<string, ActiveFeaturePluginInfo>>;
  readonly isInstalled: (pluginId: string) => boolean;
  readonly getExports: <T = Record<string, unknown>>(pluginId: string) => T | null;
  readonly notesInstalled: boolean;
  readonly aiInstalled: boolean;
  readonly notesExports: NotesFeatureExports | null;
  readonly aiExports: AiFeatureExports | null;
  readonly errors: Readonly<Record<string, string>>;
  readonly safeModePlugins: ReadonlySet<string>;
}

const IS_APP_STORE_MODE =
  typeof import.meta.env !== 'undefined' && import.meta.env.MODE === 'app-store';
const EXTERNAL_FEATURE_PLUGINS_SUPPORTED = !IS_APP_STORE_MODE;

/** True when the app runs in native non-App-Store mode where Notes/AI ship as `.plipx` packages. */
export function isExternalFeaturePluginsMode(): boolean {
  return EXTERNAL_FEATURE_PLUGINS_SUPPORTED && isTauriApp();
}

const EMPTY_PLUGINS: Readonly<Record<string, ActiveFeaturePluginInfo>> = Object.freeze({});
const EMPTY_SAFE_MODE_PLUGINS: ReadonlySet<string> = new Set<string>();

const EMPTY_SNAPSHOT: ActiveFeaturePluginsSnapshot = Object.freeze({
  hydrated: true,
  plugins: EMPTY_PLUGINS,
  isInstalled: () => false,
  getExports: () => null,
  notesInstalled: false,
  aiInstalled: false,
  notesExports: null,
  aiExports: null,
  errors: Object.freeze({}),
  safeModePlugins: EMPTY_SAFE_MODE_PLUGINS,
});

let started = false;
let hydrated = false;
let nextPluginRevision = 0;
let syncQueue: Promise<void> = Promise.resolve();
const activePlugins = new Map<string, ActiveFeaturePluginEntry>();
const loadErrors = new Map<string, string>();
const trustRecoveryAttemptedIds = new Set<string>();
const rollbackAttemptedIds = new Set<string>();
const listeners = new Set<() => void>();

export async function loadDefaultFeaturePluginArchive(
  assetPath: string,
  noStore = typeof import.meta.env !== 'undefined' && Boolean(import.meta.env.DEV),
): Promise<Uint8Array> {
  const url = new URL(assetPath, document.baseURI);
  const response = await fetch(url, noStore ? { cache: 'no-store' } : undefined);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} loading ${assetPath}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Find a bundled default feature plugin seed matching the exact plugin ID and version.
 * Used so marketplace installs/reinstalls of the current app-bundled version can stage
 * directly from the verified app bundle without failing on unsigned remote registries.
 */
export function findMatchingBundledFeatureSeed(
  pluginId: string,
  version: string,
  seeds: ReadonlyArray<DefaultFeaturePluginSeed> = DEFAULT_FEATURE_PLUGIN_SEEDS,
): DefaultFeaturePluginSeed | undefined {
  return seeds.find(
    (seed) =>
      seed.id === pluginId
      && Boolean(seed.version)
      && compareSemver(version, seed.version!) === 0,
  );
}

async function installStagedFeaturePluginArchive(bytes: Uint8Array): Promise<SourcePluginManifest> {
  const { commitStagedPlugin, discardStagedPlugin, stagePluginArchive } =
    await import('./pluginHost');
  const staged = await stagePluginArchive(bytes);
  try {
    return await commitStagedPlugin(staged.stageId);
  } catch (err) {
    await discardStagedPlugin(staged.stageId).catch(() => {});
    throw err;
  }
}

function buildSnapshot(): ActiveFeaturePluginsSnapshot {
  const pluginsObj: Record<string, ActiveFeaturePluginInfo> = {};
  for (const [id, entry] of activePlugins.entries()) {
    pluginsObj[id] = {
      id: entry.id,
      version: entry.version,
      ...(entry.archiveSha256 ? { archiveSha256: entry.archiveSha256 } : {}),
      revision: entry.revision,
      manifest: entry.manifest,
      exports: entry.exports,
    };
  }
  const plugins = Object.freeze(pluginsObj);
  const notes = plugins[NOTES_FEATURE_PLUGIN_ID];
  const ai = plugins[AI_FEATURE_PLUGIN_ID];
  const safeModeIds = readFeaturePluginSafeModeIds();
  return {
    hydrated,
    plugins,
    isInstalled: (pluginId: string) => Boolean(plugins[pluginId]),
    getExports: <T = Record<string, unknown>>(pluginId: string) =>
      ((plugins[pluginId]?.exports as T | undefined) ?? null),
    notesInstalled: Boolean(notes),
    aiInstalled: Boolean(ai),
    notesExports: (notes?.exports as NotesFeatureExports | undefined) ?? null,
    aiExports: (ai?.exports as AiFeatureExports | undefined) ?? null,
    errors: Object.fromEntries(loadErrors),
    safeModePlugins: safeModeIds.size === 0 ? EMPTY_SAFE_MODE_PLUGINS : safeModeIds,
  };
}

let cachedSnapshot: ActiveFeaturePluginsSnapshot = {
  hydrated: false,
  plugins: EMPTY_PLUGINS,
  isInstalled: () => false,
  getExports: () => null,
  notesInstalled: false,
  aiInstalled: false,
  notesExports: null,
  aiExports: null,
  errors: {},
  safeModePlugins: EMPTY_SAFE_MODE_PLUGINS,
};

function emit() {
  cachedSnapshot = buildSnapshot();
  for (const listener of listeners) listener();
}

/**
 * Exit safe mode for a Feature plugin after repeated activation crashes, clearing its
 * crash-guard counter and scheduling a fresh activation attempt when running in native mode.
 */
export function clearFeaturePluginSafeMode(
  pluginId: string,
  storageKey = FEATURE_PLUGIN_CRASH_GUARD_STORAGE_KEY,
): void {
  if (!pluginId) return;
  clearFeaturePluginCrashGuardEntry(pluginId, storageKey);
  if (storageKey === FEATURE_PLUGIN_CRASH_GUARD_STORAGE_KEY) {
    rollbackAttemptedIds.delete(pluginId);
    loadErrors.delete(pluginId);
    emit();
    if (started && isExternalFeaturePluginsMode()) {
      scheduleReconcile();
    }
  }
}

function disposePlugin(id: string) {
  const existing = activePlugins.get(id);
  if (!existing) return;
  activePlugins.delete(id);
  try {
    existing.context.dispose();
  } catch (err) {
    console.error(`Error disposing feature plugin ${id}`, err);
  }
}

async function reconcileInstalledFeaturePlugins(): Promise<void> {
  if (import.meta.env.MODE === 'app-store' || !isTauriApp()) return;
  const {
    getNativePluginRuntime,
    getPluginDiagnosticsStore,
    readPluginEntry,
    rollbackPlugin,
  } = await import('./pluginHost');
  const runtime = getNativePluginRuntime();
  const diagnostics = getPluginDiagnosticsStore();
  const allInstalled = runtime.getInstalled() as ReadonlyArray<FeaturePluginActivationRecord>;
  const allInstalledIds = new Set(allInstalled.map((record) => record.manifest.id));
  const installed = allInstalled.filter(
    (record) => record.enabled !== false && isFeaturePluginManifest(record.manifest),
  );

  const nextById = new Map(installed.map((record) => [record.manifest.id, record]));
  let changed = false;

  // Clear stale crash-guard state once a plugin has been uninstalled.
  const currentGuard = readFeaturePluginCrashGuard();
  let guardChanged = false;
  for (const guardedId of Object.keys(currentGuard)) {
    if (!allInstalledIds.has(guardedId)) {
      delete currentGuard[guardedId];
      rollbackAttemptedIds.delete(guardedId);
      guardChanged = true;
    }
  }
  if (guardChanged) {
    writeFeaturePluginCrashGuard(currentGuard);
    changed = true;
  }

  // Unload removed, disabled, or updated (version OR archiveSha256 changed) feature plugins first.
  for (const [id, active] of [...activePlugins.entries()]) {
    const incoming = nextById.get(id);
    if (!incoming || shouldReloadActiveFeaturePlugin(active, incoming)) {
      disposePlugin(id);
      loadErrors.delete(id);
      changed = true;
    }
  }
  for (const id of [...loadErrors.keys()]) {
    if (!nextById.has(id)) {
      loadErrors.delete(id);
      changed = true;
    }
  }

  // Load and activate newly installed or updated feature plugins.
  const toLoad = installed.filter((record) => !activePlugins.has(record.manifest.id));
  if (import.meta.env.MODE !== 'app-store' && toLoad.length > 0) {
    const { createFeatureHostResolver } = await import('./featureHostBridge');
    for (const record of toLoad) {
      const { id } = record.manifest;
      const result = await activateFeaturePluginWithRecovery({
        record,
        rollbackAttemptedIds,
        loadEntry: async (targetRecord) => {
          const loaded = await readFeaturePluginEntryWithDefaultMigration({
            record: targetRecord,
            retriedIds: trustRecoveryAttemptedIds,
            readEntry: readPluginEntry,
            loadArchive: (assetPath) => loadDefaultFeaturePluginArchive(assetPath),
            installArchive: installStagedFeaturePluginArchive,
            onMigrated: async () => {
              await runtime.refresh().catch(() => {});
            },
            getInstalledManifest: (pluginId) =>
              runtime.getInstalled().find((item) => item.manifest.id === pluginId)?.manifest,
          });
          const refreshed = (
            runtime.getInstalled() as ReadonlyArray<FeaturePluginActivationRecord>
          ).find((item) => item.manifest.id === targetRecord.manifest.id);
          return {
            source: loaded.source,
            manifest: loaded.manifest,
            archiveSha256: loaded.migrated ? refreshed?.archiveSha256 : targetRecord.archiveSha256,
          };
        },
        createContext: (pluginId) =>
          createPluginContext(pluginId, {
            grant: { allowPrivate: pluginId === NOTES_FEATURE_PLUGIN_ID },
          }),
        createHostResolver: (capabilities) => createFeatureHostResolver(capabilities),
        rollbackPlugin,
        onRolledBack: async () => {
          await runtime.refresh().catch(() => {});
        },
        getInstalledRecord: (pluginId) =>
          (runtime.getInstalled() as ReadonlyArray<FeaturePluginActivationRecord>).find(
            (item) => item.manifest.id === pluginId,
          ),
        diagnostics,
      });

      if (result.status === 'activated') {
        activePlugins.set(id, {
          id,
          version: result.manifest.version,
          ...(result.archiveSha256 ? { archiveSha256: result.archiveSha256 } : {}),
          revision: ++nextPluginRevision,
          manifest: result.manifest,
          exports: result.exports,
          context: result.context,
        });
        loadErrors.delete(id);
        changed = true;
      } else if (result.status === 'safe-mode') {
        if (loadErrors.get(id) !== result.error) {
          loadErrors.set(id, result.error);
          changed = true;
        }
      } else {
        console.error(
          `Failed to activate feature plugin ${id}@${result.manifest.version}:`,
          result.error,
        );
        loadErrors.set(id, result.error);
        changed = true;
      }
    }
  }

  if (!hydrated) {
    hydrated = true;
    changed = true;
  }
  if (changed) emit();
}

function scheduleReconcile() {
  syncQueue = syncQueue
    .then(() => reconcileInstalledFeaturePlugins())
    .catch((err) => {
      console.error('Feature plugin reconciliation failed:', err);
    });
}

async function devRefreshDefaultFeaturePlugin(pluginId: string): Promise<void> {
  if (!import.meta.env.DEV || import.meta.env.MODE === 'app-store' || !isTauriApp()) return;
  const seed = DEFAULT_FEATURE_PLUGIN_SEEDS.find((item) => item.id === pluginId);
  if (!seed) return;
  const { commitStagedPlugin, discardStagedPlugin, getNativePluginRuntime, stagePluginArchive } =
    await import('./pluginHost');
  const runtime = getNativePluginRuntime();
  const existingRecord = (
    runtime.getInstalled() as ReadonlyArray<FeaturePluginActivationRecord>
  ).find((record) => record.manifest.id === pluginId);
  if (!existingRecord) return;
  const bytes = await loadDefaultFeaturePluginArchive(seed.assetPath, true);
  const staged = await stagePluginArchive(bytes);
  const active = activePlugins.get(pluginId);
  if (
    active
    && !loadErrors.has(pluginId)
    && active.version === staged.manifest.version
    && active.archiveSha256?.toLowerCase() === staged.sha256.toLowerCase()
    && existingRecord.archiveSha256?.toLowerCase() === staged.sha256.toLowerCase()
  ) {
    await discardStagedPlugin(staged.stageId).catch(() => {});
    return;
  }
  try {
    await commitStagedPlugin(staged.stageId);
  } catch (err) {
    await discardStagedPlugin(staged.stageId).catch(() => {});
    throw err;
  }
  disposePlugin(pluginId);
  loadErrors.delete(pluginId);
  clearFeaturePluginCrashGuardEntry(pluginId);
  rollbackAttemptedIds.delete(pluginId);
  await runtime.refresh().catch(() => {});
  if (!started) {
    await reconcileInstalledFeaturePlugins();
  }
}

if (import.meta.hot) {
  import.meta.hot.on('plip:feature-plugin-changed', (payload: { id?: string }) => {
    const id = payload?.id;
    if (!id) return;
    syncQueue = syncQueue
      .then(() => devRefreshDefaultFeaturePlugin(id))
      .catch((err) => {
        console.error(`Dev reload failed for feature plugin ${id}:`, err);
      });
  });
}

async function sha256BytesHex(bytes: Uint8Array): Promise<string | null> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return null;
  try {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

function ensureStarted() {
  if (import.meta.env.MODE === 'app-store' || !isTauriApp() || started) return;
  started = true;
  void import('./pluginHost')
    .then(async ({ getNativePluginRuntime }) => {
      const runtime = getNativePluginRuntime();
      await runtime.refresh().catch(() => {});
      const installedRecords = runtime.getInstalled() as ReadonlyArray<FeaturePluginActivationRecord>;
      const installedIds = new Set(installedRecords.map((record) => record.manifest.id));
      const installedVersions = new Map(
        installedRecords.map((record) => [record.manifest.id, record.manifest.version]),
      );
      const installedSha256s = new Map(
        installedRecords
          .filter((record) => typeof record.archiveSha256 === 'string' && record.archiveSha256.trim().length > 0)
          .map((record) => [record.manifest.id, record.archiveSha256!.trim().toLowerCase()]),
      );
      const needsTrustMigrationIds = new Set(
        installedRecords
          .filter((record) => record.needsTrustMigration === true)
          .map((record) => record.manifest.id),
      );
      const seededAny = await seedDefaultFeaturePlugins({
        installedIds,
        installedVersions,
        needsTrustMigrationIds,
        refreshInstalled: Boolean(import.meta.env.DEV),
        loadArchive: (assetPath) => loadDefaultFeaturePluginArchive(assetPath),
        installArchive: async (bytes, seed) => {
          const existingSha = installedSha256s.get(seed.id);
          if (existingSha && !needsTrustMigrationIds.has(seed.id)) {
            const incomingSha = await sha256BytesHex(bytes);
            if (incomingSha && incomingSha === existingSha) {
              return false;
            }
          }
          await installStagedFeaturePluginArchive(bytes);
          return true;
        },
      }).catch(() => false);
      if (seededAny) {
        await runtime.refresh().catch(() => {});
      }
      runtime.subscribe(() => {
        scheduleReconcile();
      });
      scheduleReconcile();
    })
    .catch(() => {
      hydrated = true;
      emit();
    });
}

/** Reactive hook exposing installed & dynamically loaded `.plipx` UI feature plugins. */
export function useActiveFeaturePlugins(): ActiveFeaturePluginsSnapshot {
  const [snapshot, setSnapshot] = useState<ActiveFeaturePluginsSnapshot>(() =>
    isExternalFeaturePluginsMode() ? cachedSnapshot : EMPTY_SNAPSHOT,
  );

  useEffect(() => {
    if (!isExternalFeaturePluginsMode()) return;
    const onChange = () => setSnapshot(cachedSnapshot);
    listeners.add(onChange);
    ensureStarted();
    setSnapshot(cachedSnapshot);
    return () => {
      listeners.delete(onChange);
    };
  }, []);

  return isExternalFeaturePluginsMode() ? snapshot : EMPTY_SNAPSHOT;
}
