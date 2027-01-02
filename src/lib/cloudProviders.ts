const cloudProviders = [
  { id: 'webdav', label: 'WebDAV' },
] as const;

export type CloudProvider = typeof cloudProviders[number]['id'];
