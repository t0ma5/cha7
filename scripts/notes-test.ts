// Unit test for Notes (docs/plans/notes.md): tags.ts, notes.ts, zip.ts,
// notesexport.ts, notesimport.ts and the new sync payloads.
// Run: node scripts/notes-test.ts

import { tagsOf, tagParts, tagQuery, tagFromLabel, hasTag, TAG_MAX } from '../web/src/lib/tags.ts';
import { noteTitle, notePreview, noteCard, mergeAlbums, sortCards, tagCounts, isLongNote, noteCaption, type NoteCard } from '../web/src/lib/notes.ts';
import { zipStore, crc32 } from '../web/src/lib/zip.ts';
import { readZip } from '../web/src/lib/importer.ts';
import { frontMatter, noteMarkdown, fileBase, freeName } from '../web/src/lib/notesexport.ts';
import { parseFrontMatter, parseMarkdownNote, parseKeepNote, isKeepNote } from '../web/src/lib/notesimport.ts';
import { searchHit, type Message } from '../web/src/lib/db.ts';
import { MAX_CAPTION_BYTES, MAX_NOTE_BYTES, MAX_TEXT_BYTES, decodePayload, encodePayload, utf8, type Payload } from '../shared/src/index.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ---------- tags ----------
check('a tag', same(tagsOf('trip #plans soon'), ['plans']));
check('case-insensitive, each once, in order', same(tagsOf('#Plans #work #PLANS'), ['plans', 'work']));
check('a heading is no tag', same(tagsOf('# Title\n## Sub'), []));
check('#1 and C# are no tags', same(tagsOf('issue #1 in C# code'), []));
check('a # inside a link is no tag', same(tagsOf('see https://a.example/page#top'), []));
check('inline code holds no tag', same(tagsOf('run `git log #x` now'), []));
check('a code block holds no tag', same(tagsOf('```\n#nope\n```'), []));
check('a tag at the start of a line, in a list, in a quote', same(tagsOf('#a\n- item #b\n> quote #c'), ['a', 'b', 'c']));
check('other scripts: Turkish, Finnish, Cyrillic, CJK', same(tagsOf('#İşler #häämatka #планы #東京'), ['i̇şler', 'häämatka', 'планы', '東京']));
check('a trailing hyphen is not part of the tag', same(tagsOf('#plans- yes'), ['plans']));
check('underscore and digits inside', same(tagsOf('#q4_2026'), ['q4_2026']));
check(`at most ${TAG_MAX} characters: a longer word is no tag`, same(tagsOf('#' + 'a'.repeat(TAG_MAX)), ['a'.repeat(TAG_MAX)]) && same(tagsOf('#' + 'a'.repeat(TAG_MAX + 1)), []));
check('a#b and &#39; are no tags', same(tagsOf('a#b &#39;'), []));
check('tagParts cuts text at tags', same(tagParts('go #now ok').map((p) => p.tag ?? p.text), ['go ', 'now', ' ok']));
check('hasTag', hasTag('x #Work', 'work') && !hasTag('work', 'work'));
check('tagQuery: one tag only', tagQuery(' #Plans ') === 'plans' && tagQuery('#a #b') === null && tagQuery('plans') === null && tagQuery('#1') === null);
check('tagFromLabel: Keep label to tag', tagFromLabel('Road trip!') === 'Road_trip' && tagFromLabel('2026') === '' && tagFromLabel('#done') === 'done');

// ---------- search ----------
const row = (text: string, extra: Partial<Message> = {}): Message => ({ peer: 'p', id: 'i'.repeat(22), out: true, kind: 'text', text, ts: 1, status: 'sent', ...extra } as Message);
check('search for #tag finds the tag', searchHit(row('meet #plans'), '#plans'));
check('search for #tag does not find the word alone', !searchHit(row('my plans'), '#plans'));
check('search for a word still finds it', searchHit(row('my plans'), 'plans'));
check('view-once and deleted rows are never found', !searchHit(row('x #plans', { once: {} as never }), '#plans') && !searchHit(row('x #plans', { deleted: true }), '#plans'));

