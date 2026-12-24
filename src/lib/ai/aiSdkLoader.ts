/** Host-owned lazy loader for embedding models so external AI `.plipx` bundles stay free of dynamic `import()`. */
export function loadAiEmbeddingRuntime() {
  return Promise.all([
    import('./modelRuntime'),
    import('ai'),
  ]);
}
