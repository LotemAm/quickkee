// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as kdbxweb from 'kdbxweb';
import { vi } from 'vitest';
import { Vault, isInvalidKey } from './vault';
import { registerXmlParser } from './xml';
import { CARD_FLAG_KEY, OTP_FIELD_KEY } from '../shared/entry';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const FIXTURE_PATH = resolve(__dirname, '../test/fixtures/test.kdbx');

function fixture(): ArrayBuffer {
  const buf = readFileSync(FIXTURE_PATH);
  // Copy into a fresh ArrayBuffer — Node Buffer shares a larger backing store
  const ab = new ArrayBuffer(buf.byteLength);
  new Uint8Array(ab).set(buf);
  return ab;
}

function bytesOf(text: string): ArrayBuffer {
  const encoded = new TextEncoder().encode(text);
  const ab = new ArrayBuffer(encoded.byteLength);
  new Uint8Array(ab).set(encoded);
  return ab;
}

test('createEmpty creates a password-protected empty database without opening a vault', async () => {
  const bytes = await Vault.createEmpty('new vault password', null);
  const vault = new Vault();
  await vault.open(bytes, 'new vault password', null);
  expect(vault.isOpen()).toBe(true);
  expect(vault.getTree().entries).toEqual([]);
  vault.lock();
  await expect(new Vault().open(bytes, 'wrong password', null)).rejects.toSatisfy(isInvalidKey);
}, 30_000);

test('createEmpty requires the generated key file as well as its password', async () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const bytes = await Vault.createEmpty('new vault password', key.buffer.slice(0));
  const vault = new Vault();
  await vault.open(bytes, 'new vault password', key.buffer.slice(0));
  expect(vault.isOpen()).toBe(true);
  await expect(new Vault().open(bytes, 'new vault password', null)).rejects.toSatisfy(isInvalidKey);
}, 30_000);

test('createEmpty and open leave a raw 32-byte key-file buffer unchanged', async () => {
  const keyFile = crypto.getRandomValues(new Uint8Array(32)).buffer as ArrayBuffer;
  const original = new Uint8Array(keyFile.slice(0));
  const bytes = await Vault.createEmpty('new vault password', keyFile);
  expect(new Uint8Array(keyFile)).toEqual(original);
  const vault = new Vault();
  await vault.open(bytes, 'new vault password', keyFile);
  expect(vault.isOpen()).toBe(true);
  expect(new Uint8Array(keyFile)).toEqual(original);
}, 30_000);

test('createEmpty uses Argon2id with 64 MiB memory, 10 iterations and parallelism 2', async () => {
  const bytes = await Vault.createEmpty('new vault password', null);
  const db = await kdbxweb.Kdbx.load(bytes, new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString('new vault password')));
  const params = db.header.kdfParameters!;
  expect(Buffer.from(params.get('$UUID') as ArrayBuffer).toString('base64')).toBe(kdbxweb.Consts.KdfId.Argon2id);
  expect((params.get('M') as kdbxweb.Int64).value).toBe(64 * 1024 * 1024);
  expect((params.get('I') as kdbxweb.Int64).value).toBe(10);
  expect(params.get('P')).toBe(2);
}, 30_000);

async function savedKdf(bytes: ArrayBuffer, password: string) {
  const db = await kdbxweb.Kdbx.load(bytes, new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString(password)));
  const params = db.header.kdfParameters!;
  return {
    uuid: Buffer.from(params.get('$UUID') as ArrayBuffer).toString('base64'),
    memory: (params.get('M') as kdbxweb.Int64).value,
  };
}

test('KDF settings of a created database survive open, edit and save', async () => {
  const bytes = await Vault.createEmpty('new vault password', null);
  const vault = new Vault();
  await vault.open(bytes, 'new vault password', null);
  expect(await savedKdf(await vault.serialize(), 'new vault password'))
    .toEqual({ uuid: kdbxweb.Consts.KdfId.Argon2id, memory: 64 * 1024 * 1024 });
}, 30_000);

test('opening and saving an existing database keeps its KDF', async () => {
  const vault = new Vault();
  await vault.open(fixture(), 'correct horse', null);
  const original = await savedKdf(fixture(), 'correct horse');
  expect(await savedKdf(await vault.serialize(), 'correct horse')).toEqual(original);
});

test('Notes read returns exact text without changing vault state or broad projections', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  const stored = [...v['db']!.getDefaultGroup().allEntries()].find(e => e.uuid.id === id)!;
  const notes = '  Notes only\r\nשלום <b>& **plain**\rlast\n ';
  stored.fields.set('Notes', kdbxweb.ProtectedValue.fromString(notes));
  const version = v.mutationVersion; const modified = stored.times.lastModTime;
  expect(v.getEntryNotes(id)).toBe(notes);
  expect(v.dirty).toBe(false);
  expect(v.mutationVersion).toBe(version);
  expect(stored.times.lastModTime).toEqual(modified);
  for (const projection of [v.getEntry(id), v.getTree(), v.entriesForUrl('https://github.com'), v.entrySummariesForUrl('https://github.com')]) {
    expect(JSON.stringify(projection)).not.toContain('Notes only');
    expect(JSON.stringify(projection)).not.toContain('"Notes"');
  }
  expect(() => v.getEntryNotes('missing')).toThrow('no entry');
  v.lock();
  expect(() => v.getEntryNotes(id)).toThrow('locked');
});

function notesDatabase(protectedNotes: boolean, version: 3 | 4 = 3) {
  registerXmlParser();
  const db = kdbxweb.Kdbx.create(new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString('notes password')), 'Notes fixture');
  db.setVersion(version);
  if (version === 4) db.setKdf(kdbxweb.Consts.KdfId.Aes);
  db.meta.memoryProtection.notes = protectedNotes;
  return db;
}

test.each([3, 4] as const)('KDBX %i records one version per edit and restores without losing the current version', async version => {
  const db = notesDatabase(true, version);
  const original = db.createEntry(db.getDefaultGroup());
  const id = original.uuid.id;
  original.fields.set('Password', kdbxweb.ProtectedValue.fromString('old secret'));
  original.fields.set('Notes', kdbxweb.ProtectedValue.fromString('old notes'));
  original.fields.set('PIN', kdbxweb.ProtectedValue.fromString('1234'));
  original.binaries.set('note.txt', await db.createBinary(bytesOf('first')));
  const v = new Vault();
  await v.open(await db.save(), 'notes password', null);
  v.updateEntry(id, { Password: 'old secret' });
  expect(v.getEntryHistory(id).versions).toHaveLength(0);
  expect(v.dirty).toBe(false);
  await v.addAttachment(id, 'note.txt', bytesOf('other'), 'apply-1');
  v.updateEntry(id, { Password: 'new secret', Notes: 'new notes' }, Date.UTC(2032, 0), ['PIN'], undefined, undefined, 'apply-1');
  const history = v.getEntryHistory(id);
  expect(history.versions).toHaveLength(1);
  expect(JSON.stringify(history)).not.toContain('old secret');
  expect(JSON.stringify(history)).not.toContain('old notes');
  expect(history.versions[0].changes).toEqual(expect.arrayContaining(['Password', 'Notes', 'PIN', 'Expiry', 'Attachments']));
  const rows = v.getEntryHistoryVersion(id, history.revision, 0);
  expect(rows).toContainEqual(expect.objectContaining({ label: 'Password', previous: 'old secret', current: 'new secret', secret: true, changed: true }));
  expect(rows).toContainEqual(expect.objectContaining({ label: 'PIN', previous: '1234', current: null, secret: true }));
  const reopened = new Vault();
  await reopened.open(await v.serialize(), 'notes password', null);
  const saved = reopened.getEntryHistory(id);
  expect(saved.versions).toHaveLength(1);
  expect(reopened.dirty).toBe(false);
  reopened.restoreEntryHistory(id, saved.revision, 0);
  expect(reopened.dirty).toBe(true);
  expect(reopened.getEntry(id)).toMatchObject({ password: 'old secret', expires: null, fields: [{ key: 'PIN', value: '1234', protected: true }] });
  expect(reopened.getEntryNotes(id)).toBe('old notes');
  expect(new TextDecoder().decode(reopened.getAttachmentBytes(id, 'note.txt')!)).toBe('first');
  expect(() => reopened.restoreEntryHistory(id, saved.revision, 0)).toThrow(/changed/i);
  const restored = await kdbxweb.Kdbx.load(await reopened.serialize(), new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString('notes password')));
  const raw = restored.getDefaultGroup().entries[0];
  expect(raw.fields.get('Notes')).toBeInstanceOf(kdbxweb.ProtectedValue);
  expect(raw.history.map(item => (item.fields.get('Password') as kdbxweb.ProtectedValue).getText())).toEqual(['old secret', 'new secret']);
  expect(raw.lastModTime).toBeGreaterThan(raw.history[1].lastModTime);
});

