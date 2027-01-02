/**
 * Tailwind Heroicons v2 Icon Library for Plip
 * Uses official `@heroicons/react` (`24/outline`, `24/solid`, `16/solid`) paired
 * with matching 1.5px round-cap geometric SVGs for domain-specific reader icons.
 */
import React from 'react';
import {
  AdjustmentsHorizontalIcon,
  ArrowDownIcon,
  ArrowDownOnSquareIcon,
  ArrowDownTrayIcon,
  ArrowLeftIcon,
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  ArrowUpRightIcon,
  ArrowUpTrayIcon,
  ArrowUturnLeftIcon,
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  BookOpenIcon,
  BookmarkIcon,
  CalendarIcon,
  ChartBarIcon,
  ChatBubbleBottomCenterTextIcon,
  ChatBubbleOvalLeftEllipsisIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleStackIcon,
  ClockIcon,
  Cog6ToothIcon,
  CommandLineIcon,
  ComputerDesktopIcon,
  DevicePhoneMobileIcon,
  DocumentDuplicateIcon,
  DocumentPlusIcon,
  DocumentTextIcon,
  EllipsisHorizontalIcon,
  ExclamationCircleIcon,
  EyeIcon,
  EyeSlashIcon,
  FireIcon,
  FolderPlusIcon,
  GlobeAltIcon,
  InformationCircleIcon,
  LanguageIcon,
  LinkIcon,
  ListBulletIcon,
  LockClosedIcon,
  LockOpenIcon,
  MagnifyingGlassIcon,
  MinusIcon,
  MoonIcon,
  PaperAirplaneIcon,
  PencilIcon,
  PhotoIcon,
  PlusIcon,
  QueueListIcon,
  RectangleStackIcon,
  SparklesIcon,
  SpeakerWaveIcon,
  Squares2X2Icon,
  SunIcon,
  SwatchIcon,
  TrashIcon,
  TrophyIcon,
  UserCircleIcon,
  UserIcon,
  WifiIcon,
  WrenchIcon,
} from '@heroicons/react/24/outline';
import {
  PauseIcon as SolidPauseIcon,
  PlayIcon as SolidPlayIcon,
  StopIcon as SolidStopIcon,
} from '@heroicons/react/24/solid';
import {
  CheckIcon as MicroCheckIcon,
  ChevronUpDownIcon as MicroChevronUpDownIcon,
  XMarkIcon as MicroXMarkIcon,
} from '@heroicons/react/16/solid';

export interface IconProps extends React.SVGProps<SVGSVGElement> {
  size?: number | string;
  strokeWidth?: number | string;
}

export type IconComponent = React.FC<IconProps>;

type HeroiconComponent = React.ForwardRefExoticComponent<
  Omit<React.SVGProps<SVGSVGElement>, 'ref'> & {
    title?: string;
    titleId?: string;
  } & React.RefAttributes<SVGSVGElement>
>;

function wrapHeroicon(
  displayName: string,
  HeroIcon: HeroiconComponent,
  options?: { solid?: boolean; defaultStrokeWidth?: number },
): IconComponent {
  const Icon: IconComponent = ({ size, strokeWidth, className, style, ...rest }) => {
    const strokeProp = options?.solid
      ? {}
      : strokeWidth !== undefined
        ? { strokeWidth }
        : options?.defaultStrokeWidth !== undefined
          ? { strokeWidth: options.defaultStrokeWidth }
          : {};
    return (
      <HeroIcon
        width={size ?? '1em'}
        height={size ?? '1em'}
        aria-hidden={rest['aria-label'] ? undefined : true}
        focusable="false"
        className={`block shrink-0 ${className ?? ''}`.trim()}
        style={style}
        {...strokeProp}
        {...rest}
      />
    );
  };
  Icon.displayName = `Heroicon(${displayName})`;
  return Icon;
}

function createHeroStyleStrokeIcon(
  displayName: string,
  renderPaths: () => React.ReactNode,
  defaultStrokeWidth = 1.5,
): IconComponent {
  const children = renderPaths();
  const Icon: IconComponent = ({ size, strokeWidth, className, style, ...rest }) => (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width={size ?? '1em'}
      height={size ?? '1em'}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth ?? defaultStrokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={rest['aria-label'] ? undefined : true}
      data-slot="icon"
      focusable="false"
      className={`block shrink-0 ${className ?? ''}`.trim()}
      style={style}
      {...rest}
    >
      {children}
    </svg>
  );
  Icon.displayName = `Heroicon(${displayName})`;
  return Icon;
}

