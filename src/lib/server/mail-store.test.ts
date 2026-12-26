import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import type { EmailRow } from '$lib/types';
import { buildThreadParticipants } from './thread-participants';
import { createTestDb, insertTestUser, type Sqlite } from './test-db';
import {
	countUnclassifiedInbound,
	emptyTrash,
	getMailboxCounts,
	getMailboxCursor,
	listForwardThreadMessages,
	listMailbox,
	listUnclassifiedInbound,
	markAllRead,
	setEmailFlags,
	UNCLASSIFIED_INBOUND_WHERE
} from './mail-store';

describe('thread participants', () => {
	test('supplies a real inbound display name', () => {
		assert.deepEqual(
			buildThreadParticipants([
				{
					direction: 'inbound',
					from_addr: 'jane@example.com',
					from_name: 'Jane Smith',
					to_addr: 'me@example.com'
				}
			]),
			[{ label: 'Jane Smith', address: 'jane@example.com', self: false }]
		);
	});

	test('supplies recipients for sent-only and draft threads', () => {
		assert.deepEqual(
			buildThreadParticipants([
				{
					direction: 'outbound',
					from_addr: 'Me <me@example.com>',
					from_name: 'Me',
					to_addr: 'Jane Smith <jane@example.com>, sam@example.com'
				}
			]),
			[
				{ label: 'me', address: 'me@example.com', self: true },
				{ label: 'Jane Smith', address: 'jane@example.com', self: false },
				{ label: 'sam@example.com', address: 'sam@example.com', self: false }
			]
		);
	});

	test('enriches an address-only participant when a later message supplies a name', () => {
		assert.deepEqual(
			buildThreadParticipants([
				{
					direction: 'outbound',
					from_addr: 'me@example.com',
					from_name: 'Me',
					to_addr: 'jane@example.com'
				},
				{
					direction: 'inbound',
					from_addr: 'jane@example.com',
					from_name: 'Jane Smith',
					to_addr: 'me@example.com'
				}
			]),
			[
				{ label: 'me', address: 'me@example.com', self: true },
				{ label: 'Jane Smith', address: 'jane@example.com', self: false }
			]
		);
	});

	test('collapses multiple sending identities into one self participant', () => {
		assert.deepEqual(
			buildThreadParticipants([
				{
					direction: 'outbound',
					from_addr: 'first@example.com',
					from_name: 'First Mailbox',
					to_addr: 'jane@example.com'
				},
				{
					direction: 'outbound',
					from_addr: 'second@example.com',
					from_name: 'Second Mailbox',
					to_addr: 'jane@example.com'
				}
			]),
			[
				{ label: 'me', address: 'first@example.com', self: true },
				{ label: 'jane@example.com', address: 'jane@example.com', self: false }
			]
		);
	});
});

test('forward-thread lookup rejects cross-user messages and returns the owned thread oldest first', async () => {
	const rows = [
		{ id: 'newer', user_id: 'user-1', thread_id: 'thread-1', created_at: '2026-02-02' },
		{ id: 'other-user', user_id: 'user-2', thread_id: 'thread-1', created_at: '2026-01-01' },
		{ id: 'older', user_id: 'user-1', thread_id: 'thread-1', created_at: '2026-02-01' },
		{
			id: 'trashed',
			user_id: 'user-1',
			thread_id: 'thread-1',
			created_at: '2026-02-03',
			deleted_at: '2026-02-04'
		},
		{ id: 'other-thread', user_id: 'user-1', thread_id: 'thread-2', created_at: '2026-01-01' }
	] as EmailRow[];
	const db = {
		prepare(sql: string) {
			assert.match(sql, /user_id = \?/);
			assert.match(sql, /COALESCE\(thread_id, id\) = \?/);
			assert.match(sql, /deleted_at IS NULL/);
			return {
				bind(userId: string, threadId: string) {
					return {
						async all() {
							return {
								results: rows
									.filter(
										(row) =>
											row.user_id === userId &&
											(row.thread_id ?? row.id) === threadId &&
											!row.deleted_at
									)
									.sort((a, b) => a.created_at.localeCompare(b.created_at))
							};
						}
					};
				}
			};
		}
	} as unknown as D1Database;

	assert.deepEqual(
		(await listForwardThreadMessages(db, 'user-1', 'thread-1')).map((row) => row.id),
		['older', 'newer']
	);
	assert.deepEqual(await listForwardThreadMessages(db, 'user-3', 'thread-1'), []);
});