test('restoring a KeePass version preserves the current group and masks card data in comparisons', async () => {
  const db = notesDatabase(false, 4);
  const card = db.createEntry(db.getDefaultGroup());
  const id = card.uuid.id;
  card.fields.set(CARD_FLAG_KEY, '1');
  card.fields.set('UserName', '123456789');
  card.fields.set('Password', '987');
  card.tags = ['old'];
  card.pushHistory();
  card.fields.set('UserName', 'other card');
  card.tags = ['new'];
  const vault = new Vault();
  await vault.open(await db.save(), 'notes password', null);
  const group = vault.createGroup(vault.getTree().groupId, 'New group');
  vault.moveEntry(id, group);
  const { revision, versions } = vault.getEntryHistory(id);
  expect(versions).toHaveLength(1);
  const rows = vault.getEntryHistoryVersion(id, revision, 0);
  expect(rows).toContainEqual(expect.objectContaining({ label: 'Card number', secret: true, changed: true }));
  expect(rows).toContainEqual(expect.objectContaining({ label: 'CVV', secret: true, changed: false }));
  vault.restoreEntryHistory(id, revision, 0);
  expect(vault.getTree().children.find(child => child.groupId === group)?.entries[0]).toMatchObject({ id, username: '123456789' });
  const restored = vault['db']!.getDefaultGroup().groups.find(g => g.uuid.id === group)!.entries[0];
  expect(restored.tags).toEqual(['old']);
  expect(restored.history.at(-1)?.tags).toEqual(['new']);
  const again = vault.getEntryHistory(id);
  const mutation = vault.mutationVersion;
  vault.restoreEntryHistory(id, again.revision, 0);
  expect(vault.mutationVersion).toBe(mutation);
});

test('entry history respects count and size limits and rejects invalid or stale comparisons', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const db = v['db']!;
  db.meta.historyMaxItems = 2;
  const id = v.createEntry(v.getTree().groupId, { Title: 'one' });
  for (const Title of ['two', 'three', 'four']) v.updateEntry(id, { Title });
  const { revision, versions } = v.getEntryHistory(id);
  expect(versions.map(item => item.index)).toEqual([1, 0]);
  expect(v.getEntryHistoryVersion(id, revision, 0, 1)).toContainEqual(expect.objectContaining({
    label: 'Title', previous: 'two', current: 'three',
  }));
  const before = v.mutationVersion;
  expect(() => v.restoreEntryHistory(id, revision, -1)).toThrow(/version/i);
  expect(v.mutationVersion).toBe(before);
  db.meta.historyMaxSize = 512;
  v.updateEntry(id, { Notes: 'א'.repeat(300) });
  expect(() => v.getEntryHistoryVersion(id, revision, 0)).toThrow(/changed/i);
  v.updateEntry(id, { Notes: '' });
  expect(v.getEntryHistory(id).versions).toHaveLength(0);
  db.meta.historyMaxItems = 0;
  v.updateEntry(id, { Notes: 'next' });
  expect(v.getEntryHistory(id).versions).toHaveLength(0);
});

test('authenticator imports and removals record history without exposing the seed, and restore it exactly', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.createEntry(v.getTree().groupId, { Title: 'example' });
  const config = { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1' as const, digits: 6, period: 30 };
  v.importTotp([{ keyId: 'key', destination: { type: 'existing', entryId: id }, config }]);
  v.setTotpConfig(id, config);
  v.setTotpConfig(id, null);
  const h = v.getEntryHistory(id);
  expect(h.versions).toHaveLength(2);
  expect(h.versions[0].changes).toEqual(['Authenticator']);
  expect(JSON.stringify(v.getEntryHistoryVersion(id, h.revision, 1))).not.toContain(config.secret);
  v.restoreEntryHistory(id, h.revision, 1);
  expect(v.getTotpConfig(id)).toMatchObject(config);
});

const notesFormats = [
  { version: 3 as const, protectedNotes: false }, { version: 3 as const, protectedNotes: true },
  { version: 4 as const, protectedNotes: false }, { version: 4 as const, protectedNotes: true },
];

test.each(notesFormats)('Notes exact values survive read, unrelated edit, edit and clear (KDBX $version, protected=$protectedNotes)', async ({ version, protectedNotes }) => {
  const db = notesDatabase(protectedNotes, version);
  const originals = [undefined, '', ' \t\n  ', 'שלום 😀 <tag> & "quotes" **literal**', 'first\nsecond\n', 'first\r\nsecond\r\n', 'first\rsecond\r'];
  const cases = originals.map((notes, index) => {
    const e = db.createEntry(db.getDefaultGroup());
    // KDBX stores timestamps at second precision; make fixture times exact before serialization.
    e.times.creationTime = new Date('2026-01-01T00:00:00Z');
    e.times.lastModTime = new Date('2026-01-01T00:00:00Z');
    e.fields.set('Title', `Notes ${index}`);
    e.fields.set('UserName', 'unchanged user');
    e.fields.set('Password', kdbxweb.ProtectedValue.fromString('unchanged password'));
    if (notes === undefined) e.fields.delete('Notes');
    else e.fields.set('Notes', protectedNotes ? kdbxweb.ProtectedValue.fromString(notes) : notes);
    return { id: e.uuid.id, notes, created: e.times.creationTime!.getTime() };
  });
  const vault = new Vault(); await vault.open(await db.save(), 'notes password', null);
  const mutationVersion = vault.mutationVersion;
  for (const { id, notes } of cases) expect(vault.getEntryNotes(id)).toBe(notes ?? '');
  expect(vault.dirty).toBe(false); expect(vault.mutationVersion).toBe(mutationVersion);

  async function assertSaved(expected: (original: string | undefined) => string | undefined) {
    const saved = await vault.serialize();
    const reopened = await kdbxweb.Kdbx.load(saved, new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString('notes password')));
    for (const { id, notes, created } of cases) {
      const e = [...reopened.getDefaultGroup().allEntries()].find(entry => entry.uuid.id === id)!;
      const field = e.fields.get('Notes');
      const value = expected(notes);
      expect(field instanceof kdbxweb.ProtectedValue).toBe(protectedNotes && value !== undefined && notes !== undefined);
      expect(field instanceof kdbxweb.ProtectedValue ? field.getText() : field).toBe(value);
      expect(e.fields.get('UserName')).toBe('unchanged user');
      expect((e.fields.get('Password') as kdbxweb.ProtectedValue).getText()).toBe('unchanged password');
      expect(e.times.creationTime!.getTime()).toBe(created);
      expect(e.times.lastModTime!.getTime()).toBeGreaterThanOrEqual(created);
    }
    const reopenedVault = new Vault(); await reopenedVault.open(saved, 'notes password', null);
    for (const { id, notes } of cases) expect(reopenedVault.getEntryNotes(id)).toBe(expected(notes) ?? '');
  }

  await assertSaved(notes => notes);
  for (const { id } of cases) vault.updateEntry(id, { Title: 'Other edit' }, undefined, ['Notes']);
  expect(vault.mutationVersion).toBe(mutationVersion + cases.length);
  await assertSaved(notes => notes);
  const edited = '  edited\nשלום & <plain>\n ';
  for (const { id } of cases) vault.updateEntry(id, { Notes: edited });
  expect(vault.mutationVersion).toBe(mutationVersion + cases.length * 2);
  await assertSaved(() => edited);
  for (const { id } of cases) vault.updateEntry(id, { Notes: '' });
  expect(vault.mutationVersion).toBe(mutationVersion + cases.length * 3);
  await assertSaved(() => '');
});

test.each(notesFormats)('new Notes use the database default (KDBX $version, protected=$protectedNotes)', async ({ version, protectedNotes }) => {
  const vault = new Vault(); await vault.open(await notesDatabase(protectedNotes, version).save(), 'notes password', null);
  const originals = ['', '  \n\t ', 'created\nשלום & <tag> 😀'];
  const ids = originals.map(Notes => vault.createEntry(vault.getTree().groupId, { Title: 'New note', ...(Notes ? { Notes } : {}) }));
  const reopened = await kdbxweb.Kdbx.load(await vault.serialize(), new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString('notes password')));
  for (const [index, id] of ids.entries()) {
    const field = [...reopened.getDefaultGroup().allEntries()].find(e => e.uuid.id === id)!.fields.get('Notes');
    expect(field instanceof kdbxweb.ProtectedValue).toBe(protectedNotes);
    expect(field instanceof kdbxweb.ProtectedValue ? field.getText() : field).toBe(originals[index]);
    expect(vault.getEntryNotes(id)).toBe(originals[index]);
  }
});