// ============================================================================
// Official Tailwind Heroicons v2 (`24/outline`, `24/solid`, `16/solid`)
// ============================================================================
export const ArrowDown: IconComponent = wrapHeroicon('ArrowDown', ArrowDownIcon);
export const ArrowLeft: IconComponent = wrapHeroicon('ArrowLeft', ArrowLeftIcon);
export const ArrowUpRight: IconComponent = wrapHeroicon('ArrowUpRight', ArrowUpRightIcon);
export const Award: IconComponent = wrapHeroicon('Award', TrophyIcon);
export const BarChart3: IconComponent = wrapHeroicon('BarChart3', ChartBarIcon);
export const BookOpen: IconComponent = wrapHeroicon('BookOpen', BookOpenIcon);
export const Bookmark: IconComponent = wrapHeroicon('Bookmark', BookmarkIcon);
export const Calendar: IconComponent = wrapHeroicon('Calendar', CalendarIcon);
export const Check: IconComponent = wrapHeroicon('Check', MicroCheckIcon, { solid: true });
export const CheckCircle2: IconComponent = wrapHeroicon('CheckCircle2', CheckCircleIcon);
export const ChevronDown: IconComponent = wrapHeroicon('ChevronDown', ChevronDownIcon, { defaultStrokeWidth: 1.7 });
export const ChevronLeft: IconComponent = wrapHeroicon('ChevronLeft', ChevronLeftIcon, { defaultStrokeWidth: 1.7 });
export const ChevronRight: IconComponent = wrapHeroicon('ChevronRight', ChevronRightIcon, { defaultStrokeWidth: 1.7 });
export const ChevronUpDown: IconComponent = wrapHeroicon('ChevronUpDown', MicroChevronUpDownIcon, { solid: true });
export const CircleAlert: IconComponent = wrapHeroicon('CircleAlert', ExclamationCircleIcon);
export const Clock: IconComponent = wrapHeroicon('Clock', ClockIcon);
export const ComputerDesktop: IconComponent = wrapHeroicon('ComputerDesktop', ComputerDesktopIcon);
export const Copy: IconComponent = wrapHeroicon('Copy', DocumentDuplicateIcon);
export const Database: IconComponent = wrapHeroicon('Database', CircleStackIcon);
export const DevicePhoneMobile: IconComponent = wrapHeroicon('DevicePhoneMobile', DevicePhoneMobileIcon);
export const Download: IconComponent = wrapHeroicon('Download', ArrowDownTrayIcon);
export const ExternalLink: IconComponent = wrapHeroicon('ExternalLink', ArrowTopRightOnSquareIcon);
export const Eye: IconComponent = wrapHeroicon('Eye', EyeIcon);
export const EyeOff: IconComponent = wrapHeroicon('EyeOff', EyeSlashIcon);
export const FilePlus2: IconComponent = wrapHeroicon('FilePlus2', DocumentPlusIcon);
export const FileText: IconComponent = wrapHeroicon('FileText', DocumentTextIcon);
export const Flame: IconComponent = wrapHeroicon('Flame', FireIcon);
export const FolderPlus: IconComponent = wrapHeroicon('FolderPlus', FolderPlusIcon);
export const Globe: IconComponent = wrapHeroicon('Globe', GlobeAltIcon);
export const Grid2x2: IconComponent = wrapHeroicon('Grid2x2', Squares2X2Icon);
export const ImagePlus: IconComponent = wrapHeroicon('ImagePlus', PhotoIcon);
export const Import: IconComponent = wrapHeroicon('Import', ArrowDownOnSquareIcon);
export const Info: IconComponent = wrapHeroicon('Info', InformationCircleIcon);
export const Languages: IconComponent = wrapHeroicon('Languages', LanguageIcon);
export const Layers: IconComponent = wrapHeroicon('Layers', RectangleStackIcon);
export const Link2: IconComponent = wrapHeroicon('Link2', LinkIcon);
export const List: IconComponent = wrapHeroicon('List', ListBulletIcon);
export const Lock: IconComponent = wrapHeroicon('Lock', LockClosedIcon);
export const Maximize2: IconComponent = wrapHeroicon('Maximize2', ArrowsPointingOutIcon);
export const MessageSquare: IconComponent = wrapHeroicon('MessageSquare', ChatBubbleOvalLeftEllipsisIcon);
export const MessageSquarePlus: IconComponent = wrapHeroicon('MessageSquarePlus', ChatBubbleBottomCenterTextIcon);
export const Minimize2: IconComponent = wrapHeroicon('Minimize2', ArrowsPointingInIcon);
export const Minus: IconComponent = wrapHeroicon('Minus', MinusIcon, { defaultStrokeWidth: 1.7 });
export const Moon: IconComponent = wrapHeroicon('Moon', MoonIcon);
export const MoreHorizontal: IconComponent = wrapHeroicon('MoreHorizontal', EllipsisHorizontalIcon);
export const Palette: IconComponent = wrapHeroicon('Palette', SwatchIcon);
export const Pause: IconComponent = wrapHeroicon('Pause', SolidPauseIcon, { solid: true });
export const Pencil: IconComponent = wrapHeroicon('Pencil', PencilIcon);
export const Play: IconComponent = wrapHeroicon('Play', SolidPlayIcon, { solid: true });
export const Plus: IconComponent = wrapHeroicon('Plus', PlusIcon, { defaultStrokeWidth: 1.7 });
export const RefreshCw: IconComponent = wrapHeroicon('RefreshCw', ArrowPathIcon);
export const RotateCcw: IconComponent = wrapHeroicon('RotateCcw', ArrowUturnLeftIcon);
export const ScrollText: IconComponent = wrapHeroicon('ScrollText', QueueListIcon);
export const Search: IconComponent = wrapHeroicon('Search', MagnifyingGlassIcon);
export const Send: IconComponent = wrapHeroicon('Send', PaperAirplaneIcon);
export const Settings2: IconComponent = wrapHeroicon('Settings2', Cog6ToothIcon);
export const Sliders: IconComponent = wrapHeroicon('Sliders', AdjustmentsHorizontalIcon);
export const Sparkles: IconComponent = wrapHeroicon('Sparkles', SparklesIcon);
export const Square: IconComponent = wrapHeroicon('Square', SolidStopIcon, { solid: true });
export const SquareTerminal: IconComponent = wrapHeroicon('SquareTerminal', CommandLineIcon);
export const Sun: IconComponent = wrapHeroicon('Sun', SunIcon);
export const Trash2: IconComponent = wrapHeroicon('Trash2', TrashIcon);
export const Unlock: IconComponent = wrapHeroicon('Unlock', LockOpenIcon);
export const Upload: IconComponent = wrapHeroicon('Upload', ArrowUpTrayIcon);
export const User: IconComponent = wrapHeroicon('User', UserIcon);
export const UserRound: IconComponent = wrapHeroicon('UserRound', UserCircleIcon);
export const Volume2: IconComponent = wrapHeroicon('Volume2', SpeakerWaveIcon);
export const Wifi: IconComponent = wrapHeroicon('Wifi', WifiIcon);
export const Wrench: IconComponent = wrapHeroicon('Wrench', WrenchIcon);
export const X: IconComponent = wrapHeroicon('X', MicroXMarkIcon, { solid: true });

