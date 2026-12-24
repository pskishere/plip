const cloudProviders = [
  { id: 'dropbox', label: 'Dropbox' },
] as const;

export type CloudProvider = typeof cloudProviders[number]['id'];