test('the KDBX patch retains XML tabs while still filtering invalid control characters', () => {
  registerXmlParser();
  const invalid = String.fromCharCode(0, 8, 11, 12, 14, 31);
  const xml = kdbxweb.XmlUtils.parse(`<root>before\t${invalid}after</root>`);
  expect(xml.documentElement.textContent).toBe('before\tafter');
});

test('open + read entry by url', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  expect(v.dirty).toBe(false);
  const matches = v.entriesForUrl('https://github.com/login');
  expect(matches).toHaveLength(1);
  expect(matches[0].username).toBe('octocat');
  expect(matches[0].password).toBe('s3cr3t');
  expect(matches[0].fields.find(f => f.key === 'Token')?.value).toBe('abc123');
});

test('lifecycle tokens survive edits but expire on lock and successful replacement', async () => {
  const v = new Vault();
  expect(v.isSessionCurrent(v.lifecycleGeneration)).toBe(false);
  const first = await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  v.updateEntry(id, { UserName: 'edited' });
  expect(v.lifecycleGeneration).toBe(first);
  expect(v.isSessionCurrent(first)).toBe(true);
  const replacement = await v.open(fixture(), 'correct horse', null);
  expect(replacement).toBeGreaterThan(first);
  expect(v.getEntry(id)?.username).toBe('octocat');
  expect(v.isSessionCurrent(first)).toBe(false);
  expect(v.isSessionCurrent(replacement)).toBe(true);
  v.lock();
  expect(v.lifecycleGeneration).toBeGreaterThan(replacement);
  expect(v.isSessionCurrent(replacement)).toBe(false);
});

test('every successful mutation advances the version while lifecycle stays fixed', async () => {
  const v = new Vault(); const session = await v.open(fixture(), 'correct horse', null);
  const root = v.getTree().groupId; const id = v.entriesForUrl('https://github.com')[0].id;
  let entry = ''; let group = '';
  const config = { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1' as const, digits: 6 as const, period: 30 };
  const mutations = [
    () => { group = v.createGroup(root, 'Group'); },
    () => v.updateGroup(group, { Name: 'Renamed' }),
    () => { entry = v.createEntry(root, { Title: 'New' }); },
    () => v.updateEntry(entry, { UserName: 'changed' }),
    () => v.moveEntry(entry, group),
    () => v.setTotpConfig(entry, config),
    () => v.importTotp([{ keyId: 'existing', config, destination: { type: 'existing' as const, entryId: id } }]),
    () => v.importTotp([{ keyId: 'new', config, destination: { type: 'new' as const, groupId: root, fields: { Title: 'Imported' } } }]),
    () => v.addAttachment(entry, 'note', bytesOf('first')),
    () => v.addAttachment(entry, 'note', bytesOf('replacement')),
    () => v.removeAttachment(entry, 'note'),
    () => v.deleteEntry(entry),
    () => v.deleteGroup(group),
    () => v.mergeRemote(fixture()),
  ];
  for (const mutate of mutations) {
    const version = v.mutationVersion;
    await mutate();
    expect(v.mutationVersion).toBeGreaterThan(version);
    expect(v.lifecycleGeneration).toBe(session);
    v.acknowledgeCached(session, version); expect(v.dirty).toBe(true);
    v.acknowledgeCached(session, v.mutationVersion); expect(v.dirty).toBe(false);
  }
  const version = v.mutationVersion;
  await v.open(fixture(), 'correct horse', null);
  v.updateEntry(id, { UserName: 'replacement-session' });
  expect(v.mutationVersion).toBeGreaterThan(version);
  v.acknowledgeCached(session, v.mutationVersion); expect(v.dirty).toBe(true);
});

test('failed edits and a no-op move cannot advance the mutation version', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  const version = v.mutationVersion;
  expect(() => v.updateEntry('missing', {})).toThrow('no entry');
  expect(() => v.removeAttachment(id, 'missing')).toThrow('no attachment');
  await expect(v.addAttachment('missing', 'note', bytesOf('x'))).rejects.toThrow('no entry');
  const group = v['db']!.getDefaultGroup().groups.find(g => g.entries.some(e => e.uuid.id === id))!;
  v.moveEntry(id, group.uuid.id);
  expect(v.mutationVersion).toBe(version); expect(v.dirty).toBe(false);
});

test('unchanged panel updates leave the database clean and preserve modification times', async () => {
  const v = new Vault(); const session = await v.open(fixture(), 'correct horse', null);
  const group = v['db']!.getDefaultGroup();
  const id = v.createEntry(group.uuid.id, { Title: 'Login', Password: 'secret', Extra: 'value' });
  const stored = group.entries.find(entry => entry.uuid.id === id)!;
  v.acknowledgeCached(session, v.mutationVersion);
  const version = v.mutationVersion;
  const entryTime = stored.times.lastModTime;
  const groupTime = group.times.lastModTime;
  v.updateGroup(group.uuid.id, { Name: group.name! });
  v.updateEntry(id, {
    Title: 'Login', UserName: '', URL: '', Password: 'secret', [CARD_FLAG_KEY]: '', Extra: 'value',
  }, null, ['missing'], null, group.uuid.id);
  expect(stored.times.lastModTime).toBe(entryTime);
  expect(group.times.lastModTime).toBe(groupTime);
  expect(v.mutationVersion).toBe(version);
  expect(v.dirty).toBe(false);

  v.updateEntry(id, { Empty: '' });
  expect(v.dirty).toBe(true);
  v.acknowledgeCached(session, v.mutationVersion);
  v.updateEntry(id, {}, undefined, ['Empty']);
  expect(v.dirty).toBe(true);
});

test('reapplying the same expiry, authenticator and attachment does not require a save', async () => {
  const v = new Vault(); const session = await v.open(fixture(), 'correct horse', null);
  const config = { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1' as const, digits: 6, period: 30 };
  const expiry = Date.now() + 60_000;
  const id = v.createEntry(v.getTree().groupId, { Title: 'Login' }, config, expiry);
  await v.addAttachment(id, 'note', bytesOf('content'));
  const version = v.mutationVersion;
  v.acknowledgeCached(session, version);
  v.updateEntry(id, {}, expiry, [], { ...config });
  v.setTotpConfig(id, config);
  v.importTotp([{ keyId: 'same', config, destination: { type: 'existing', entryId: id } }]);
  await v.addAttachment(id, 'note', bytesOf('content'));
  expect(v.mutationVersion).toBe(version);
  expect(v.dirty).toBe(false);
  v.updateEntry(id, {}, null);
  expect(v.dirty).toBe(true);
});

test.each(['lock', 'replacement'] as const)('attachment hashing cannot modify or clean a database after %s', async action => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  const oldDb = v['db']!;
  const binary = await oldDb.createBinary(bytesOf('old'));
  const gate = Promise.withResolvers<typeof binary>();
  const create = vi.spyOn(oldDb, 'createBinary').mockImplementationOnce(() => gate.promise);
  const cleanup = vi.spyOn(oldDb, 'cleanup');
  const work = v.addAttachment(id, 'old', bytesOf('old'));
  try {
    v.lock();
    if (action === 'replacement') {
      await v.open(fixture(), 'correct horse', null);
      await v.addAttachment(id, 'new', bytesOf('new'));
    }
    const version = v.mutationVersion; const dirty = v.dirty;
    const rejected = expect(work).rejects.toThrow('staleSession'); gate.resolve(binary); await rejected;
    expect(cleanup).not.toHaveBeenCalled();
    expect(v.mutationVersion).toBe(version); expect(v.dirty).toBe(dirty);
    if (action === 'replacement') expect(v.getEntry(id)?.attachments).toEqual([{ name: 'new', size: 3 }]);
    else expect(v.isOpen()).toBe(false);
  } finally { gate.resolve(binary); await Promise.allSettled([work]); create.mockRestore(); cleanup.mockRestore(); }
});

test.each(['lock', 'replacement'] as const)('a delayed open cannot restore the vault after %s', async action => {
  const v = new Vault();
  await v.open(fixture(), 'correct horse', null);
  const db = await kdbxweb.Kdbx.load(fixture(), new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString('correct horse')));
  let finish!: (db: kdbxweb.Kdbx) => void;
  const load = vi.spyOn(kdbxweb.Kdbx, 'load').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  try {
    const opening = v.open(fixture(), 'correct horse', null);
    if (action === 'lock') v.lock();
    else await v.open(fixture(), 'correct horse', null);
    const generation = v.lifecycleGeneration;
    finish(db);
    await expect(opening).rejects.toThrow('staleSession');
    expect(v.lifecycleGeneration).toBe(generation);
    expect(v.isOpen()).toBe(action === 'replacement');
  } finally { load.mockRestore(); }
});