// ============================================================================
// Matching Heroicons-style (24×24, 1.5px round-cap) Reader & Audio Glyphs
// ============================================================================
export const BookmarkPlus: IconComponent = createHeroStyleStrokeIcon('BookmarkPlus', () => (
  <>
    <path d="M17.593 3.322c1.1.128 1.907 1.077 1.907 2.185V21L12 17.25 4.5 21V5.507c0-1.108.806-2.057 1.907-2.185a48.507 48.507 0 0 1 11.186 0Z" />
    <path d="M12 7.75v4.5M9.75 10h4.5" />
  </>
));

export const Bot: IconComponent = createHeroStyleStrokeIcon('Bot', () => (
  <>
    <circle cx="12" cy="4.25" r="1" fill="currentColor" stroke="none" />
    <path d="M12 5.25v2.25" />
    <rect x="4.5" y="7.5" width="15" height="12" rx="3.25" />
    <path d="M3 13.5h1.5M19.5 13.5h1.5" />
    <path d="M9.5 12.5v2M14.5 12.5v2" />
  </>
));

export const Columns2: IconComponent = createHeroStyleStrokeIcon('Columns2', () => (
  <>
    <rect x="3.75" y="4.5" width="16.5" height="15" rx="2.25" />
    <path d="M12 4.5v15" />
  </>
));