// ---------- notes: titles, previews, cards ----------
check('title: first line, heading marks out', noteTitle('# Packing\nsocks') === 'Packing');
check('title: skips empty lines and formatting', noteTitle('\n\n**Big** idea') === 'Big idea');
check('title of an empty note is empty', noteTitle('') === '');
check('preview: what follows the title, one line', notePreview('Title\nline one\n\nline *two*') === 'line one line two');
check('preview: none when only a title', notePreview('Just a title') === '');
const card = noteCard(row('# Trip #travel\n- [x] a\n- [ ] b', { edited: 50, ts: 10 }))!;
check('card: title, tags, tasks, last change', card.title === 'Trip #travel' && same(card.tags, ['travel']) && card.tasks?.done === 1 && card.tasks.total === 2 && card.at === 50);
check('card: a photo without text is "Photo"', noteCard(row('', { kind: 'image', media: { kind: 'image' } as never }))!.title === 'Photo');
check('card: deleted rows are no cards', noteCard(row('x', { deleted: true })) === null);
check('card: a long note waiting for its text', noteCard(row('cap', { note: {} as never }))!.wait === true);
const c = (id: string, ts: number, extra: Partial<NoteCard> = {}): NoteCard => ({ id, ts, at: ts, title: 'Photo', preview: '', tags: [], ...extra });
const merged = mergeAlbums([c('a', 1, { al: 'X', tags: ['t1'] }), c('b', 2, { al: 'X', title: 'Beach', tags: ['t2'], at: 9 }), c('n', 3, { title: 'Other' })]);
check('album photos are one card: named by the caption, tags joined, newest change', merged.length === 2 && merged[0].n === 2 && merged[0].title === 'Beach' && same(merged[0].tags, ['t1', 't2']) && merged[0].at === 9);
check('sort: pinned first, then last changed', same(sortCards([c('a', 1), c('b', 5), c('p', 0)], 'p').map((x) => x.id), ['p', 'b', 'a']));
check('tag counts: most used first, then by name', same(tagCounts([{ tags: ['b', 'a'] }, { tags: ['b'] }]), [{ tag: 'b', n: 2 }, { tag: 'a', n: 1 }]));

// ---------- long notes ----------
const longText = '# Novel #draft #book\n' + 'word '.repeat(4000);
check('a long note is over 10 KB; a short one is not', isLongNote(longText) && !isLongNote('short'));
const cap = noteCaption(longText);
check('its caption: the title and the tags, within a caption', cap === 'Novel #draft #book\n#draft #book' || (cap.startsWith('Novel') && cap.includes('#draft') && cap.includes('#book')));
check('the caption fits', utf8(cap).length <= MAX_CAPTION_BYTES);
const manyTags = 'T\n' + Array.from({ length: 400 }, (_, i) => `#tag${String.fromCharCode(97 + (i % 26))}${i}`).join(' ') + ' ' + 'x'.repeat(MAX_TEXT_BYTES);
check('many tags: the caption stops before 2 KB', utf8(noteCaption(manyTags)).length <= MAX_CAPTION_BYTES);

// ---------- wire ----------
const blob = { id: 'b'.repeat(22), key: 'k'.repeat(43), nb: 'n'.repeat(22), n: 1, size: 50_000 };
const ME = 'm'.repeat(43);
const round = (p: Payload) => decodePayload(encodePayload(p));
check('sync edit carries its time', (round({ t: 'sync', op: 'edit', peer: ME, id: 'i'.repeat(22), text: 'x', at: 5 }) as { at?: number } | null)?.at === 5);
check('sync edit without a time is dropped', decodePayload(utf8(JSON.stringify({ t: 'sync', op: 'edit', peer: ME, id: 'i'.repeat(22), text: 'x' }))) === null);
check('sync note (archive) round trip', same(round({ t: 'sync', op: 'note', peer: ME, id: 'i'.repeat(22), arch: true, at: 7 }), { t: 'sync', op: 'note', peer: ME, id: 'i'.repeat(22), arch: true, at: 7 }));
check('a long note msg round trip', !!round({ t: 'sync', op: 'msg', peer: ME, msg: { id: 'i'.repeat(22), ts: 1, kind: 'text', text: 'cap', note: blob } }));
check('a "long" note of 10 KB or less is refused', round({ t: 'sync', op: 'msg', peer: ME, msg: { id: 'i'.repeat(22), ts: 1, kind: 'text', text: 'cap', note: { ...blob, size: MAX_TEXT_BYTES } } }) === null);
check('a long note over 1 MB is refused', round({ t: 'sync', op: 'msg', peer: ME, msg: { id: 'i'.repeat(22), ts: 1, kind: 'text', text: 'cap', note: { ...blob, size: MAX_NOTE_BYTES + 1 } } }) === null);
check('a long note with a caption over 2 KB is refused', round({ t: 'sync', op: 'msg', peer: ME, msg: { id: 'i'.repeat(22), ts: 1, kind: 'text', text: 'x'.repeat(MAX_CAPTION_BYTES + 1), note: blob } }) === null);

