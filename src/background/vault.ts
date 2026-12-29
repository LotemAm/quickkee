import * as kdbxweb from 'kdbxweb';
import { registerArgon2 } from './crypto';
import { registerXmlParser } from './xml';
import { parseEntryUrl, parsePageUrl, keysMatch, type EntryUrlKey } from './matcher';
import type { EntryView, EntryField, TreeNode, EntrySummary, AttachmentMeta, EntryHistory } from '../shared/entry';
import { compareEntries, restoreContent, snapshot, trimHistory } from './entryHistory';
import { isPastExpiry } from '../shared/expiry';
import {
  CARD_FLAG_KEY, STANDARD_ENTRY_KEYS, TOTP_KEYS, OTP_FIELD_KEY, TOTP_SEED_KEY, TOTP_SETTINGS_KEY,
  KP_TOTP_SECRET_KEY, KP_TOTP_ALGORITHM_KEY, KP_TOTP_LENGTH_KEY, KP_TOTP_PERIOD_KEY,
} from '../shared/entry';
import type { TotpImportAssignment } from '../shared/totpImport';
import { parseTotpInput, toOtpUri, type TotpConfig } from './totp';
import { analyzePasswordHealth, type PasswordHealthInput } from './passwordHealth';
import type { PasswordHealthReport } from '../shared/passwordHealth';

/** True only when an error means the password/key file was wrong — not when load
 *  failed for another reason (corrupt file, missing Argon2/WASM, runtime fault). */
export function isInvalidKey(e: unknown): boolean {
  return e instanceof kdbxweb.KdbxError && e.code === kdbxweb.Consts.ErrorCodes.InvalidKey;
}
const str = (v: unknown): string =>
  v == null ? '' : v instanceof kdbxweb.ProtectedValue ? v.getText() : String(v);

/** Opaque, single-use preparation: only encrypted bytes can leave the candidate. */
export interface PreparedOpen {
  mergeRemote(bytes: ArrayBuffer, isCurrent?: () => boolean): Promise<void>;
  serialize(): Promise<ArrayBuffer>;
  markCached(): void;
  discard(): void;
}

/** KDF for databases QuickKee creates. KDBX 4 Argon2id, readable by KeePass 2.48+, KeePassXC, KeePassDX, Keepass2Android.
 *  Existing databases keep their own settings; never apply this when opening or saving them. */
export const NEW_DATABASE_KDF = { memoryBytes: 64 * 1024 * 1024, iterations: 10, parallelism: 2 } as const;

export class Vault {
  private static readonly prepared = new WeakMap<PreparedOpen, {
    owner: Vault; candidate: Vault; generation: number; version: number; busy: boolean;
  }>();
  private db: kdbxweb.Kdbx | null = null;
  private creds: kdbxweb.Credentials | null = null;
  private generation = 0;
  private version = 0;
  private historyNonce?: string;
  private lastEdit?: { editId: string; entryId: string; generation: number; version: number };
  /** kdbxweb's save() mutates shared header salts across awaits; never run two at once. */
  private serializeTail: Promise<unknown> = Promise.resolve();
  /** Memo of the pure URL-string parse. It cannot go stale: entry URLs are re-read on every lookup. */
  private urlKeys = new Map<string, EntryUrlKey | null>();
  dirty = false;

