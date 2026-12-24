import { translate } from '../../lib/i18n';
import { PlipLogo } from '../common/PlipLogo';

export function EmptyBookshelf() {
  return (
    <section className="mx-auto flex max-w-md flex-col items-center px-2 pb-8 pt-[clamp(2rem,11vh,6.5rem)] text-center">
      <div className="grid size-24 place-items-center rounded-full bg-[radial-gradient(circle,var(--plip-accent-soft),transparent_72%)] @[640px]/shelf:size-28">
        <PlipLogo size={112} className="size-[70px] @[640px]/shelf:size-[86px]" />
      </div>
      <h2 className="mt-2 text-lg font-semibold tracking-tight text-[var(--plip-ink)] @[640px]/shelf:text-xl">
        {translate("添加你的第一本书")}
      </h2>
      <p className="mt-3 hidden text-xs leading-relaxed text-[var(--plip-ink-soft)] pointer-coarse:block">
        {translate("支持 EPUB、PDF、TXT、漫画 ZIP 等格式")}
      </p>
    </section>
  );
}