test('failed open preserves the existing lifecycle', async () => {
  const v = new Vault();
  const token = await v.open(fixture(), 'correct horse', null);
  await expect(v.open(fixture(), 'wrong', null)).rejects.toBeDefined();
  expect(v.isSessionCurrent(token)).toBe(true);
});

test('tree exposes group + entry', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const tree = v.getTree();
  const sites = tree.children.find(c => c.name === 'Sites');
  expect(sites?.entries[0].title).toBe('GitHub');
});

test('edit marks dirty and round-trips through serialize', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  v.updateEntry(id, { UserName: 'newuser' });
  expect(v.dirty).toBe(true);
  const bytes = await v.serialize();
  expect(v.dirty).toBe(true);
  v.dirty = false;
  const v2 = new Vault(); await v2.open(bytes, 'correct horse', null);
  expect(v2.getEntry(id)?.username).toBe('newuser');
});

test('create entry appears in url matches', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const root = v.getTree().groupId;
  const id = v.createEntry(root, { Title: 'Ex', URL: 'https://example.com', UserName: 'u', Password: 'p' });
  expect(v.getEntry(id)?.title).toBe('Ex');
  expect(v.entriesForUrl('https://example.com')[0].id).toBe(id);
});

test('createEntry throws on unknown groupId', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  expect(() => v.createEntry('does-not-exist', { Title: 'x' })).toThrow('no group');
});

test('moves an entry between groups while preserving its data', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const entry = v.entriesForUrl('https://github.com')[0];
  const root = v.getTree().groupId;
  const expiry = new Date(2032, 0, 1).getTime();
  v.updateEntry(entry.id, { CustomField: 'keep-me' }, expiry);
  v.setTotpConfig(entry.id, { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30 });
  await v.addAttachment(entry.id, 'note.txt', bytesOf('keep attachment'));

  v.moveEntry(entry.id, root);

  expect(v.getTree().entries.some(candidate => candidate.id === entry.id)).toBe(true);
  expect(v.getEntry(entry.id)).toMatchObject({ expires: expiry, hasTotp: true, attachments: [{ name: 'note.txt' }] });
  expect(v.getEntry(entry.id)?.fields).toContainEqual({ key: 'CustomField', value: 'keep-me', protected: false });
});

test('rejects an unknown move destination without moving the entry', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const entry = v.entriesForUrl('https://github.com')[0];
  const originalGroup = v.getTree().children.find(group => group.entries.some(candidate => candidate.id === entry.id))!;

  expect(() => v.moveEntry(entry.id, 'does-not-exist')).toThrow('no group');
  expect(v.getTree().children.find(group => group.groupId === originalGroup.groupId)?.entries.some(candidate => candidate.id === entry.id)).toBe(true);
});

test('validates an update destination before changing entry fields', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const entry = v.entriesForUrl('https://github.com')[0];

  expect(() => v.updateEntry(entry.id, { UserName: 'must-not-change' }, undefined, undefined, undefined, 'missing-group'))
    .toThrow('no group');
  expect(v.getEntry(entry.id)?.username).toBe(entry.username);
});

test('isInvalidKey is true for wrong password', async () => {
  const v = new Vault();
  const err = await v.open(fixture(), 'wrong password', null).then(() => null, e => e);
  expect(err).not.toBeNull();
  expect(isInvalidKey(err)).toBe(true);
});

test('isInvalidKey is false for a corrupt/unreadable file', async () => {
  const v = new Vault();
  const garbage = new ArrayBuffer(64); // not a valid kdbx container
  const err = await v.open(garbage, 'correct horse', null).then(() => null, e => e);
  expect(err).not.toBeNull();
  expect(isInvalidKey(err)).toBe(false);
});

test('isInvalidKey is false for non-kdbx errors', () => {
  expect(isInvalidKey(new Error('CSP blocked wasm'))).toBe(false);
  expect(isInvalidKey('not an error')).toBe(false);
  expect(isInvalidKey(null)).toBe(false);
});

test('mergeRemote unions concurrent edits from a remote clone', async () => {
  // Base: open fixture, serialize so both sides share identical object UUIDs.
  const base = new Vault();
  await base.open(fixture(), 'correct horse', null);
  const baseBytes = await base.serialize();

  // Local edits one entry's username.
  const local = new Vault();
  await local.open(baseBytes, 'correct horse', null);
  const id = local.entriesForUrl('https://github.com')[0].id;
  local.updateEntry(id, { UserName: 'local-user' });

  // Remote (another device) creates a NEW entry from the same base.
  const remote = new Vault();
  await remote.open(baseBytes, 'correct horse', null);
  const rootId = remote.getTree().groupId;
  remote.createEntry(rootId, { Title: 'RemoteOnly', URL: 'https://remote.example', UserName: 'r', Password: 'p' });
  const remoteBytes = await remote.serialize();

  // Merge remote into local: union, no loss.
  await local.mergeRemote(remoteBytes);
  expect(local.dirty).toBe(true);

  // Local edit survives.
  expect(local.getEntry(id)?.username).toBe('local-user');
  // Remote-only entry is now present in local.
  expect(local.entriesForUrl('https://remote.example')).toHaveLength(1);

  // And it round-trips through serialize.
  const merged = await local.serialize();
  const check = new Vault();
  await check.open(merged, 'correct horse', null);
  expect(check.entriesForUrl('https://remote.example')).toHaveLength(1);
  expect(check.getEntry(id)?.username).toBe('local-user');
});

describe('mergeRemote preserves group and attachment edits', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
  afterEach(() => vi.useRealTimers());

  async function openClones(withAttachment = false) {
    const base = new Vault();
    await base.open(fixture(), 'correct horse', null);
    const id = base.entriesForUrl('https://github.com')[0].id;
    if (withAttachment) await base.addAttachment(id, 'note.txt', bytesOf('original bytes'));
    const baseBytes = await base.serialize();

    const local = new Vault();
    const remote = new Vault();
    await local.open(baseBytes, 'correct horse', null);
    await remote.open(baseBytes, 'correct horse', null);
    const group = remote['db']!.getDefaultGroup().groups.find(group => group.name === 'Sites')!;
    const entry = group.entries.find(entry => entry.uuid.id === id)!;
    // KeePass serialization has second precision; keep real async crypto timers running.
    vi.setSystemTime(Math.max(Date.now(), group.lastModTime, entry.lastModTime) + 1000);
    return { local, remote, id, group, entry };
  }

  async function mergeAndReopen(local: Vault, remote: Vault) {
    await local.mergeRemote(await remote.serialize());
    const reopened = new Vault();
    await reopened.open(await local.serialize(), 'correct horse', null);
    return reopened;
  }

  test('renamed group survives merge into an unchanged peer and reopen', async () => {
    const { local, remote, group } = await openClones();
    const previousModified = group.lastModTime;

    remote.updateGroup(group.uuid.id, { Name: 'Renamed sites' });

    const reopened = await mergeAndReopen(local, remote);
    expect(reopened.getTree().children.find(child => child.groupId === group.uuid.id)?.name).toBe('Renamed sites');
    expect(group.lastModTime).toBeGreaterThan(previousModified);
    expect(remote.dirty).toBe(true);
  });

  test.each(['added', 'replaced'] as const)('%s attachment bytes survive merge into an unchanged peer and reopen', async action => {
    const { local, remote, id, entry } = await openClones(action === 'replaced');
    const previousModified = entry.lastModTime;
    const changedBytes = bytesOf('new attachment bytes');

    await remote.addAttachment(id, 'note.txt', changedBytes);

    const reopened = await mergeAndReopen(local, remote);
    const mergedBytes = reopened.getAttachmentBytes(id, 'note.txt');
    expect(mergedBytes).not.toBeNull();
    expect(new Uint8Array(mergedBytes!)).toEqual(new Uint8Array(changedBytes));
    expect(entry.lastModTime).toBeGreaterThan(previousModified);
    expect(remote.dirty).toBe(true);
  });

  test('removed attachment stays absent after merge into an unchanged peer and reopen', async () => {
    const { local, remote, id, entry } = await openClones(true);
    const previousModified = entry.lastModTime;

    remote.removeAttachment(id, 'note.txt');

    const reopened = await mergeAndReopen(local, remote);
    expect(reopened.getAttachmentBytes(id, 'note.txt')).toBeNull();
    expect(reopened.getEntry(id)?.attachments).toEqual([]);
    expect(entry.lastModTime).toBeGreaterThan(previousModified);
    expect(remote.dirty).toBe(true);
  });

  test("removing a missing attachment throws 'no attachment' without stamping the entry", async () => {
    const { remote, id, entry } = await openClones(true);
    const previousModified = entry.lastModTime;

    expect(() => remote.removeAttachment(id, 'nope.txt')).toThrow('no attachment');

    expect(entry.lastModTime).toBe(previousModified);
    expect(remote.dirty).toBe(false);
    expect(new TextDecoder().decode(remote.getAttachmentBytes(id, 'note.txt')!)).toBe('original bytes');
  });

  test('failed binary creation preserves the attachment, timestamp, and dirty state', async () => {
    const { remote, id, entry } = await openClones(true);
    const previousModified = entry.lastModTime;
    const createBinary = vi.spyOn(remote['db']!, 'createBinary').mockRejectedValueOnce(new Error('binary creation failed'));
    try {
      await expect(remote.addAttachment(id, 'note.txt', bytesOf('replacement bytes'))).rejects.toThrow('binary creation failed');

      expect(entry.lastModTime).toBe(previousModified);
      expect(remote.dirty).toBe(false);
      expect(new TextDecoder().decode(remote.getAttachmentBytes(id, 'note.txt')!)).toBe('original bytes');
      expect(remote['db']!.binaries.getAll()).toHaveLength(1);
    } finally { createBinary.mockRestore(); }
  });
});

