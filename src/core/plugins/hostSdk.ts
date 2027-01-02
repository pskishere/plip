/**
 * Canonical versioned Host SDK (`@plip-host/sdk`, API v1) for Plip built-in and
 * external feature `.plipx` plugins.
 *
 * Uses static named re-exports so Vite/Rolldown tree-shakes unused symbols in Web &
 * App Store builds, while `scripts/build-feature-plugins.mjs` collapses every import
 * from this module (and its pure-TS subset `hostSdkCore.ts`) into the single stable
 * external specifier `@plip-host/sdk`.
 */
export * from './hostSdkCore';

// React plugin runtime context
export { useBuiltinPlugins } from './builtinPluginsContext';

// UI primitives & tree-shakable icon exports
export {
  ArrowDown,
  ArrowUpRight,
  BookOpen,
  BookmarkPlus,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Clock,
  Copy,
  Database,
  Download,
  ExternalLink,
  FileText,
  Globe,
  Headphones,
  Highlighter,
  History,
  ImagePlus,
  Layers,
  Loader2,
  LoaderCircle,
  Maximize2,
  MessageSquare,
  Minimize2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Sliders,
  Sparkles,
  Square,
  SquareTerminal,
  Trash2,
  UserRound,
  Wrench,
  X,
} from '../../components/icons/IconfontIcons';
export { Badge, type BadgeProps, type BadgeSize, type BadgeTone } from '../../components/common/Badge';
export { BookCover } from '../../components/common/BookCover';
export { Button, type ButtonProps, type ButtonSize, type ButtonVariant } from '../../components/common/Button';
export { Checkbox, type CheckboxProps } from '../../components/common/Checkbox';
export {
  DeclarativeUiRenderer,
  type DeclarativeUiRendererProps,
} from '../../components/common/DeclarativeUiRenderer';
export { Drawer, DrawerCloseButton, DrawerHeader } from '../../components/common/Drawer';
export { MotionPresence, PopoverPresence } from '../../components/common/MotionPresence';
export { NavBackButton } from '../../components/common/NavBackButton';
export { SettingsModule } from '../../components/profile/SettingsModule';
export {
  SegmentedControl,
  type SegmentedControlOption,
  type SegmentedControlProps,
  type SegmentedControlSize,
} from '../../components/common/SegmentedControl';
export { Switch, type SwitchProps } from '../../components/common/Switch';
export {
  ReaderSlideDrawer,
  readerDrawerHeaderPadding,
} from '../../components/reader/ReaderSlideDrawer';
export { useExitTransition } from '../../hooks/useExitTransition';
export { useListTransition } from '../../hooks/useListTransition';
export { useFoldableViewport } from '../../lib/foldable';
export { isIosDevice } from '../../lib/iosKeyboard';
