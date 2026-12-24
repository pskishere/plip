import type { YoutubeCaptionTrack } from '../../lib/native/youtube';
import type {
  YoutubePlaylistInfo,
  YoutubeSourceKind,
  YoutubeSubscribedChannel,
} from '../../lib/native/youtubeSource';

/**
 * Unified host-side media source operations passed to the bookshelf shell.
 * Replaces scattered per-provider callback props so shelf UI depends on one
 * host capability surface rather than concrete video-site plumbing.
 */
export interface ShelfMediaSourceHost {
  readonly importVideo: (
    url: string,
    track: YoutubeCaptionTrack | null,
    onStage: (status: string) => void,
  ) => Promise<void>;
  readonly createCollection: (info: YoutubePlaylistInfo, kind: YoutubeSourceKind) => Promise<string>;
  readonly importCollectionItems: (videoIds: string[], collectionId: string) => Promise<void>;
  readonly importCollectionVideo: (videoId: string, collectionId: string) => Promise<void>;
  readonly refreshCollection: (collectionId: string) => Promise<void>;
  readonly createChannelCollection: (channel: YoutubeSubscribedChannel) => Promise<void>;
}