test('serialize does not clear dirty', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  v.updateEntry(id, { UserName: 'newuser' });
  expect(v.dirty).toBe(true);
  await v.serialize();
  expect(v.dirty).toBe(true);
});

test('entrySummariesForUrl returns matches without passwords or custom fields', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const summaries = v.entrySummariesForUrl('https://github.com/login');
  expect(summaries).toHaveLength(1);
  expect(summaries[0].title).toBe('GitHub');
  expect(summaries[0].username).toBe('octocat');
  expect(Object.keys(summaries[0])).not.toContain('password');
  expect(Object.keys(summaries[0])).not.toContain('fields');
});

test('countForUrl equals entriesForUrl length for matching URL and 0 for non-matching', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const count = v.countForUrl('https://github.com/login');
  const entries = v.entriesForUrl('https://github.com/login');
  expect(count).toBe(entries.length);
  expect(count).toBe(1);
  const noMatch = v.countForUrl('https://nonexistent.example');
  expect(noMatch).toBe(0);
});

test('deleteEntry marks dirty and round-trips through serialize', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  v.deleteEntry(id);
  expect(v.dirty).toBe(true);
  expect(v.entriesForUrl('https://github.com')).toHaveLength(0);
  const bytes = await v.serialize();
  const v2 = new Vault(); await v2.open(bytes, 'correct horse', null);
  expect(v2.entriesForUrl('https://github.com')).toHaveLength(0);
});

test("deleteEntry('nonexistent') throws 'no entry'", async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  expect(() => v.deleteEntry('does-not-exist')).toThrow('no entry');
});

test('deleteEntry on locked vault throws locked', async () => {
  const v = new Vault();
  expect(() => v.deleteEntry('any-id')).toThrow('locked');
});

test('deleteEntry moves the entry into the recycle bin group (not a permanent purge)', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  v.deleteEntry(id);
  // Reach into the private db field to assert the underlying kdbxweb placement.
  const db = v['db'] as import('kdbxweb').Kdbx;
  const binUuid = db.meta.recycleBinUuid;
  expect(binUuid).toBeDefined();
  const bin = db.getGroup(binUuid!);
  expect(bin).toBeDefined();
  const found = bin!.entries.find(e => e.uuid.id === id);
  expect(found).toBeDefined();
});

test('getTree omits the Recycle Bin group and its entries after a delete', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  v.deleteEntry(id);

  const db = v['db'] as import('kdbxweb').Kdbx;
  const binUuid = db.meta.recycleBinUuid;
  expect(binUuid).toBeDefined();

  const tree = v.getTree();
  const walk = (n: import('../shared/entry').TreeNode): import('../shared/entry').TreeNode[] =>
    [n, ...n.children.flatMap(walk)];
  const allNodes = walk(tree);

  // The Recycle Bin group itself must not appear anywhere in the tree.
  expect(allNodes.some(n => n.groupId === binUuid!.id)).toBe(false);
  // Nor should the deleted entry appear under any surviving group.
  expect(allNodes.some(n => n.entries.some(e => e.id === id))).toBe(false);
});

test('setting the card flag round-trips through serialize and is excluded from fields[]', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  v.updateEntry(id, { [CARD_FLAG_KEY]: '1' });

  const view = v.getEntry(id)!;
  expect(view.isCard).toBe(true);
  expect(view.fields.find(f => f.key === CARD_FLAG_KEY)).toBeUndefined();

  const bytes = await v.serialize();
  const v2 = new Vault(); await v2.open(bytes, 'correct horse', null);
  expect(v2.getEntry(id)?.isCard).toBe(true);
});

test('entries without the card flag default to isCard false', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const view = v.entriesForUrl('https://github.com/login')[0];
  expect(view.isCard).toBe(false);
});

test('clearing the card flag reverts isCard to false', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  v.updateEntry(id, { [CARD_FLAG_KEY]: '1' });
  expect(v.getEntry(id)?.isCard).toBe(true);
  v.updateEntry(id, { [CARD_FLAG_KEY]: '' });
  expect(v.getEntry(id)?.isCard).toBe(false);
});

test('entrySummariesForUrl and getTree both expose isCard', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  v.updateEntry(id, { [CARD_FLAG_KEY]: '1' });

  const summaries = v.entrySummariesForUrl('https://github.com/login');
  expect(summaries[0].isCard).toBe(true);

  const tree = v.getTree();
  const sites = tree.children.find(c => c.name === 'Sites');
  expect(sites?.entries.find(e => e.id === id)?.isCard).toBe(true);
});

test('TOTP config is protected, omitted from fields, and round-trips through serialize', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  v.setTotpConfig(id, {
    secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA256', digits: 8, period: 45,
    issuer: 'GitHub', account: 'octocat',
  });

  const view = v.getEntry(id)!;
  expect(view.hasTotp).toBe(true);
  expect(view.totpPeriod).toBe(45);
  expect(view.fields.find(f => f.key === OTP_FIELD_KEY)).toBeUndefined();
  expect(v.getTotpConfig(id)).toMatchObject({ secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA256', digits: 8, period: 45 });

  const db = v['db'] as import('kdbxweb').Kdbx;
  const rawEntry = db.getDefaultGroup().groups.flatMap(g => g.entries).find(e => e.uuid.id === id)!;
  expect(rawEntry.fields.get(OTP_FIELD_KEY)).toBeInstanceOf((await import('kdbxweb')).ProtectedValue);

  const bytes = await v.serialize();
  const v2 = new Vault(); await v2.open(bytes, 'correct horse', null);
  expect(v2.getEntry(id)).toMatchObject({ hasTotp: true, totpPeriod: 45 });
  expect(v2.getTotpConfig(id)).toMatchObject({ algorithm: 'SHA256', digits: 8, period: 45 });
});

test('reads KeePass TimeOtp fields and normalizes them only when explicitly edited', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  v.updateEntry(id, {
    'TimeOtp-Secret-Base32': 'JBSWY3DPEHPK3PXP',
    'TimeOtp-Algorithm': 'HMAC-SHA-512',
    'TimeOtp-Length': '7',
    'TimeOtp-Period': '60',
  });

  expect(v.getTotpConfig(id)).toMatchObject({ algorithm: 'SHA512', digits: 7, period: 60 });
  expect(v.getEntry(id)).toMatchObject({ hasTotp: true, totpPeriod: 60 });

  v.setTotpConfig(id, v.getTotpConfig(id));
  const db = v['db'] as import('kdbxweb').Kdbx;
  const rawEntry = db.getDefaultGroup().groups.flatMap(g => g.entries).find(e => e.uuid.id === id)!;
  expect(rawEntry.fields.has(OTP_FIELD_KEY)).toBe(true);
  expect(rawEntry.fields.has('TimeOtp-Secret-Base32')).toBe(false);
  expect(rawEntry.fields.has('TimeOtp-Algorithm')).toBe(false);
  expect(rawEntry.fields.has('TimeOtp-Length')).toBe(false);
  expect(rawEntry.fields.has('TimeOtp-Period')).toBe(false);
});

test('removing TOTP clears all recognized formats', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  v.setTotpConfig(id, { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30 });
  v.setTotpConfig(id, null);
  expect(v.getTotpConfig(id)).toBeNull();
  expect(v.getEntry(id)).toMatchObject({ hasTotp: false, totpPeriod: null });
});

test('cardSummariesForUrl: a card entry with no URL matches every site', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  v.updateEntry(id, { [CARD_FLAG_KEY]: '1', URL: '' });

  expect(v.cardSummariesForUrl('https://github.com').map(s => s.id)).toContain(id);
  expect(v.cardSummariesForUrl('https://totally-unrelated.example').map(s => s.id)).toContain(id);
});

