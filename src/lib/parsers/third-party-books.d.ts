interface FoliateBook {
  metadata: {
    title?: string;
    author?: (string | { name: string })[];
    language?: string;
    publisher?: string;
    description?: string;
  };
  toc?: { href: string; label: string }[];
  sections: { id: string | number; load(): string | Promise<string> }[];
  resolveHref?(href: string): { index: number } | Promise<{ index: number }>;
  getCover?(): Blob | null | undefined | Promise<Blob | null | undefined>;
  destroy?(): void;
}

declare module 'foliate-js/mobi.js' {
  export function isMOBI(file: Blob): Promise<boolean>;
  export class MOBI {
    constructor(options: { unzlib(data: Uint8Array): Uint8Array });
    open(file: Blob): Promise<FoliateBook>;
  }
}

declare module 'foliate-js/fb2.js' {
  export function makeFB2(file: Blob): Promise<FoliateBook>;
}

declare module 'foliate-js/vendor/fflate.js' {
  export function unzlibSync(data: Uint8Array): Uint8Array;
}

declare module 'pdfjs-dist/legacy/build/pdf.worker.min.mjs' {
  export const WorkerMessageHandler: unknown;
}
