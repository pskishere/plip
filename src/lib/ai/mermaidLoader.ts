let mermaidModulePromise: Promise<typeof import('mermaid')> | null = null;

/** Host-owned lazy loader for Mermaid so external AI `.plipx` bundles stay free of dynamic `import()`. */
export function loadMermaid(): Promise<typeof import('mermaid')> {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid');
  }
  return mermaidModulePromise;
}
