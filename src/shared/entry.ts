export const CARD_FLAG_KEY = 'QK-IsCard';
export const CARDHOLDER_NAME_KEY = 'Cardholder Name';
export const OTP_FIELD_KEY = 'otp';
export const TOTP_SEED_KEY = 'TOTP Seed';
export const TOTP_SETTINGS_KEY = 'TOTP Settings';
export const KP_TOTP_SECRET_KEY = 'TimeOtp-Secret-Base32';
export const KP_TOTP_ALGORITHM_KEY = 'TimeOtp-Algorithm';
export const KP_TOTP_LENGTH_KEY = 'TimeOtp-Length';
export const KP_TOTP_PERIOD_KEY = 'TimeOtp-Period';
export const TOTP_KEYS = [
  OTP_FIELD_KEY, TOTP_SEED_KEY, TOTP_SETTINGS_KEY, KP_TOTP_SECRET_KEY,
  KP_TOTP_ALGORITHM_KEY, KP_TOTP_LENGTH_KEY, KP_TOTP_PERIOD_KEY,
];
export const STANDARD_ENTRY_KEYS = new Set(['Title', 'UserName', 'Password', 'URL', 'Notes', CARD_FLAG_KEY, ...TOTP_KEYS]);

export interface EntryField { key: string; value: string; protected: boolean }
export interface AttachmentMeta { name: string; size: number }
export interface EntryHistory {
  revision: string;
  versions: { index: number; modified: number | null; changes: string[] }[];
}
export interface HistoryField {
  label: string;
  previous: string | null;
  current: string | null;
  secret: boolean;
  changed: boolean;
}
export interface EntryView {
  id: string; title: string; username: string; url: string;
  password: string; fields: EntryField[]; expired: boolean;
  created: number | null; expires: number | null; isCard: boolean;
  hasTotp: boolean; totpPeriod: number | null; attachments: AttachmentMeta[]
}
export interface EntrySummary {
  id: string; title: string; username: string; url: string; expired: boolean;
  isCard: boolean; hasTotp: boolean; totpPeriod: number | null; hasAttachments: boolean;
}
export interface TreeNode {
  groupId: string; name: string;
  entries: EntrySummary[];
  children: TreeNode[]
}