  /** Create encrypted bytes without changing the currently open vault. */
  static async createEmpty(password: string, keyFile: ArrayBuffer | null): Promise<ArrayBuffer> {
    registerArgon2();
    registerXmlParser();
    // kdbxweb takes ownership of and scrambles raw 32-byte key-file buffers, so hand it a copy.
    const credentials = new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString(password), keyFile ? keyFile.slice(0) : null);
    const db = kdbxweb.Kdbx.create(credentials, 'QuickKee');
    db.setKdf(kdbxweb.Consts.KdfId.Argon2id);
    const params = db.header.kdfParameters;
    if (!params) throw new Error('kdf parameters missing');
    const { UInt32, UInt64 } = kdbxweb.VarDictionary.ValueType;
    params.set('M', UInt64, kdbxweb.Int64.from(NEW_DATABASE_KDF.memoryBytes));
    params.set('I', UInt64, kdbxweb.Int64.from(NEW_DATABASE_KDF.iterations));
    params.set('P', UInt32, NEW_DATABASE_KDF.parallelism);
    return db.save();
  }

  /** Live mutations are independent of lifecycle identity and persisted KeePass times. */
  get mutationVersion(): number { return this.version; }
  private markMutation(): void { ++this.version; this.dirty = true; }

  acknowledgeCached(session: number, mutationVersion: number): void {
    if (this.isSessionCurrent(session) && this.version === mutationVersion) this.dirty = false;
  }

  /** Identity of the current lifecycle, unchanged by ordinary entry edits. */
  get lifecycleGeneration(): number { return this.generation; }
  isSessionCurrent(token: number): boolean { return this.isOpen() && token === this.generation; }

  async open(bytes: ArrayBuffer, password: string | null, keyFile: ArrayBuffer | null): Promise<number> {
    const generation = this.generation;
    registerArgon2();
    registerXmlParser();
    const pv = password ? kdbxweb.ProtectedValue.fromString(password) : null;
    // kdbxweb takes ownership of and scrambles raw 32-byte key-file buffers, so hand it a copy.
    const creds = new kdbxweb.Credentials(pv, keyFile ? keyFile.slice(0) : null);
    const db = await kdbxweb.Kdbx.load(bytes, creds);
    // A lock or another successful open owns the lifecycle now.
    if (generation !== this.generation) throw new Error('staleSession');
    this.db = db;
    this.urlKeys.clear(); // holds hostnames from the previous database
    this.creds = creds;
    this.dirty = false;
    return ++this.generation;
  }

  async prepareOpen(bytes: ArrayBuffer, password: string | null, keyFile: ArrayBuffer | null): Promise<PreparedOpen> {
    const state = { owner: this, candidate: new Vault(), generation: this.generation, version: this.version, busy: false };
    await state.candidate.open(bytes, password, keyFile);
    if (this.generation !== state.generation || this.version !== state.version) {
      state.candidate.lock();
      throw new Error('staleSession');
    }
    const current = () => {
      if (!Vault.prepared.has(prepared)) throw new Error('consumedPreparedOpen');
      if (state.busy) throw new Error('busyPreparedOpen');
    };
    const run = async <T>(work: () => Promise<T>): Promise<T> => {
      current(); state.busy = true;
      try { return await work(); }
      finally { state.busy = false; }
    };
    const prepared: PreparedOpen = {
      mergeRemote: (remote, isCurrent) => run(() => state.candidate.mergeRemote(remote, isCurrent)),
      serialize: () => run(() => state.candidate.serialize()),
      markCached: () => { current(); state.candidate.dirty = false; },
      discard: () => { Vault.prepared.delete(prepared); state.candidate.lock(); },
    };
    Vault.prepared.set(prepared, state);
    return prepared;
  }

  /** Synchronous ownership transfer into this same live Vault; never copy candidate counters. */
  adoptPrepared(prepared: PreparedOpen): number {
    const state = Vault.prepared.get(prepared);
    if (!state) throw new Error('consumedPreparedOpen');
    if (state.owner !== this) throw new Error('foreignPreparedOpen');
    if (state.busy) throw new Error('busyPreparedOpen');
    if (this.generation !== state.generation || this.version !== state.version) throw new Error('staleSession');
    this.db = state.candidate.db;
    this.urlKeys.clear();
    this.creds = state.candidate.creds;
    this.dirty = state.candidate.dirty;
    ++this.version;
    Vault.prepared.delete(prepared);
    state.candidate.lock();
    return ++this.generation;
  }

  isOpen() { return this.db !== null; }
  lock() { ++this.generation; this.db = null; this.creds = null; this.dirty = false; this.urlKeys.clear(); }

  private get root() { if (!this.db) throw new Error('locked'); return this.db.getDefaultGroup(); }

  private findEntry(id: string): kdbxweb.KdbxEntry | null {
    if (!this.db) return null;
    for (const g of this.allGroups(this.root)) for (const e of g.entries)
      if (e.uuid.id === id) return e;
    return null;
  }

  private findGroup(id: string): kdbxweb.KdbxGroup | null {
    if (!this.db) return null;
    for (const g of this.allGroups(this.root)) if (g.uuid.id === id) return g;
    return null;
  }

  // True for the Recycle Bin group itself: kdbxweb's db.remove() moves deleted
  // entries/groups there rather than purging them, but a "deleted" item must
  // not stay visible to lookups, listings, or autofill. Recycle-bin management
  // UI (view/restore/empty) is explicitly out of scope.
  private isRecycleBin(g: kdbxweb.KdbxGroup): boolean {
    return !!this.db?.meta.recycleBinUuid && g.uuid.id === this.db.meta.recycleBinUuid.id;
  }

  // Skips the Recycle Bin group and its descendants (see isRecycleBin above).
  private *allGroups(g: kdbxweb.KdbxGroup): Generator<kdbxweb.KdbxGroup> {
    if (this.isRecycleBin(g)) return;
    yield g; for (const c of g.groups) yield* this.allGroups(c);
  }

  private isExpired(e: kdbxweb.KdbxEntry, now = Date.now()): boolean {
    return e.times.expires === true && e.times.expiryTime
      ? isPastExpiry(e.times.expiryTime.getTime(), str(e.fields.get(CARD_FLAG_KEY)) === '1', now)
      : false;
  }

  private readTotp(e: kdbxweb.KdbxEntry): TotpConfig | null {
    const otp = str(e.fields.get(OTP_FIELD_KEY));
    if (otp) return parseTotpInput(otp);

    const legacySettings = str(e.fields.get(TOTP_SETTINGS_KEY));
    const legacySeed = str(e.fields.get(TOTP_SEED_KEY));
    if (legacySettings || legacySeed) {
      const params = new URLSearchParams(legacySettings);
      if (params.has('key')) {
        return this.totpFromParts(
          params.get('key') ?? legacySeed,
          params.get('otpHashMode'),
          params.get('size'),
          params.get('step'),
        );
      }
      const [period, digits] = legacySettings.split(';');
      return this.totpFromParts(legacySeed, null, digits, period);
    }

    const nativeSeed = str(e.fields.get(KP_TOTP_SECRET_KEY));
    if (!nativeSeed) return null;
    return this.totpFromParts(
      nativeSeed,
      str(e.fields.get(KP_TOTP_ALGORITHM_KEY)) || null,
      str(e.fields.get(KP_TOTP_LENGTH_KEY)) || null,
      str(e.fields.get(KP_TOTP_PERIOD_KEY)) || null,
    );
  }

  private totpFromParts(secret: string, algorithm: string | null, digits: string | null, period: string | null): TotpConfig {
    const query = new URLSearchParams({ secret });
    if (algorithm) query.set('algorithm', algorithm);
    if (digits) query.set('digits', digits);
    if (period) query.set('period', period);
    return parseTotpInput(`otpauth://totp/QuickKee:none?${query}`);
  }

  private totpMeta(e: kdbxweb.KdbxEntry): { hasTotp: boolean; totpPeriod: number | null } {
    const configured = TOTP_KEYS.some(key => str(e.fields.get(key)) !== '');
    if (!configured) return { hasTotp: false, totpPeriod: null };
    try {
      const config = this.readTotp(e);
      return { hasTotp: true, totpPeriod: config?.period ?? null };
    } catch {
      return { hasTotp: true, totpPeriod: null };
    }
  }

  private toSummary(e: kdbxweb.KdbxEntry): EntrySummary {
    const totp = this.totpMeta(e);
    return {
      id: e.uuid.id,
      title: str(e.fields.get('Title')),
      username: str(e.fields.get('UserName')),
      url: str(e.fields.get('URL')),
      expired: this.isExpired(e),
      isCard: str(e.fields.get(CARD_FLAG_KEY)) === '1',
      ...totp,
      hasAttachments: e.binaries.size > 0,
    };
  }

  private toAttachments(e: kdbxweb.KdbxEntry): AttachmentMeta[] {
    const out: AttachmentMeta[] = [];
    e.binaries.forEach((b, name) => {
      const val = 'hash' in b ? b.value : b;
      out.push({ name, size: val.byteLength });
    });
    return out;
  }

  private toView(e: kdbxweb.KdbxEntry): EntryView {
    const fields: EntryField[] = [];
    e.fields.forEach((v, k) => {
      if (!STANDARD_ENTRY_KEYS.has(k)) fields.push({ key: k, value: str(v), protected: v instanceof kdbxweb.ProtectedValue });
    });
    return {
      id: e.uuid.id,
      title: str(e.fields.get('Title')),
      username: str(e.fields.get('UserName')),
      url: str(e.fields.get('URL')),
      password: str(e.fields.get('Password')),
      fields,
      expired: this.isExpired(e),
      created: e.times.creationTime ? e.times.creationTime.getTime() : null,
      expires: e.times.expires === true && e.times.expiryTime ? e.times.expiryTime.getTime() : null,
      isCard: str(e.fields.get(CARD_FLAG_KEY)) === '1',
      ...this.totpMeta(e),
      attachments: this.toAttachments(e),
    };
  }

  getEntry(id: string): EntryView | null { const e = this.findEntry(id); return e ? this.toView(e) : null; }

  private historyEntry(id: string) {
    if (!this.db) throw new Error('locked');
    const entry = this.findEntry(id);
    if (!entry) throw new Error('no entry');
    return entry;
  }

  // Indices can shift after trimming, merging or reopening. Dates and UUIDs alone are not unique.
  private historyRevision(id: string) {
    this.historyNonce ??= crypto.randomUUID();
    return [this.historyNonce, this.generation, this.version, id].join(':');
  }

  getEntryHistoryCount(id: string) { return this.historyEntry(id).history.length; }

  getEntryHistory(id: string): EntryHistory {
    const entry = this.historyEntry(id);
    const versions = entry.history.map((item, index) => ({
      index, modified: item.times.lastModTime?.getTime() ?? null,
      changes: compareEntries(item, entry.history[index + 1] ?? entry).filter(row => row.changed).map(row => row.label),
    })).reverse();
    return { revision: this.historyRevision(id), versions };
  }

  private versionAt(entry: kdbxweb.KdbxEntry, revision: string, index: number) {
    if (this.historyRevision(entry.uuid.id) !== revision) throw new Error('Vault changed. Refresh history and try again.');
    if (!Number.isInteger(index) || !entry.history[index]) throw new Error('Unknown version.');
    return entry.history[index];
  }

  getEntryHistoryVersion(id: string, revision: string, index: number, compareIndex?: number) {
    const entry = this.historyEntry(id);
    const previous = this.versionAt(entry, revision, index);
    return compareEntries(previous, compareIndex === undefined ? entry : this.versionAt(entry, revision, compareIndex));
  }

  restoreEntryHistory(id: string, revision: string, index: number) {
    const entry = this.historyEntry(id);
    const previous = this.versionAt(entry, revision, index);
    if (!compareEntries(previous, entry).some(row => row.changed)) return;
    this.editContent(entry, () => restoreContent(entry, previous), undefined, true);
    this.markMutation();
  }

  // Multiple attachment requests and the field update from one Apply share a snapshot.
  // Any intervening mutation or vault switch ends that batch.
  private editContent(entry: kdbxweb.KdbxEntry, change: () => void, editId?: string, binaries = false) {
    const last = this.lastEdit;
    const sameEdit = editId && last?.editId === editId && last.entryId === entry.uuid.id
      && last.generation === this.generation && last.version === this.version;
    if (!sameEdit) snapshot(entry);
    const previousTime = entry.lastModTime;
    change();
    entry.times.update();
    // KDBX serializes seconds and merges versions by last modification time.
    const earliest = sameEdit ? previousTime : (Math.floor(previousTime / 1000) + 1) * 1000;
    if (entry.lastModTime < earliest) entry.times.lastModTime = new Date(earliest);
    this.lastEdit = editId ? { editId, entryId: entry.uuid.id, generation: this.generation, version: this.version + 1 } : undefined;
    const db = this.db!;
    if (trimHistory(entry, db.meta) || binaries) db.cleanup({ binaries: true });
  }

  getEntryNotes(id: string): string {
    if (!this.isOpen()) throw new Error('locked');
    const e = this.findEntry(id); if (!e) throw new Error('no entry');
    return str(e.fields.get('Notes'));
  }

  getTotpConfig(id: string): TotpConfig | null {
    const e = this.findEntry(id); if (!e) throw new Error('no entry');
    return this.readTotp(e);
  }

  setTotpConfig(id: string, config: TotpConfig | null): void {
    this.updateEntry(id, {}, undefined, undefined, config);
  }

  private entryUrlKey(url: string): EntryUrlKey | null {
    let key = this.urlKeys.get(url);
    if (key === undefined) {
      key = parseEntryUrl(url);
      if (this.urlKeys.size >= 10_000) this.urlKeys.clear();
      this.urlKeys.set(url, key);
    }
    return key;
  }

  /** urlMatches for one page: the page URL is parsed once, entry URLs once per distinct string. */
  private matcherFor(pageUrl: string): (entryUrl: string) => boolean {
    const page = parsePageUrl(pageUrl);
    return entryUrl => {
      if (!page) return false;
      const key = this.entryUrlKey(entryUrl);
      return !!key && keysMatch(key, page);
    };
  }

  entriesForUrl(pageUrl: string): EntryView[] {
    const out: EntryView[] = [];
    const matches = this.matcherFor(pageUrl);
    for (const g of this.allGroups(this.root)) for (const e of g.entries)
      if (matches(str(e.fields.get('URL')))) out.push(this.toView(e));
    return out;
  }

  entrySummariesForUrl(pageUrl: string): EntrySummary[] {
    const out: EntrySummary[] = [];
    const matches = this.matcherFor(pageUrl);
    for (const g of this.allGroups(this.root)) for (const e of g.entries)
      if (matches(str(e.fields.get('URL')))) out.push(this.toSummary(e));
    return out;
  }

  // Card entries aren't inherently tied to one site the way logins are, so an entry
  // left without a URL is treated as matching every site here (unlike entrySummariesForUrl,
  // which requires a URL match unconditionally). A card entry that DOES have a URL set is
  // still restricted to that site, same as a regular login entry.
  cardSummariesForUrl(pageUrl: string): EntrySummary[] {
    const out: EntrySummary[] = [];
    const matches = this.matcherFor(pageUrl);
    for (const g of this.allGroups(this.root)) for (const e of g.entries) {
      if (str(e.fields.get(CARD_FLAG_KEY)) === '1' && this.availableForPage(e, matches)) out.push(this.toSummary(e));
    }
    return out;
  }

  /** Whether a page at `pageUrl` may receive this entry: its URL matches, or it is a URL-less card. */
  entryAvailableForPage(id: string, pageUrl: string): boolean {
    const e = this.findEntry(id); if (!e) return false;
    return this.availableForPage(e, this.matcherFor(pageUrl));
  }

  private availableForPage(e: kdbxweb.KdbxEntry, matches: (entryUrl: string) => boolean): boolean {
    const url = str(e.fields.get('URL'));
    if (!url) return str(e.fields.get(CARD_FLAG_KEY)) === '1';
    return matches(url);
  }

  countForUrl(pageUrl: string): number {
    let n = 0;
    const matches = this.matcherFor(pageUrl);
    for (const g of this.allGroups(this.root)) for (const e of g.entries)
      if (matches(str(e.fields.get('URL')))) n++;
    return n;
  }

  getTree(): TreeNode {
    // Mirrors allGroups()'s exclusion so the Recycle Bin subtree never shows
    // up in the panel's tree/search, consistent with findEntry/findGroup/
    // entriesForUrl (see isRecycleBin above).
    const build = (g: kdbxweb.KdbxGroup): TreeNode => ({
      groupId: g.uuid.id, name: str(g.name),
      entries: g.entries.map(e => this.toSummary(e)),
      children: g.groups.filter(c => !this.isRecycleBin(c)).map(build),
    });
    return build(this.root);
  }

  getPasswordHealthReport(now = Date.now()): PasswordHealthReport {
    const inputs: PasswordHealthInput[] = [];
    for (const group of this.allGroups(this.root)) for (const entry of group.entries) {
      const isCard = str(entry.fields.get(CARD_FLAG_KEY)) === '1';
      if (isCard) continue;
      const username = str(entry.fields.get('UserName'));
      const url = str(entry.fields.get('URL'));
      const password = str(entry.fields.get('Password'));
      if (!username && !url && !password) continue;
      inputs.push({
        entryId: entry.uuid.id,
        title: str(entry.fields.get('Title')),
        username,
        url,
        password,
        modifiedAt: entry.times.lastModTime?.getTime() ?? null,
        expired: this.isExpired(entry, now),
        isCard,
      });
    }
    return analyzePasswordHealth(inputs, now);
  }

  createEntry(groupId: string, fields: Record<string, string>, totp?: TotpConfig, expires?: number | null): string {
    if (!this.db) throw new Error('locked');
    const g = this.findGroup(groupId);
    if (!g) throw new Error('no group');
    const expiryTime = expires == null ? null : new Date(expires);
    if (expires != null && (!Number.isFinite(expires) || !Number.isFinite(expiryTime!.getTime()))) {
      throw new Error('invalid expiry');
    }
    const otpUri = totp ? toOtpUri(totp) : null;
    const e = this.db.createEntry(g);
    this.applyFields(e.fields, fields);
    if (otpUri) e.fields.set(OTP_FIELD_KEY, kdbxweb.ProtectedValue.fromString(otpUri));
    if (expires !== undefined) {
      e.times.expires = expiryTime !== null;
      if (expiryTime) e.times.expiryTime = expiryTime;
    }
    this.markMutation(); return e.uuid.id;
  }

  updateEntry(id: string, fields: Record<string, string>, expires?: number | null, removeKeys?: string[], totp?: TotpConfig | null, groupId?: string, editId?: string): void {
    const e = this.findEntry(id); if (!e) throw new Error('no entry');
    const destination = groupId === undefined ? null : this.findGroup(groupId);
    if (groupId !== undefined && !destination) throw new Error('no group');
    const otpUri = totp ? toOtpUri(totp) : null;
    const draft = new Map(e.fields);
    let changed = false;
    for (const key of removeKeys ?? []) {
      if (!STANDARD_ENTRY_KEYS.has(key) && !Object.hasOwn(fields, key) && draft.delete(key)) changed = true;
    }
    if (this.applyFields(draft, fields)) changed = true;
    if (totp !== undefined && this.replaceTotp(draft, otpUri)) changed = true;
    const previousExpiry = e.times.expires ? e.times.expiryTime?.getTime() ?? null : null;
    const expiryChanged = expires !== undefined && expires !== previousExpiry;
    const moving = destination && e.parentGroup !== destination;
    if (!changed && !expiryChanged) {
      if (moving) this.moveEntry(id, destination.uuid.id);
      return;
    }
    this.editContent(e, () => {
      e.fields = draft;
      if (expiryChanged) {
        e.times.expires = expires !== null;
        if (expires !== null) e.times.expiryTime = new Date(expires);
      }
      if (moving) this.db!.move(e, destination);
    }, editId);
    this.markMutation();
  }

  moveEntry(id: string, groupId: string): void {
    if (!this.db) throw new Error('locked');
    const e = this.findEntry(id); if (!e) throw new Error('no entry');
    const destination = this.findGroup(groupId); if (!destination) throw new Error('no group');
    if (e.parentGroup === destination) return;
    this.db.move(e, destination);
    e.times.update(); this.markMutation();
  }

  importTotp(assignments: TotpImportAssignment[]): void {
    if (!this.db) throw new Error('locked');
    if (assignments.length === 0) throw new Error('no TOTP keys');

    const keyIds = new Set<string>();
    const existingEntryIds = new Set<string>();
    type PreparedImport =
      | { kind: 'existing'; assignment: TotpImportAssignment; otpUri: string; entry: kdbxweb.KdbxEntry }
      | { kind: 'new'; assignment: TotpImportAssignment; otpUri: string; group: kdbxweb.KdbxGroup };
    const prepared: PreparedImport[] = assignments.map(assignment => {
      if (keyIds.has(assignment.keyId)) throw new Error('duplicate TOTP key');
      keyIds.add(assignment.keyId);
      const otpUri = toOtpUri(assignment.config);
      if (assignment.destination.type === 'existing') {
        if (existingEntryIds.has(assignment.destination.entryId)) throw new Error('duplicate entry destination');
        existingEntryIds.add(assignment.destination.entryId);
        const entry = this.findEntry(assignment.destination.entryId);
        if (!entry) throw new Error('no entry');
        return { kind: 'existing', assignment, otpUri, entry };
      }
      const group = this.findGroup(assignment.destination.groupId);
      if (!group) throw new Error('no group');
      return { kind: 'new', assignment, otpUri, group };
    });

    let changed = false;
    for (const item of prepared) {
      if (item.kind === 'existing') {
        const draft = new Map(item.entry.fields);
        if (!this.replaceTotp(draft, item.otpUri)) continue;
        this.editContent(item.entry, () => { item.entry.fields = draft; });
      } else {
        const entry = this.db.createEntry(item.group);
        this.applyFields(entry.fields, item.assignment.destination.type === 'new' ? item.assignment.destination.fields : {});
        this.replaceTotp(entry.fields, item.otpUri);
      }
      changed = true;
    }
    if (changed) this.markMutation();
  }

  updateGroup(id: string, fields: Record<string, string>): void {
    if (!this.db) throw new Error('locked');
    const g = this.findGroup(id); if (!g) throw new Error('no group');
    if (fields.Name == null || fields.Name === g.name) return;
    g.name = fields.Name;
    g.times.update();
    this.markMutation();
  }

  createGroup(parentId: string, name: string): string {
    if (!this.db) throw new Error('locked');
    const parent = this.findGroup(parentId); if (!parent) throw new Error('no group');
    const g = this.db.createGroup(parent, name);
    this.markMutation(); return g.uuid.id;
  }

  deleteGroup(id: string): void {
    if (!this.db) throw new Error('locked');
    if (id === this.root.uuid.id) throw new Error('cannot delete root');
    const g = this.findGroup(id); if (!g) throw new Error('no group');
    this.db.remove(g); this.markMutation();
  }

  deleteEntry(id: string): void {
    if (!this.db) throw new Error('locked');
    const e = this.findEntry(id); if (!e) throw new Error('no entry');
    this.db.remove(e); this.markMutation();
  }

  async addAttachment(entryId: string, name: string, data: ArrayBuffer, editId?: string): Promise<void> {
    if (!this.db) throw new Error('locked');
    const db = this.db; const session = this.generation;
    const e = this.findEntry(entryId); if (!e) throw new Error('no entry');
    const bin = await db.createBinary(data);
    if (!this.isSessionCurrent(session) || this.db !== db) throw new Error('staleSession');
    const previous = e.binaries.get(name);
    if (previous && 'hash' in previous && previous.hash === bin.hash) return;
    this.editContent(e, () => { e.binaries.set(name, bin); }, editId, true);
    this.markMutation();
  }

  removeAttachment(entryId: string, name: string, editId?: string): void {
    if (!this.db) throw new Error('locked');
    const e = this.findEntry(entryId); if (!e) throw new Error('no entry');
    if (!e.binaries.has(name)) throw new Error('no attachment');
    this.editContent(e, () => { e.binaries.delete(name); }, editId, true);
    this.markMutation();
  }

  getAttachmentBytes(entryId: string, name: string): ArrayBuffer | null {
    const e = this.findEntry(entryId); if (!e) return null;
    const b = e.binaries.get(name); if (!b) return null;
    const val = 'hash' in b ? b.value : b;
    return val instanceof kdbxweb.ProtectedValue ? val.getBinary().buffer as ArrayBuffer : val;
  }

  private applyFields(target: kdbxweb.KdbxEntry['fields'], fields: Record<string, string>): boolean {
    let changed = false;
    for (const [k, val] of Object.entries(fields)) {
      const previous = target.get(k);
      // Missing standard fields display as empty. A newly named empty custom field is still an addition.
      if ((previous !== undefined || STANDARD_ENTRY_KEYS.has(k)) && str(previous) === val) continue;
      const prot = k === 'Password' || k === OTP_FIELD_KEY || k === TOTP_SEED_KEY || k === KP_TOTP_SECRET_KEY
        || previous instanceof kdbxweb.ProtectedValue;
      target.set(k, prot ? kdbxweb.ProtectedValue.fromString(val) : val);
      changed = true;
    }
    return changed;
  }

  private replaceTotp(fields: kdbxweb.KdbxEntry['fields'], otpUri: string | null): boolean {
    const current = fields.get(OTP_FIELD_KEY);
    const same = otpUri === null ? current === undefined
      : current instanceof kdbxweb.ProtectedValue && current.getText() === otpUri;
    if (same && !TOTP_KEYS.some(key => key !== OTP_FIELD_KEY && fields.has(key))) return false;
    for (const key of TOTP_KEYS) fields.delete(key);
    if (otpUri) fields.set(OTP_FIELD_KEY, kdbxweb.ProtectedValue.fromString(otpUri));
    return true;
  }

  /** Load remote bytes with the same credentials and merge them into the
   *  in-memory DB (KeePass-native union; local.merge(remote)). */
  async mergeRemote(remoteBytes: ArrayBuffer, isCurrent: () => boolean = () => true): Promise<void> {
    if (!this.db || !this.creds) throw new Error('locked');
    const db = this.db; const creds = this.creds; const session = this.generation;
    if (!isCurrent()) throw new Error('staleSession');
    const remote = await kdbxweb.Kdbx.load(remoteBytes, creds);
    if (!this.isSessionCurrent(session) || this.db !== db || !isCurrent()) throw new Error('staleSession');
    db.merge(remote);
    this.markMutation();
  }

  async serialize(): Promise<ArrayBuffer> {
    const db = this.db;
    if (!db) throw new Error('locked');
    const run = this.serializeTail.then(() => {
      // A lock or another open while queued must not serialize a different database.
      if (this.db !== db) throw new Error('staleSession');
      return db.save();
    });
    this.serializeTail = run.catch(() => undefined);
    return run;
  }
}