export const Command: IconComponent = createHeroStyleStrokeIcon('Command', () => (
  <path d="M8.25 6.75a2.25 2.25 0 1 0-2.25 2.25h12a2.25 2.25 0 1 0-2.25-2.25v10.5a2.25 2.25 0 1 0 2.25-2.25H6a2.25 2.25 0 1 0 2.25 2.25V6.75Z" />
));

export const Forward15: IconComponent = createHeroStyleStrokeIcon('Forward15', () => (
  <>
    <path d="M19.5 12.75a7.5 7.5 0 1 1-2.52-5.61l1.77 1.61" />
    <path d="M18.75 4.75v4h-4" />
    <path d="M9.5 11l1-.75v4.5" />
    <path d="M15 10.25h-2v2h1.1a1.25 1.25 0 1 1 0 2.5h-1.35" />
  </>
));

export const Rewind15: IconComponent = createHeroStyleStrokeIcon('Rewind15', () => (
  <>
    <path d="M4.5 12.75a7.5 7.5 0 1 0 2.52-5.61L5.25 8.75" />
    <path d="M5.25 4.75v4h4" />
    <path d="M9.5 11l1-.75v4.5" />
    <path d="M15 10.25h-2v2h1.1a1.25 1.25 0 1 1 0 2.5h-1.35" />
  </>
));

export const AudioLines: IconComponent = createHeroStyleStrokeIcon('AudioLines', () => (
  <>
    <path d="M4.5 10.5v3" />
    <path d="M8.25 7.5v9" />
    <path d="M12 4.5v15" />
    <path d="M15.75 7.5v9" />
    <path d="M19.5 10.5v3" />
  </>
), 1.75);

export const Headphones: IconComponent = createHeroStyleStrokeIcon('Headphones', () => (
  <>
    <path d="M4.5 14.25V12a7.5 7.5 0 0 1 15 0v2.25" />
    <rect x="3.75" y="13.5" width="3.75" height="6" rx="1.5" />
    <rect x="16.5" y="13.5" width="3.75" height="6" rx="1.5" />
  </>
));

export const Highlighter: IconComponent = createHeroStyleStrokeIcon('Highlighter', () => (
  <>
    <path d="m15.25 4.25 4.5 4.5-9 9-4.5-4.5 9-9Z" />
    <path d="m6.25 13.25-2 4.25 2.25 2.25 4.25-2" />
    <path d="M13.5 19.75h6.75" />
  </>
));

export const History: IconComponent = createHeroStyleStrokeIcon('History', () => (
  <>
    <path d="M3.75 12a8.25 8.25 0 1 0 2.42-5.83L4.5 7.85" />
    <path d="M4.5 4.5v3.35h3.35" />
    <path d="M12 7.5v4.5l3 1.75" />
  </>
));

export const Keyboard: IconComponent = createHeroStyleStrokeIcon('Keyboard', () => (
  <>
    <rect x="3" y="5.75" width="18" height="12.5" rx="2.25" />
    <path d="M6.75 9.5h.01M10.25 9.5h.01M13.75 9.5h.01M17.25 9.5h.01M6.75 12.5h.01M10.25 12.5h.01M13.75 12.5h.01M17.25 12.5h.01M8.25 15.25h7.5" />
  </>
));

export const Loader2: IconComponent = createHeroStyleStrokeIcon('Loader2', () => (
  <path d="M20.25 12a8.25 8.25 0 1 1-2.42-5.83" />
), 1.85);

export const LoaderCircle: IconComponent = Loader2;

export const Pin: IconComponent = createHeroStyleStrokeIcon('Pin', () => (
  <>
    <path d="m14.25 3.75 6 6" />
    <path d="m15.75 5.25-4.5 4.5a3.75 3.75 0 0 0-3.75.75l5.25 5.25a3.75 3.75 0 0 0 .75-3.75l4.5-4.5" />
    <path d="M9.75 14.25 4.5 19.5" />
  </>
));

export const Type: IconComponent = createHeroStyleStrokeIcon('Type', () => (
  <>
    <path d="M3.75 6.75V5.25h16.5v1.5" />
    <path d="M12 5.25v13.5" />
    <path d="M9 18.75h6" />
  </>
));