test('cardSummariesForUrl: a card entry WITH a URL is still restricted to matching sites', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  v.updateEntry(id, { [CARD_FLAG_KEY]: '1', URL: 'https://github.com' });

  expect(v.cardSummariesForUrl('https://github.com').map(s => s.id)).toContain(id);
  expect(v.cardSummariesForUrl('https://totally-unrelated.example').map(s => s.id)).not.toContain(id);
});

describe('entryAvailableForPage', () => {
  test('true for a login entry on a matching page', async () => {
    const v = new Vault(); await v.open(fixture(), 'correct horse', null);
    const id = v.entriesForUrl('https://github.com')[0].id;
    expect(v.entryAvailableForPage(id, 'https://github.com/login')).toBe(true);
  });

  test('false for a login entry on a non-matching page', async () => {
    const v = new Vault(); await v.open(fixture(), 'correct horse', null);
    const id = v.entriesForUrl('https://github.com')[0].id;
    expect(v.entryAvailableForPage(id, 'https://evil.example/')).toBe(false);
  });

  test('true for a URL-less card on any https page', async () => {
    const v = new Vault(); await v.open(fixture(), 'correct horse', null);
    const id = v.createEntry(v.getTree().groupId, { Title: 'Card', [CARD_FLAG_KEY]: '1' });
    expect(v.entryAvailableForPage(id, 'https://evil.example/')).toBe(true);
  });

  test('false for a URL-less non-card entry', async () => {
    const v = new Vault(); await v.open(fixture(), 'correct horse', null);
    const id = v.createEntry(v.getTree().groupId, { Title: 'Plain' });
    expect(v.entryAvailableForPage(id, 'https://evil.example/')).toBe(false);
  });

  test('false for an unknown id', async () => {
    const v = new Vault(); await v.open(fixture(), 'correct horse', null);
    expect(v.entryAvailableForPage('does-not-exist', 'https://github.com/login')).toBe(false);
  });
});

test('cardSummariesForUrl excludes non-card entries regardless of URL match', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  expect(v.cardSummariesForUrl('https://github.com/login')).toHaveLength(0);
});

test('addAttachment: getEntry shows it with correct name and size', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  const data = bytesOf('hello world');
  await v.addAttachment(id, 'note.txt', data);
  expect(v.dirty).toBe(true);

  const view = v.getEntry(id)!;
  expect(view.attachments).toEqual([{ name: 'note.txt', size: 11 }]);
});

test('addAttachment: entry summary and tree expose hasAttachments', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  await v.addAttachment(id, 'note.txt', bytesOf('x'));

  const summaries = v.entrySummariesForUrl('https://github.com/login');
  expect(summaries[0].hasAttachments).toBe(true);

  const tree = v.getTree();
  const sites = tree.children.find(c => c.name === 'Sites');
  expect(sites?.entries.find(e => e.id === id)?.hasAttachments).toBe(true);
});

test('addAttachment: overwritten bytes are retained only while referenced by history', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  await v.addAttachment(id, 'note.txt', bytesOf('first'));
  await v.addAttachment(id, 'note.txt', bytesOf('second version'));

  const view = v.getEntry(id)!;
  expect(view.attachments).toEqual([{ name: 'note.txt', size: 'second version'.length }]);

  const db = v['db'] as import('kdbxweb').Kdbx;
  expect(db.binaries.getAll()).toHaveLength(2);
  db.meta.historyMaxItems = 1;
  v.updateEntry(id, { Title: 'trim the old version' });
  expect(db.binaries.getAll()).toHaveLength(1);
});

test('removeAttachment: the live entry loses access and disabling history releases the pool entry', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  await v.addAttachment(id, 'note.txt', bytesOf('hello'));
  v.removeAttachment(id, 'note.txt');

  expect(v.getEntry(id)?.attachments).toEqual([]);
  expect(v.getAttachmentBytes(id, 'note.txt')).toBeNull();

  const db = v['db'] as import('kdbxweb').Kdbx;
  expect(db.binaries.getAll()).toHaveLength(1);
  db.meta.historyMaxItems = 0;
  v.updateEntry(id, { Title: 'trim all versions' });
  expect(db.binaries.getAll()).toHaveLength(0);
});

test('attachment bytes round-trip exactly through serialize + reload', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const id = v.entriesForUrl('https://github.com')[0].id;
  const original = bytesOf('the quick brown fox');
  await v.addAttachment(id, 'note.txt', original);

  const bytes = await v.serialize();
  const v2 = new Vault(); await v2.open(bytes, 'correct horse', null);
  const roundTripped = v2.getAttachmentBytes(id, 'note.txt');
  expect(roundTripped && new TextDecoder().decode(roundTripped)).toBe('the quick brown fox');
});

test('importTotp assigns keys to existing entries and creates requested new entries', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const existingId = v.entriesForUrl('https://github.com')[0].id;
  const rootId = v.getTree().groupId;

  v.importTotp([
    {
      keyId: 'existing-key',
      config: {
        secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30,
        issuer: 'GitHub', account: 'alice@example.com',
      },
      destination: { type: 'existing', entryId: existingId },
    },
    {
      keyId: 'new-key',
      config: {
        secret: 'GEZDGNBVGY3TQOJQ', algorithm: 'SHA256', digits: 8, period: 30,
        issuer: 'Acme', account: 'bob@example.com',
      },
      destination: {
        type: 'new', groupId: rootId,
        fields: { Title: 'Acme', UserName: 'bob@example.com', Password: '', URL: '' },
      },
    },
  ]);

  expect(v.getTotpConfig(existingId)).toMatchObject({ issuer: 'GitHub', account: 'alice@example.com' });
  const created = v.getTree().entries.find(entry => entry.title === 'Acme');
  expect(created?.hasTotp).toBe(true);
  expect(v.getTotpConfig(created!.id)).toMatchObject({
    secret: 'GEZDGNBVGY3TQOJQ', algorithm: 'SHA256', digits: 8,
  });
});

test('importTotp validates every destination before changing the vault', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const existingId = v.entriesForUrl('https://github.com')[0].id;

  expect(() => v.importTotp([
    {
      keyId: 'valid-first',
      config: { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30 },
      destination: { type: 'existing', entryId: existingId },
    },
    {
      keyId: 'invalid-second',
      config: { secret: 'GEZDGNBVGY3TQOJQ', algorithm: 'SHA1', digits: 6, period: 30 },
      destination: { type: 'new', groupId: 'missing-group', fields: { Title: 'Nope' } },
    },
  ])).toThrow('no group');

  expect(v.getTotpConfig(existingId)).toBeNull();
  expect(v.dirty).toBe(false);
});