test('mailbox cursor reads one users row, not the mailbox', async () => {
	const queries: { sql: string; binds: unknown[] }[] = [];
	const db = {
		prepare(sql: string) {
			return {
				bind(...binds: unknown[]) {
					queries.push({ sql, binds });
					return {
						async first() {
							return { mailbox_epoch: 7 };
						}
					};
				}
			};
		}
	} as unknown as D1Database;

	assert.equal(await getMailboxCursor(db, 'user-1'), '7');
	assert.equal(queries.length, 1);
	assert.match(queries[0].sql, /FROM users WHERE id = \?/);
	assert.doesNotMatch(queries[0].sql, /emails/);
	assert.deepEqual(queries[0].binds, ['user-1']);
});

test('sidebar counts distinct conversations per tab, folder, user and domain', async () => {
	const { db, sqlite } = createTestDb();
	insertTestUser(sqlite);
	insertTestUser(sqlite, 'user-2');
	sqlite.exec(`
		INSERT INTO domains (id, name) VALUES ('d1', 'one.test'), ('d2', 'two.test');
		INSERT INTO emails (
			id, thread_id, user_id, domain_id, direction, from_addr, to_addr, subject,
			category, is_read, is_starred, spam_at, archived_at, deleted_at, status
		) VALUES
			('m1', 't', 'user-1', 'd1', 'inbound', 'a', 'b', 'x', 'primary', 1, 1, NULL, NULL, NULL, NULL),
			('m2', 't', 'user-1', 'd1', 'inbound', 'a', 'b', 'x', 'primary', 1, 1, NULL, NULL, NULL, NULL),
			('m3', 't', 'user-1', 'd1', 'inbound', 'a', 'b', 'x', 'social', 0, 0, NULL, NULL, NULL, NULL),
			('m4', 't', 'user-1', 'd1', 'outbound', 'b', 'a', 'x', 'primary', 1, 0, NULL, 'now', NULL, 'sent'),
			('m5', NULL, 'user-1', 'd1', 'inbound', 'a', 'b', 'x', 'primary', 0, 0, NULL, NULL, NULL, NULL),
			('m6', NULL, 'user-1', 'd1', 'inbound', 'a', 'b', 'x', 'social', 0, 1, 'now', NULL, NULL, NULL),
			('m7', NULL, 'user-1', 'd1', 'inbound', 'a', 'b', 'x', 'updates', 0, 0, 'now', NULL, 'now', NULL),
			('m8', NULL, 'user-1', 'd1', 'outbound', 'b', 'a', 'x', 'primary', 1, 1, NULL, NULL, NULL, 'draft'),
			('m9', NULL, 'user-1', 'd2', 'inbound', 'a', 'b', 'x', 'updates', 0, 0, NULL, NULL, NULL, NULL),
			('m10', NULL, 'user-2', 'd1', 'inbound', 'a', 'b', 'x', 'primary', 0, 0, NULL, NULL, NULL, NULL);
	`);

	assert.deepEqual(await getMailboxCounts(db, 'user-1', 'd1'), {
		inbox: 2, inbox_unread: 2,
		primary: 2, primary_unread: 1,
		social: 1, social_unread: 1,
		promotions: 0, promotions_unread: 0,
		updates: 0, updates_unread: 0,
		forums: 0, forums_unread: 0,
		archive: 1, starred: 1, drafts: 1, sent: 1, trash: 1, spam: 1
	});
	const combined = await getMailboxCounts(db, 'user-1');
	assert.equal(combined.inbox, 3);
	assert.equal(combined.updates_unread, 1);
});

