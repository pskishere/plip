export const cloudProviders = [
  { id: 'dropbox', label: 'Dropbox' },
  { id: 'drive', label: 'Google Drive' },
] as const;

export type CloudProvider = typeof cloudProviders[number]['id'];