describe('password health report', () => {
  const NOW = Date.UTC(2026, 7, 27);
  const DAY = 24 * 60 * 60 * 1000;

  test('reads real protected password fields and returns only redacted reuse findings', async () => {
    const v = new Vault(); await v.open(fixture(), 'correct horse', null);
    const root = v.getTree().groupId;
    const secret = 'Vault-Only-Reuse-Fixture-938475';
    const first = v.createEntry(root, { Title: 'Alpha', UserName: 'alpha', URL: 'https://alpha.test', Password: secret });
    const second = v.createEntry(root, { Title: 'Beta', UserName: 'beta', URL: 'https://beta.test', Password: secret });

    const db = v['db'] as import('kdbxweb').Kdbx;
    for (const id of [first, second]) {
      const raw = db.getDefaultGroup().entries.find(entry => entry.uuid.id === id)!;
      expect(raw.fields.get('Password')).toBeInstanceOf((await import('kdbxweb')).ProtectedValue);
    }

    const report = v.getPasswordHealthReport(NOW);
    expect(report.counts['reused-password']).toBe(2);
    expect(report.entries.filter(entry => entry.entryId === first || entry.entryId === second)
      .map(entry => entry.issues.find(issue => issue.code === 'reused-password')?.reuseGroupId))
      .toEqual(['reuse-1', 'reuse-1']);
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  test('excludes cards, pure notes, and entries moved to the recycle bin', async () => {
    const v = new Vault(); await v.open(fixture(), 'correct horse', null);
    const baselineTotal = v.getPasswordHealthReport(NOW).totalEntries;
    const root = v.getTree().groupId;
    const card = v.createEntry(root, {
      Title: 'Card', UserName: '4111111111111111', Password: '123', [CARD_FLAG_KEY]: '1',
    });
    const note = v.createEntry(root, { Title: 'Secure note', Notes: 'remember this' });
    const deleted = v.createEntry(root, {
      Title: 'Deleted login', UserName: 'deleted', Password: 'password', URL: 'https://deleted.test',
    });
    v.deleteEntry(deleted);

    const report = v.getPasswordHealthReport(NOW);
    expect(report.entries.map(entry => entry.entryId)).not.toEqual(expect.arrayContaining([card, note, deleted]));
    expect(report.totalEntries).toBe(baselineTotal);
  });

  test('surfaces last-modified time and computes stale and expiry relative to the requested time', async () => {
    const v = new Vault(); await v.open(fixture(), 'correct horse', null);
    const id = v.entriesForUrl('https://github.com')[0].id;
    const modifiedAt = NOW - 366 * DAY;
    const db = v['db'] as import('kdbxweb').Kdbx;
    const raw = db.getDefaultGroup().groups.flatMap(group => group.entries).find(entry => entry.uuid.id === id)!;
    raw.times.lastModTime = new Date(modifiedAt);
    raw.times.expires = true;
    raw.times.expiryTime = new Date(NOW - 1);

    const result = v.getPasswordHealthReport(NOW).entries.find(entry => entry.entryId === id)!;
    expect(result.modifiedAt).toBe(modifiedAt);
    expect(result.issues.map(issue => issue.code)).toEqual(expect.arrayContaining(['stale-entry', 'expired-entry']));
  });

  test('does not mutate the serialized database model or dirty state', async () => {
    const v = new Vault(); await v.open(fixture(), 'correct horse', null);
    expect(v.dirty).toBe(false);
    const db = v['db'] as import('kdbxweb').Kdbx;
    const before = await db.saveXml();

    v.getPasswordHealthReport(NOW);

    expect(v.dirty).toBe(false);
    expect(await db.saveXml()).toBe(before);
  });
});

describe('prepared open ownership', () => {
  async function generated() {
    const credentials = new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString('candidate password'));
    const db = kdbxweb.Kdbx.create(credentials, 'Prepared database');
    db.setVersion(3);
    const entry = db.createEntry(db.getDefaultGroup());
    entry.fields.set('Title', 'Private candidate'); entry.fields.set('URL', 'https://candidate.example');
    entry.fields.set('Password', kdbxweb.ProtectedValue.fromString('candidate secret'));
    return { bytes: await db.save(), id: entry.uuid.id };
  }

  test('transfers private database, credentials, name and dirty state once without resetting live counters', async () => {
    const { bytes, id } = await generated();
    const live = new Vault(); await live.open(fixture(), 'correct horse', null);
    const oldId = live.entriesForUrl('https://github.com')[0].id;
    for (let i = 0; i < 4; ++i) live.updateEntry(oldId, { UserName: `old-${i}` });
    const session = live.lifecycleGeneration; const version = live.mutationVersion;
    const prepared = await live.prepareOpen(bytes, 'candidate password', null);
    await prepared.mergeRemote(bytes);
    expect(live.getEntry(id)).toBeNull(); expect(live.getEntry(oldId)?.username).toBe('old-3');
    expect(live.lifecycleGeneration).toBe(session); expect(live.mutationVersion).toBe(version);
    expect(live.adoptPrepared(prepared)).toBe(session + 1);
    expect(live.getTree().name).toBe('Prepared database'); expect(live.getEntry(id)?.password).toBe('candidate secret');
    expect(live.getEntry(oldId)).toBeNull(); expect(live.dirty).toBe(true);
    expect(live.mutationVersion).toBeGreaterThan(version);
    live.acknowledgeCached(session, live.mutationVersion); expect(live.dirty).toBe(true);
    expect(() => live.adoptPrepared(prepared)).toThrow('consumedPreparedOpen');
    await expect(prepared.serialize()).rejects.toThrow('consumedPreparedOpen');
    await expect(prepared.mergeRemote(bytes)).rejects.toThrow('consumedPreparedOpen');
    expect(() => prepared.markCached()).toThrow('consumedPreparedOpen');
    prepared.discard(); expect(live.isSessionCurrent(session + 1)).toBe(true);
    // A merge and round-trip require the transferred candidate credentials.
    await live.mergeRemote(bytes);
    const check = new Vault(); await check.open(await live.serialize(), 'candidate password', null);
    expect(check.getEntry(id)?.password).toBe('candidate secret');
  });

  test('rejects foreign ownership, supports committed-clean state and discards unused candidates', async () => {
    const { bytes } = await generated(); const live = new Vault(); const other = new Vault();
    const prepared = await live.prepareOpen(bytes, 'candidate password', null);
    expect(() => other.adoptPrepared(prepared)).toThrow('foreignPreparedOpen');
    await prepared.mergeRemote(bytes); await prepared.serialize(); prepared.markCached();
    live.adoptPrepared(prepared); expect(live.dirty).toBe(false); expect(other.isOpen()).toBe(false);
    const unused = await live.prepareOpen(bytes, 'candidate password', null); unused.discard();
    expect(() => live.adoptPrepared(unused)).toThrow('consumedPreparedOpen');
  });

  test.each(['lock', 'edit', 'new open'] as const)('%s invalidates prepared adoption', async action => {
    const live = new Vault(); await live.open(fixture(), 'correct horse', null);
    const prepared = await live.prepareOpen(fixture(), 'correct horse', null);
    if (action === 'lock') live.lock();
    else if (action === 'edit') live.updateEntry(live.entriesForUrl('https://github.com')[0].id, { UserName: 'intervening' });
    else await live.open(fixture(), 'correct horse', null);
    const generation = live.lifecycleGeneration; const version = live.mutationVersion;
    expect(() => live.adoptPrepared(prepared)).toThrow('staleSession'); prepared.discard();
    expect(live.lifecycleGeneration).toBe(generation); expect(live.mutationVersion).toBe(version);
    if (action === 'edit') expect(live.entriesForUrl('https://github.com')[0].username).toBe('intervening');
  });

  test('a pending merge cannot be adopted and disposal invalidates its later completion', async () => {
    const live = new Vault(); const prepared = await live.prepareOpen(fixture(), 'correct horse', null);
    const gate = Promise.withResolvers<void>(); const started = Promise.withResolvers<void>();
    const load = kdbxweb.Kdbx.load.bind(kdbxweb.Kdbx);
    const hold = vi.spyOn(kdbxweb.Kdbx, 'load').mockImplementationOnce(async (...args) => {
      started.resolve(); await gate.promise; return load(...args);
    });
    const merge = prepared.mergeRemote(fixture());
    try {
      await started.promise; expect(() => live.adoptPrepared(prepared)).toThrow('busyPreparedOpen');
      prepared.discard(); const rejected = expect(merge).rejects.toThrow('staleSession');
      gate.resolve(); await rejected; expect(live.isOpen()).toBe(false); expect(live.lifecycleGeneration).toBe(0);
    } finally { gate.resolve(); await Promise.allSettled([merge]); hold.mockRestore(); }
  });

  test('failed candidate decrypt leaves the old dirty database and credentials usable', async () => {
    const live = new Vault(); await live.open(fixture(), 'correct horse', null);
    const id = live.entriesForUrl('https://github.com')[0].id; live.updateEntry(id, { UserName: 'unchanged' });
    const generation = live.lifecycleGeneration; const version = live.mutationVersion;
    await expect(live.prepareOpen(fixture(), 'wrong', null)).rejects.toBeDefined();
    expect(live.lifecycleGeneration).toBe(generation); expect(live.mutationVersion).toBe(version); expect(live.dirty).toBe(true);
    const check = new Vault(); await check.open(await live.serialize(), 'correct horse', null);
    expect(check.getEntry(id)?.username).toBe('unchanged');
  });
});

describe('creation expiry', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2030-06-15T12:00:00Z'));
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  test.each([
    ['omitted', undefined], ['disabled', null],
    ['future', Date.UTC(2030, 5, 16, 12, 34, 56)],
    ['past', Date.UTC(2030, 5, 14, 12, 34, 56)], ['epoch zero', 0],
  ] as const)('%s expiry survives a KDBX round trip with one mutation', async (_name, expires) => {
    const v = new Vault(); await v.open(fixture(), 'correct horse', null);
    const version = v.mutationVersion; const session = v.lifecycleGeneration;
    const root = v.getTree().groupId;
    const id = expires === undefined
      ? v.createEntry(root, { Title: 'Expiry', URL: 'https://expiry.example' })
      : v.createEntry(root, { Title: 'Expiry', URL: 'https://expiry.example' }, undefined, expires);
    const expected = { expires: expires ?? null, expired: expires != null && expires < Date.now() };
    expect(v.getEntry(id)).toMatchObject(expected);
    expect(v.mutationVersion).toBe(version + 1);
    expect(v.lifecycleGeneration).toBe(session);
    expect(v.dirty).toBe(true);

    const reopened = new Vault(); await reopened.open(await v.serialize(), 'correct horse', null);
    expect(reopened.getEntry(id)).toMatchObject(expected);
    const raw = reopened['db']!.getDefaultGroup().entries.find(e => e.uuid.id === id)!;
    expect(raw.times.expires).toBe(expires != null);
    if (expires != null) {
      expect(raw.times.expiryTime?.getTime()).toBe(expires);
      vi.setSystemTime(expires - 1);
      expect(reopened.getEntry(id)?.expired).toBe(false);
      vi.setSystemTime(expires + 1);
      expect(reopened.getEntry(id)?.expired).toBe(true);
      expect(reopened.getTree().entries.find(e => e.id === id)?.expired).toBe(true);
    }
  });

  test.each([false, true])('invalid dates cannot allocate an entry or change state (dirty=%s)', async dirty => {
    const v = new Vault(); await v.open(fixture(), 'correct horse', null);
    const root = v.getTree().groupId;
    if (dirty) v.createEntry(root, { Title: 'Existing unsaved entry' });
    const tree = v.getTree(); const version = v.mutationVersion; const session = v.lifecycleGeneration;
    const allocate = vi.spyOn(v['db']!, 'createEntry');
    for (const expires of [NaN, Infinity, -Infinity, 8_640_000_000_000_001, -8_640_000_000_000_001]) {
      expect(() => v.createEntry(root, { Title: 'Must not exist' }, undefined, expires)).toThrow('invalid expiry');
      expect(allocate).not.toHaveBeenCalled();
      expect(v.getTree()).toEqual(tree);
      expect(v.mutationVersion).toBe(version);
      expect(v.lifecycleGeneration).toBe(session);
      expect(v.dirty).toBe(dirty);
    }
  });

  test('expiry coexists with TOTP, custom and card fields after reopening', async () => {
    const v = new Vault(); await v.open(fixture(), 'correct horse', null);
    const config = { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1' as const, digits: 6, period: 30, issuer: 'Travel', account: 'holder' };
    const expires = Date.UTC(2032, 6, 20, 12, 34, 56);
    const version = v.mutationVersion;
    const id = v.createEntry(v.getTree().groupId, {
      Title: 'Travel card', UserName: '4111111111111111', Password: '123',
      [CARD_FLAG_KEY]: '1', 'Cardholder Name': 'Test Holder', Reference: 'keep-me',
    }, config, expires);
    expect(v.mutationVersion).toBe(version + 1);
    const reopened = new Vault(); await reopened.open(await v.serialize(), 'correct horse', null);
    expect(reopened.getEntry(id)).toMatchObject({
      title: 'Travel card', username: '4111111111111111', password: '123',
      expires, expired: false, isCard: true, hasTotp: true,
      fields: expect.arrayContaining([
        { key: 'Cardholder Name', value: 'Test Holder', protected: false },
        { key: 'Reference', value: 'keep-me', protected: false },
      ]),
    });
    expect(reopened.getTotpConfig(id)).toEqual(config);
    expect(reopened.cardSummariesForUrl('https://shop.example')).toContainEqual(expect.objectContaining({ id }));
    const raw = reopened['db']!.getDefaultGroup().entries.find(e => e.uuid.id === id)!;
    expect(raw.fields.get(OTP_FIELD_KEY)).toBeInstanceOf(kdbxweb.ProtectedValue);
    expect(raw.fields.get('Password')).toBeInstanceOf(kdbxweb.ProtectedValue);
  });
});

test('concurrent serialize calls each produce a file that reopens', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const outputs = await Promise.all([v.serialize(), v.serialize(), v.serialize()]);
  for (const bytes of outputs) {
    const db = await kdbxweb.Kdbx.load(bytes, new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString('correct horse')));
    expect(db.meta.name).toBe('QuickKee Test');
  }
});