test('unclassified inbound mail is live inbound with no category or spam source', async () => {
	let countSql = '';
	let listSql = '';
	const binds: unknown[][] = [];
	const db = {
		prepare(query: string) {
			if (query.includes('COUNT(*)')) {
				countSql = query;
				return {
					bind(...values: unknown[]) {
						binds.push(values);
						return {
							async first() {
								return { n: 3 };
							}
						};
					}
				};
			}
			listSql = query;
			return {
				bind(...values: unknown[]) {
					binds.push(values);
					return {
						async all() {
							return { results: [] };
						}
					};
				}
			};
		}
	} as unknown as D1Database;

	assert.equal(await countUnclassifiedInbound(db, 'user-1'), 3);
	await listUnclassifiedInbound(db, 'user-1', {
		after: { createdAt: '2026-01-01 00:00:00', id: 'msg-1' },
		limit: 1
	});
	assert.match(countSql, /COUNT\(\*\)/);
	assert.match(countSql, /category_source IS NULL/);
	assert.match(countSql, /spam_source IS NULL/);
	assert.match(countSql, /direction = 'inbound'/);
	assert.match(listSql, /created_at > \? OR \(created_at = \? AND id > \?\)/);
	assert.match(listSql, /LIMIT \?/);
	assert.match(UNCLASSIFIED_INBOUND_WHERE, /status <> 'draft'/);
	assert.deepEqual(binds, [
		['user-1'],
		['user-1', '2026-01-01 00:00:00', '2026-01-01 00:00:00', 'msg-1', 1]
	]);
});

test('markAllRead scopes to a label without rewriting the rest of the mailbox', async () => {
	let sql = '';
	let binds: unknown[] = [];
	const db = {
		prepare(query: string) {
			sql = query;
			return {
				bind(...values: unknown[]) {
					binds = values;
					return {
						async run() {
							return { meta: { changes: 2 } };
						}
					};
				}
			};
		}
	} as unknown as D1Database;

	assert.equal(await markAllRead(db, 'user-1', 'domain-1', 'primary', 'label-9'), 2);
	assert.match(sql, /EXISTS \(SELECT 1 FROM email_labels el WHERE el.email_id = emails.id AND el.label_id = \?\)/);
	assert.doesNotMatch(sql, /direction = 'inbound'/);
	assert.doesNotMatch(sql, /category = \?/);
	assert.deepEqual(binds, ['user-1', 'label-9', 'domain-1']);
});

