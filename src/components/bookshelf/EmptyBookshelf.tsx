import { translate } from '../../lib/i18n';
import { PlipLogo } from '../common/PlipLogo';

export function EmptyBookshelf() {
  return (
    <section className="mx-auto flex max-w-md flex-col items-center px-2 pb-8 pt-7 text-center @[640px]/shelf:pt-[clamp(3rem,10vh,7rem)]">
      <div className="grid size-28 place-items-center rounded-full bg-[radial-gradient(circle,var(--plip-accent-soft),transparent_72%)] @[640px]/shelf:size-36">
        <PlipLogo size={112} className="size-[82px] @[640px]/shelf:size-28" />
      </div>
      <h2 className="mt-2 text-xl font-semibold tracking-tight text-[var(--plip-ink)] @[640px]/shelf:text-2xl">
        {translate("添加你的第一本书")}
      </h2>
      <p className="mt-3 hidden text-xs leading-relaxed text-[var(--plip-ink-soft)] pointer-coarse:block">
        {translate("支持 EPUB、PDF、TXT 等格式")}
      </p>
    </section>
  );
}