// ---------- zip ----------
{
  const files = [{ name: 'a.md', data: utf8('hello') }, { name: 'media/p.jpg', data: new Uint8Array([1, 2, 3, 255]) }];
  const z = zipStore(files);
  check('crc32 of "123456789" is cbf43926', crc32(utf8('123456789')) === 0xcbf43926);
  const entries = readZip(z);
  const got = await Promise.all(entries.map(async (e) => [e.name, [...(await e.read())]]));
  check('zip round trip: names and bytes', same(got, [['a.md', [...utf8('hello')]], ['media/p.jpg', [1, 2, 3, 255]]]));
}

// ---------- export ----------
check('front matter', frontMatter({ id: 'x'.repeat(22), date: 0, tags: ['a', 'b'], archived: true }) === `---\nid: ${'x'.repeat(22)}\ndate: 1970-01-01T00:00:00.000Z\ntags: [a, b]\npinned: false\narchived: true\n---\n`);
const md = noteMarkdown([row('# Plan #work\n- [ ] a', { id: 'y'.repeat(22), ts: 0 })], [null], true);
check('exported note: front matter, text as typed, checklist kept', md.includes('tags: [work]') && md.includes('pinned: true') && md.endsWith('# Plan #work\n- [ ] a\n'));
check('file names: cleaned and never twice', fileBase('a/b:c?') !== 'a/b:c?' && (() => {
  const used = new Set<string>();
  return freeName('x', 'md', used) !== freeName('x', 'md', used);
})());

// ---------- import ----------
const fm = parseFrontMatter('---\ntitle: Hi\ntags: [a, b]\n---\nbody');
check('front matter read', fm.body.trim() === 'body' && same(fm.meta.tags, ['a', 'b']) && fm.meta.title === 'Hi');
const n1 = parseMarkdownNote('folder/Shopping.md', '---\ntags:\n  - food\n---\nmilk\neggs');
check('markdown note: titled by its file name, front-matter tags become #tags', n1.text.startsWith('# Shopping') && tagsOf(n1.text).includes('food'));
const n2 = parseMarkdownNote('x.md', '# Own title\ntext');
check('markdown note: its own heading stays the title', n2.text.startsWith('# Own title') && !n2.text.includes('# x'));
const exported = noteMarkdown([row('Hello #t', { id: 'z'.repeat(22), ts: 1000 })], [null], false);
const back = parseMarkdownNote('Hello.md', exported);
check('a cha7 export reads back with its id and date', back.id === 'z'.repeat(22) && back.ts === 1000 && back.text.includes('Hello #t'));
const keep = { title: 'Groceries', listContent: [{ text: 'milk', isChecked: true }, { text: 'eggs', isChecked: false }], labels: [{ name: 'Home stuff' }], isTrashed: false, isArchived: true, createdTimestampUsec: 2_000_000, userEditedTimestampUsec: 5_000_000 };
check('Keep note recognised', isKeepNote(keep) && !isKeepNote({ foo: 1 }));
const k = parseKeepNote(keep)!;
check('Keep: title, checklist, label as tag, archived, dates', k.text.startsWith('# Groceries') && k.text.includes('- [x] milk') && k.text.includes('- [ ] eggs') && tagsOf(k.text).includes('home_stuff') && k.archived === true && k.ts === 2000 && k.edited === 5000);
check("Keep: a note in Keep's bin is skipped", parseKeepNote({ ...keep, isTrashed: true }) === null);

console.log(failures ? `\n${failures} failed.` : '\nAll notes checks passed.');
if (failures) process.exit(1);