describe('archive from the bin', () => {
	function setup() {
		const { db, sqlite } = createTestDb();
		insertTestUser(sqlite, 'user-1');
		insertTestUser(sqlite, 'user-2');
		const insert = sqlite.query(
			`INSERT INTO emails (
				id, user_id, direction, from_addr, to_addr, subject, thread_id,
				is_starred, deleted_at, archived_at, spam_at, spam_source
			) VALUES (?, ?, 'inbound', 'sam@other.test', 'ada@example.com', ?, ?, ?, ?, ?, ?, ?)`
		);
		const add = (
			id: string,
			userId: string,
			flags: { starred?: boolean; deletedAt?: string | null; spamAt?: string | null; spamSource?: string | null } = {}
		) =>
			insert.run(
				id,
				userId,
				id,
				id,
				flags.starred ? 1 : 0,
				flags.deletedAt ?? null,
				null,
				flags.spamAt ?? null,
				flags.spamSource ?? null
			);
		return { db, sqlite, add };
	}

	async function idsIn(db: D1Database, userId: string, view: 'inbox' | 'archive' | 'trash' | 'spam') {
		const page = await listMailbox(db, userId, { view });
		return page.threads.map((thread) => thread.thread_id).sort();
	}

	function flags(sqlite: Sqlite, id: string) {
		return sqlite
			.query(
				`SELECT deleted_at, archived_at, spam_at, spam_source, is_starred
				 FROM emails WHERE id = ?`
			)
			.all(id)[0] as {
			deleted_at: string | null;
			archived_at: string | null;
			spam_at: string | null;
			spam_source: string | null;
			is_starred: number;
		};
	}

	test('moves a binned conversation into Archive, including one that was spam', async () => {
		const { db, sqlite, add } = setup();
		add('binned', 'user-1', { starred: true, deletedAt: '2026-02-01 00:00:00' });
		add('spam-binned', 'user-1', {
			deletedAt: '2026-02-02 00:00:00',
			spamAt: '2026-02-02 00:00:00',
			spamSource: 'user'
		});
		add('stays', 'user-1', { deletedAt: '2026-02-03 00:00:00' });
		add('inbox', 'user-1');
		add('other', 'user-2', { deletedAt: '2026-02-04 00:00:00' });

		const changed = await setEmailFlags(db, 'user-1', ['binned', 'spam-binned'], { archived: true });

		assert.equal(changed, 2);
		assert.deepEqual(await idsIn(db, 'user-1', 'trash'), ['stays']);
		assert.deepEqual(await idsIn(db, 'user-1', 'archive'), ['binned', 'spam-binned']);
		assert.deepEqual(await idsIn(db, 'user-1', 'inbox'), ['inbox']);
		assert.deepEqual(await idsIn(db, 'user-1', 'spam'), []);
		assert.deepEqual(await idsIn(db, 'user-2', 'trash'), ['other']);

		const binned = flags(sqlite, 'binned');
		assert.equal(binned.deleted_at, null);
		assert.ok(binned.archived_at);
		assert.equal(binned.spam_at, null);
		assert.equal(binned.is_starred, 1);
		const spamBinned = flags(sqlite, 'spam-binned');
		assert.equal(spamBinned.deleted_at, null);
		assert.equal(spamBinned.spam_at, null);
		assert.equal(spamBinned.spam_source, null);
		assert.ok(spamBinned.archived_at);

		const counts = await getMailboxCounts(db, 'user-1');
		assert.equal(counts.trash, 1);
		assert.equal(counts.archive, 2);
		assert.equal(counts.inbox, 1);
		assert.equal(counts.spam, 0);
		assert.equal(counts.starred, 1);
	});

	test('still archives inbox mail, and does not pull other bin mail out', async () => {
		const { db, add } = setup();
		add('inbox', 'user-1');
		add('binned', 'user-1', { deletedAt: '2026-02-01 00:00:00' });

		await setEmailFlags(db, 'user-1', ['inbox'], { archived: true });

		assert.deepEqual(await idsIn(db, 'user-1', 'archive'), ['inbox']);
		assert.deepEqual(await idsIn(db, 'user-1', 'inbox'), []);
		assert.deepEqual(await idsIn(db, 'user-1', 'trash'), ['binned']);
	});

	test('unarchive leaves binned mail in the bin', async () => {
		const { db, sqlite, add } = setup();
		add('binned', 'user-1', { deletedAt: '2026-02-01 00:00:00' });
		sqlite.query(`UPDATE emails SET archived_at = '2026-02-01 00:00:00' WHERE id = 'binned'`).run();

		await setEmailFlags(db, 'user-1', ['binned'], { archived: false });

		assert.deepEqual(await idsIn(db, 'user-1', 'trash'), ['binned']);
		assert.deepEqual(await idsIn(db, 'user-1', 'archive'), []);
		assert.equal(flags(sqlite, 'binned').archived_at, null);
		assert.equal(flags(sqlite, 'binned').deleted_at, '2026-02-01 00:00:00');
	});

	test('an explicit trash or spam flag in the same update still wins', async () => {
		const { db, add } = setup();
		add('to-trash', 'user-1');
		add('to-spam', 'user-1');

		await setEmailFlags(db, 'user-1', ['to-trash'], { archived: true, trashed: true });
		await setEmailFlags(db, 'user-1', ['to-spam'], { archived: true, spam: true });

		assert.deepEqual(await idsIn(db, 'user-1', 'trash'), ['to-trash']);
		assert.deepEqual(await idsIn(db, 'user-1', 'spam'), ['to-spam']);
		assert.deepEqual(await idsIn(db, 'user-1', 'archive'), []);
	});
});

