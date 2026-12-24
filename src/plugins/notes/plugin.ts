import type { Message } from '../../lib/i18n';
import type { BuiltinPluginDefinition } from '../../core/plugins/builtinPlugins';
import { Highlighter } from '../../components/icons/IconfontIcons';
import { NOTES_PLUGIN_ID, registerNotesPlugin } from './register';

/**
 * `feature.notes` contribution manifest. `Annotation` / `Bookmark` tables, CRUD and
 * highlight rendering stay in the host; this plugin contributes the notes center,
 * thought drawer, and agent note tools.
 */
export const notesPlugin: BuiltinPluginDefinition<Message, typeof Highlighter> = {
  id: NOTES_PLUGIN_ID,
  prefKey: 'notes',
  version: '1.0.0',
  author: 'Plip',
  capabilities: ['notes-center', 'reader-drawer', 'agent-tools'],
  name: '笔记',
  description: '划线、想法、笔记中心与 AI 笔记工具；关闭后保留所有本地与云端笔记。',
  icon: Highlighter,
  nav: [{ id: 'notes', label: '笔记', icon: Highlighter, order: 40, priority: 'secondary' }],
  commands: [
    {
      id: 'notes',
      label: '读书笔记',
      icon: Highlighter,
      order: 40,
      iconClassName: 'text-amber-500',
      target: { tab: 'notes' },
    },
  ],
  activate: registerNotesPlugin,
};
