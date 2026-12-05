export type Settings = {
  // General
  workspaceName: string;
  timezone: string;
  weekStartsOn: string;
  dailyDigestTime: string;
  interfaceLanguage: string;
  activityNotifications: boolean;
  reduceMotion: boolean;
  density: 'comfortable' | 'compact';
  // Digest policy
  chunkDays: number;
  sealPolicy: string;
  citationsRequired: boolean;
  gapPolicy: string;
  modelVersion: string;
  // Privacy & data
  hashIdentifiers: boolean;
  storeMediaBodies: boolean;
  mediaFetchWindow: string;
  exportIncludesBodies: boolean;
  retention: string;
  // Connection
  gowaRateCalls: number;
  pauseOnRateLimit: boolean;
};

export const DEFAULT_SETTINGS: Settings = {
  workspaceName: 'WhatsApp Digest workspace',
  timezone: 'Asia/Jakarta',
  weekStartsOn: 'Monday',
  dailyDigestTime: '06:00',
  interfaceLanguage: 'English',
  activityNotifications: true,
  reduceMotion: false,
  density: 'comfortable',
  chunkDays: 5,
  sealPolicy: 'seal-on-close',
  citationsRequired: true,
  gapPolicy: 'document',
  modelVersion: 'v3',
  hashIdentifiers: true,
  storeMediaBodies: true,
  mediaFetchWindow: 'off-peak',
  exportIncludesBodies: false,
  retention: 'keep-all',
  gowaRateCalls: 5,
  pauseOnRateLimit: true,
};

export const TIMEZONES = ['Asia/Jakarta', 'Asia/Singapore', 'Asia/Tokyo', 'Europe/London', 'America/New_York'];
export const WEEK_STARTS = ['Monday', 'Sunday'];
export const LANGUAGES = ['English', 'Bahasa Indonesia'];
export const CHUNK_SIZES = ['3 days', '5 days', '7 days'];
export const SEAL_POLICIES = [
  { value: 'seal-on-close', label: 'Seal when the month closes' },
  { value: 'seal-manual', label: 'Seal manually' },
];
export const GAP_POLICIES = [
  { value: 'document', label: 'Document the gap, never infer' },
  { value: 'skip', label: 'Skip the gap silently' },
];
export const MODELS = ['v3', 'v2'];
export const MEDIA_WINDOWS = [
  { value: 'off-peak', label: 'Off-peak only' },
  { value: 'always', label: 'Any time' },
];
export const RETENTIONS = [
  { value: 'keep-all', label: 'Keep everything (append-mostly)' },
  { value: 'keep-digested', label: 'Keep only digested months' },
];
