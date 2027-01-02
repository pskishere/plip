import { translate } from '../../lib/i18n';
import { PlipLogo } from '../common/PlipLogo';
import { Import } from '../icons/IconfontIcons';

interface EmptyBookshelfProps {
  onTriggerImport?: () => void;
}

export function EmptyBookshelf({ onTriggerImport }: EmptyBookshelfProps) {
  return (
    <section className="mx-auto flex max-w-md flex-col items-center px-2 pb-8 pt-[clamp(2rem,11vh,6.5rem)] text-center">
      <div className="grid size-24 place-items-center rounded-full bg-[radial-gradient(circle,var(--plip-accent-soft),transparent_72%)] @[640px]/shelf:size-28">
        <PlipLogo size={112} className="size-[70px] @[640px]/shelf:size-[86px]" />
      </div>
      <h2 className="mt-2 text-lg font-semibold tracking-tight text-[var(--plip-ink)] @[640px]/shelf:text-xl">
        {translate("添加你的第一本书")}
      </h2>
      <p className="mt-2.5 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
        {translate("支持 EPUB、PDF、TXT、漫画 ZIP 等格式")}
      </p>
      {onTriggerImport && (
        <button
          type="button"
          onClick={onTriggerImport}
          data-variant="primary"
          data-size="md"
          className="plip-btn plip-press-control plip-nav-hit relative mt-5 px-4"
        >
          <Import className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{translate("导入书籍")}</span>
        </button>
      )}
    </section>
  );
}