test('a serialize queued behind another fails if the session ends before it runs', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const first = v.serialize();
  const second = v.serialize();
  v.lock();
  await first.catch(() => undefined); // the in-flight save may finish or fail; it must not hang
  await expect(second).rejects.toThrow(/staleSession|locked/);
});

test('getTree emits exactly the summary shape across entry kinds', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const db = v['db']!;
  const create = (title: string) => {
    const e = db.createEntry(db.getDefaultGroup());
    e.fields.set('Title', title);
    return e;
  };
  const login = create('Login');
  login.fields.set('UserName', 'alice');
  login.fields.set('URL', 'https://example.com');
  login.fields.set('Password', kdbxweb.ProtectedValue.fromString('pw'));
  login.fields.set('Secret', kdbxweb.ProtectedValue.fromString('custom'));
  const expired = create('Expired');
  expired.times.expires = true; expired.times.expiryTime = new Date(0);
  const card = create('Card');
  card.fields.set(CARD_FLAG_KEY, '1');
  const totp = create('Totp');
  totp.fields.set(OTP_FIELD_KEY, kdbxweb.ProtectedValue.fromString('otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&period=45'));
  const attached = create('Attached');
  attached.binaries.set('a.txt', await db.createBinary(new Uint8Array([1]).buffer));

  const tree = v.getTree();

  const plain = {
    username: '', url: '', expired: false, isCard: false, hasTotp: false, totpPeriod: null, hasAttachments: false,
  };
  // The fixture's default group already holds an entry; compare only the ones added here.
  const added = [login, expired, card, totp, attached].map(e => e.uuid.id);
  expect(tree.entries.filter(e => added.includes(e.id))).toEqual([
    { ...plain, id: login.uuid.id, title: 'Login', username: 'alice', url: 'https://example.com' },
    { ...plain, id: expired.uuid.id, title: 'Expired', expired: true },
    { ...plain, id: card.uuid.id, title: 'Card', isCard: true },
    { ...plain, id: totp.uuid.id, title: 'Totp', hasTotp: true, totpPeriod: 45 },
    { ...plain, id: attached.uuid.id, title: 'Attached', hasAttachments: true },
  ]);
  const sites = tree.children.find(c => c.name === 'Sites')!;
  expect(sites.entries.map(e => e.title)).toEqual(['GitHub']);
  for (const entry of [...tree.entries, ...sites.entries]) {
    expect(Object.keys(entry).sort()).toEqual([
      'expired', 'hasAttachments', 'hasTotp', 'id', 'isCard', 'title', 'totpPeriod', 'url', 'username',
    ]);
  }
});

test('getTree never decrypts passwords or custom protected fields', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const db = v['db']!;
  const e = db.createEntry(db.getDefaultGroup());
  e.fields.set('Title', 'Probe');
  e.fields.set('Password', kdbxweb.ProtectedValue.fromString('pw-sentinel-123'));
  e.fields.set('Secret', kdbxweb.ProtectedValue.fromString('custom-sentinel-456'));
  const seen: string[] = [];
  const original = kdbxweb.ProtectedValue.prototype.getText;
  const spy = vi.spyOn(kdbxweb.ProtectedValue.prototype, 'getText').mockImplementation(function (this: kdbxweb.ProtectedValue) {
    const text = original.call(this); seen.push(text); return text;
  });
  try { v.getTree(); } finally { spy.mockRestore(); }
  expect(seen).not.toContain('pw-sentinel-123');
  expect(seen).not.toContain('custom-sentinel-456');
  expect(seen).not.toContain('s3cr3t'); // fixture password
});

test('a card stays valid through its expiry month while a login expires at the stored time', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const now = new Date();
  const startOfThisMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  const root = v.getTree().groupId;
  const create = (fields: Record<string, string>, expires: number) =>
    v.getEntry(v.createEntry(root, { Title: 'Expiry', ...fields }, undefined, expires))!.expired;
  expect(create({ [CARD_FLAG_KEY]: '1' }, startOfThisMonth)).toBe(false);
  expect(create({}, startOfThisMonth)).toBe(true);
  expect(create({ [CARD_FLAG_KEY]: '1' }, startOfThisMonth - 1)).toBe(true);
});

test('canonical card expiry survives a KDBX round trip and matches native timestamp expiry', async () => {
  const v = new Vault(); await v.open(fixture(), 'correct horse', null);
  const expiry = Date.parse('2027-01-31T23:59:59Z');
  const id = v.createEntry(v.getTree().groupId, { Title: 'UTC card', [CARD_FLAG_KEY]: '1' }, undefined, expiry);
  const reopened = new Vault(); await reopened.open(await v.serialize(), 'correct horse', null);
  vi.useFakeTimers();
  try {
    vi.setSystemTime(expiry - 1);
    expect(reopened.getEntry(id)).toMatchObject({ expires: expiry, expired: false, isCard: true });
    vi.setSystemTime(expiry + 1);
    expect(reopened.getEntry(id)).toMatchObject({ expires: expiry, expired: true, isCard: true });
  } finally { vi.useRealTimers(); }
});
