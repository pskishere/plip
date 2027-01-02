import { YoutubeIcon } from '../../../components/icons/YoutubeIcon';
import { canonicalYoutubeCollectionId } from '../../collections/collectionSource';
import type { CollectionSourceProvider } from '../../../core/plugins/sourceProtocol';

export const youtubeCollectionProvider: CollectionSourceProvider<typeof YoutubeIcon> = {
  id: 'youtube',
  label: 'YouTube',
  badgeIcon: YoutubeIcon,
  matchCollection: (collection) =>
    collection.source === 'youtube-playlist' || collection.source === 'youtube-channel',
  canonicalId: canonicalYoutubeCollectionId,
};
