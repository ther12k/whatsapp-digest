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
  // Digest generation. The API key is never a setting — it lives in the
  // server environment (DIGEST_API_KEY / OPENAI_API_KEY).
  digestGenerationEnabled: boolean;
  digestApiBaseUrl: string;
  digestPrimaryModel: string;
  digestSubmodelModel: string;
  digestFallbackModels: string;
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
  digestGenerationEnabled: false,
  digestApiBaseUrl: 'https://9router.halotec.my.id/v1',
  digestPrimaryModel: 'glm/glm-5.4',
  digestSubmodelModel: 'ccs/gpt-6-luna',
  digestFallbackModels: 'ccs/gpt-6-luna',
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
/** Known 9Router ids, offered as suggestions — the fields accept any id. */
export const MODEL_SUGGESTIONS = [
  'glm/glm-5.4',
  'glm/glm-5.3',
  'glm/glm-5.3-flash',
  'ccs/gpt-6-luna',
  'gpt-6-luna',
  'free-glm',
];
export const MEDIA_WINDOWS = [
  { value: 'off-peak', label: 'Off-peak only' },
  { value: 'always', label: 'Any time' },
];
export const RETENTIONS = [
  { value: 'keep-all', label: 'Keep everything (append-mostly)' },
  { value: 'keep-digested', label: 'Keep only digested months' },
];