describe('emptyTrash', () => {
	function setup() {
		const { db, sqlite } = createTestDb();
		insertTestUser(sqlite, 'user-1');
		insertTestUser(sqlite, 'user-2');
		sqlite
			.query(
				`INSERT INTO domains (id, name) VALUES ('dom-1', 'one.example'), ('dom-2', 'two.example')`
			)
			.run();
		const insert = sqlite.query(
			`INSERT INTO emails (
				id, user_id, domain_id, direction, from_addr, to_addr, subject, thread_id,
				deleted_at, archived_at, spam_at
			) VALUES (?, ?, ?, 'inbound', 'sam@other.test', 'ada@example.com', ?, ?, ?, ?, ?)`
		);
		const add = (
			id: string,
			userId: string,
			opts: {
				domainId?: string | null;
				deletedAt?: string | null;
				archivedAt?: string | null;
				spamAt?: string | null;
			} = {}
		) =>
			insert.run(
				id,
				userId,
				opts.domainId ?? null,
				id,
				id,
				opts.deletedAt ?? null,
				opts.archivedAt ?? null,
				opts.spamAt ?? null
			);
		return { db, sqlite, add };
	}

	test('permanently deletes all trashed mail and attachments for the user only', async () => {
		const { db, sqlite, add } = setup();
		add('trash-1', 'user-1', { domainId: 'dom-1', deletedAt: '2026-02-01 00:00:00' });
		add('trash-2', 'user-1', { domainId: 'dom-2', deletedAt: '2026-02-02 00:00:00' });
		add('inbox-1', 'user-1', { domainId: 'dom-1' });
		add('spam-1', 'user-1', { domainId: 'dom-1', spamAt: '2026-02-02 00:00:00' });
		add('other-trash', 'user-2', { deletedAt: '2026-02-03 00:00:00' });

		sqlite
			.query(
				`INSERT INTO email_attachments (id, email_id, filename, content_type, size_bytes, content_base64, storage_key)
				 VALUES ('att-1', 'trash-1', 'note.txt', 'text/plain', 5, '', 'r2/trash-1/note.txt')`
			)
			.run();

		const deletedKeys: string[] = [];
		const bucket = {
			delete: async (key: string) => {
				deletedKeys.push(key);
			}
		} as unknown as R2Bucket;

		const removed = await emptyTrash(db, bucket, 'user-1');

		assert.equal(removed, 2);
		assert.deepEqual(deletedKeys, ['r2/trash-1/note.txt']);
		assert.equal((await getMailboxCounts(db, 'user-1')).trash, 0);
		assert.equal((await getMailboxCounts(db, 'user-1')).inbox, 1);
		assert.equal((await getMailboxCounts(db, 'user-1')).spam, 1);
		assert.equal((await getMailboxCounts(db, 'user-2')).trash, 1);
		assert.equal(
			(sqlite.query('SELECT COUNT(*) AS n FROM email_attachments').all()[0] as { n: number }).n,
			0
		);
	});

	test('scopes emptying trash to the active domain when domainId is provided', async () => {
		const { db, add } = setup();
		add('trash-dom-1', 'user-1', { domainId: 'dom-1', deletedAt: '2026-02-01 00:00:00' });
		add('trash-dom-2', 'user-1', { domainId: 'dom-2', deletedAt: '2026-02-02 00:00:00' });

		const removed = await emptyTrash(db, undefined, 'user-1', 'dom-1');

		assert.equal(removed, 1);
		assert.equal((await getMailboxCounts(db, 'user-1', 'dom-1')).trash, 0);
		assert.equal((await getMailboxCounts(db, 'user-1', 'dom-2')).trash, 1);
	});

	test('returns 0 when trash is already empty', async () => {
		const { db, add } = setup();
		add('inbox-1', 'user-1', { domainId: 'dom-1' });

		assert.equal(await emptyTrash(db, undefined, 'user-1'), 0);
	});
});
