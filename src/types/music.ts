export type MusicSource = 'audius' | 'direct-url';

export type MusicRepeatMode = 'off' | 'all' | 'one';

export type MusicRuntimeMode = 'native-android' | 'web-pwa';

export interface MusicTrack {
  id: string;
  title: string;
  artist: string;
  artistHandle?: string;
  artworkUrl?: string;
  streamUrl: string;
  durationSec: number;
  genre?: string;
  license?: string;
  permalink?: string;
  source: MusicSource;
}

export interface MusicSearchResponse {
  tracks: MusicTrack[];
  query?: string;
  source: 'audius';
  sourceName: string;
}
