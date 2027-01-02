import {
  localizePluginLabel,
  translatePlugin,
  type Message as HostMessage,
  type PlipPluginContext,
} from '../../core/plugins/hostSdk';
import { NOTES_TRANSLATIONS, type NotesOwnedMessage } from './i18nCatalog';

export { NOTES_TRANSLATIONS, type NotesOwnedMessage } from './i18nCatalog';
export type NotesMessage = NotesOwnedMessage | HostMessage;
export type Message = NotesMessage;

let activePluginId = 'plip.notes';

export function registerNotesTranslations(ctx: PlipPluginContext): () => void {
  activePluginId = ctx.pluginId;
  return ctx.registerTranslations(NOTES_TRANSLATIONS);
}

type Values = Record<string, string | number | boolean | null | undefined>;

export function translate(message: NotesMessage, values?: Values): string {
  return translatePlugin(activePluginId, message, values, NOTES_TRANSLATIONS);
}

export function localizeLabel(label: string): string {
  return localizePluginLabel(activePluginId, label, NOTES_TRANSLATIONS);
}
