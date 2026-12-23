// Unit test for Notes (docs/plans/notes.md): tags.ts, notes.ts, zip.ts,
// notesexport.ts, notesimport.ts and the new sync payloads.
// Run: node scripts/notes-test.ts

import { tagsOf, tagParts, tagQuery, tagFromLabel, hasTag, TAG_MAX } from '../web/src/lib/tags.ts';
import { draftState, noteDraftKey, noteTitle, notePreview, noteCard, mergeAlbums, sortCards, tagCounts, isLongNote, noteCaption, passesFilter, shelfCards, onShelf, rowOnShelf, trashDue, trashDaysLeft, TRASH_DAYS, TRASH_MS, type NoteCard, type NoteFilter, type NotesShelf } from '../web/src/lib/notes.ts';
import { zipStore, crc32 } from '../web/src/lib/zip.ts';
import { readZip } from '../web/src/lib/importer.ts';
import { frontMatter, noteMarkdown, fileBase, freeName, groupNotes } from '../web/src/lib/notesexport.ts';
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

// ---------- list filters ----------
{
  const todo = noteCard(row('Shop\n- [ ] milk'))!;
  const photo = noteCard(row('Beach', { kind: 'image', media: { kind: 'image' } as never }))!;
  const file = noteCard(row('', { kind: 'file', media: { kind: 'file', fname: 'a.pdf' } as never }))!;
  const link = noteCard(row('Read later\nhttps://example.com/page'))!;
  const plain = noteCard(row('Just words, no list: [ ] and example dot com'))!;
  const coded = noteCard(row('`https://example.com` in code'))!;
  const all = [todo, photo, file, link, plain, coded];
  const pass = (f: NoteFilter | null) => all.filter((x) => passesFilter(x, f)).map((x) => x.title).join();
  check('filter: no filter passes every note', pass(null) === all.map((x) => x.title).join());
  check('filter: Checklists', pass('tasks') === 'Shop');
  check('filter: Photos & files', pass('media') === 'Beach,a.pdf');
  check('filter: Links (not a link shown as code)', pass('links') === 'Read later' && link.link === true && coded.link === undefined);
  const both = noteCard(row('Trip #travel\n- [x] book https://example.com'))!;
  check('filter: a note can pass several; the tag filter is apart (AND)', passesFilter(both, 'tasks') && passesFilter(both, 'links') && !passesFilter(both, 'media') && both.tags.includes('travel'));
  const album = mergeAlbums([c('a', 1, { al: 'X', kind: 'image' }), c('b', 2, { al: 'X', kind: 'image', title: 'See https://example.com', link: true })]);
  check('filter: an album passes Links by any of its captions', album.length === 1 && passesFilter(album[0], 'links') && passesFilter(album[0], 'media'));
}

// ---------- trash ----------
{
  const DAY = 24 * 3600_000;
  const now = 100 * DAY;
  const live = noteCard(row('live', { id: 'n1' }))!;
  const arch = noteCard(row('archived', { id: 'n2', arch: true }))!;
  const gone = noteCard(row('trashed #old', { id: 'n3', trash: true, trashAt: now - DAY }))!;
  const goneArch = noteCard(row('trashed, was archived', { id: 'n4', arch: true, trash: true, trashAt: now - 2 * DAY }))!;
  const cards = [live, arch, gone, goneArch];
  const ids = (s: NotesShelf) => shelfCards(cards, s).map((x) => x.id).join();
  check('trash: the card knows since when', gone.trash === now - DAY && live.trash === undefined);
  check('trash: a trashed note is not among the notes', ids('notes') === 'n1');
  check('trash: nor among the archived, even if it was archived', ids('arch') === 'n2');
  check('trash: the trash shows the trashed ones, archived or not', ids('trash') === 'n3,n4');
  check('trash: its tags are not counted with the notes', same(tagCounts(shelfCards(cards, 'notes')), []) && same(tagCounts(shelfCards(cards, 'trash')), [{ tag: 'old', n: 1 }]));
  check('trash: onShelf and rowOnShelf agree', onShelf(gone, 'trash') && !onShelf(gone, 'notes') && rowOnShelf(row('x', { trash: true }), 'trash') && !rowOnShelf(row('x', { trash: true, arch: true }), 'arch') && rowOnShelf(row('x', { arch: true }), 'arch') && rowOnShelf(row('x'), 'notes'));
  check('trash: never found by a search', !searchHit(row('secret plans', { trash: true }), 'plans') && !searchHit(row('x #plans', { trash: true }), '#plans') && searchHit(row('secret plans'), 'plans'));
  // An album: one photo trashed by itself leaves the album; all of them trashed are one card in the trash.
  const al = (id: string, ts: number, trash?: number) => c(id, ts, { al: 'X', kind: 'image', ...(trash ? { trash } : {}) });
  const part = [al('a', 1), al('b', 2, now - DAY), al('d', 3)];
  check('trash: a photo trashed out of an album', shelfCards(part, 'notes').length === 1 && shelfCards(part, 'notes')[0].n === 2 && shelfCards(part, 'trash').length === 1 && shelfCards(part, 'trash')[0].id === 'b');
  const whole = shelfCards([al('a', 1, now - 3 * DAY), al('b', 2, now - DAY)], 'trash');
  check('trash: a trashed album is one card, counted from its last photo', whole.length === 1 && whole[0].n === 2 && whole[0].trash === now - DAY && shelfCards([al('a', 1, 5), al('b', 2, 6)], 'notes').length === 0);
  // The 30 days.
  check('trash: 30 days', TRASH_DAYS === 30 && TRASH_MS === 30 * DAY);
  check('purge: not before 30 days', !trashDue({ trash: true, trashAt: now - TRASH_MS + 1 }, now));
  check('purge: at 30 days and after', trashDue({ trash: true, trashAt: now - TRASH_MS }, now) && trashDue({ trash: true, trashAt: now - 45 * DAY }, now));
  check('purge: never a note that is not in the trash (restored: the time stays, the flag is gone)', !trashDue({ trashAt: now - 90 * DAY }, now) && !trashDue({}, now));
  check('purge: a trash time in the future is not due', !trashDue({ trash: true, trashAt: now + DAY }, now));
  check('days left: 30 at once, 1 on the last day, 0 when due', trashDaysLeft(now, now) === 30 && trashDaysLeft(now - TRASH_MS + 1000, now) === 1 && trashDaysLeft(now - 29 * DAY, now) === 1 && trashDaysLeft(now - TRASH_MS, now) === 0 && trashDaysLeft(now - 40 * DAY, now) === 0);
}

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
check('sync note (trash) round trip', same(round({ t: 'sync', op: 'note', peer: ME, id: 'i'.repeat(22), trash: true, at: 7 }), { t: 'sync', op: 'note', peer: ME, id: 'i'.repeat(22), trash: true, at: 7 }) && same(round({ t: 'sync', op: 'note', peer: ME, id: 'i'.repeat(22), trash: false, at: 8 }), { t: 'sync', op: 'note', peer: ME, id: 'i'.repeat(22), trash: false, at: 8 }));
check('sync note: archive and trash in one, or neither, is dropped', round({ t: 'sync', op: 'note', peer: ME, id: 'i'.repeat(22), arch: true, trash: true, at: 7 }) === null && round({ t: 'sync', op: 'note', peer: ME, id: 'i'.repeat(22), at: 7 }) === null);
check('sync note (trash) without a time, or not a yes/no, is dropped', decodePayload(utf8(JSON.stringify({ t: 'sync', op: 'note', peer: ME, id: 'i'.repeat(22), trash: true }))) === null && decodePayload(utf8(JSON.stringify({ t: 'sync', op: 'note', peer: ME, id: 'i'.repeat(22), trash: 1, at: 7 }))) === null);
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
{
  // Pictures linked in a file: taken out when they are among the picked files, in every way they are written.
  const pic = (s: string) => parseMarkdownNote('n.md', s, (l) => l !== 'missing.png');
  const p1 = pic('# T\n![a](x.png) and ![b]( <dir/y.jpg> "title" ) and ![[z.webp|200]] and ![[w.png]]\n![c](missing.png) ![d](https://a.example/p.png) ![e](x.png');
  check('linked pictures are taken out, the rest stays', same(p1.links, ['x.png', 'dir/y.jpg', 'z.webp', 'w.png']) && p1.text === '# T\n and  and  and \n![c](missing.png) ![d](https://a.example/p.png) ![e](x.png');
  check('an alt text with a bracket, a link in <>, an encoded name', same(pic('![a[b](x.png)![](<y.png>)![](a%20b.png)').links, ['x.png', 'y.png', 'a b.png']));
  // A file of many unfinished pictures is read in step with its length (bound far above the few ms it takes).
  const quick = (name: string, input: string) => {
    const t = performance.now();
    const r = parseMarkdownNote('n.md', input, () => true);
    const ms = performance.now() - t;
    check(`quick: ${name} (${ms.toFixed(0)} ms)`, ms < 1500 && r.links.length === 0);
  };
  quick('many ![', '!['.repeat(50_000));
  quick('many ![[', '![['.repeat(40_000));
  quick('many ![](', '![]('.repeat(30_000) + ' '.repeat(30_000));
  quick('many ![[a|', '![[a|'.repeat(30_000));
  const t0 = performance.now();
  const fmSlow = parseFrontMatter(`---\ntitle:${' '.repeat(60_000)}x\u2028y\n-${' '.repeat(60_000)}x\u2028y\n---\nbody`);
  check('quick: front matter lines of many spaces', performance.now() - t0 < 1500 && fmSlow.body === 'body');
  const kept = parseKeepNote({ title: 'L', listContent: [{ text: `a${' '.repeat(60_000)}b \n c`, isChecked: false }], createdTimestampUsec: 1 });
  check('quick: a Keep list item of many spaces, its line break one space', !!kept && kept.text.endsWith('b c') && performance.now() - t0 < 3000);
}
{
  // A note's draft (text typed on its page, not saved yet), against the note as it is saved now.
  const d = (text: string, base: string) => ({ text, base, at: 1 });
  check('draft: none kept, or nothing in it that is not saved', draftState(undefined, 'a') === 'none' && draftState(null, null) === 'none' && draftState(d('a ', 'x'), 'a') === 'none' && draftState(d('  ', ''), null) === 'none');
  check('draft: a new note goes on where it stopped', draftState(d('typed', ''), null) === 'resume');
  check('draft: the note is as it was when the typing started: goes on', draftState(d('a b', 'a'), 'a') === 'resume' && draftState(d('', 'a'), 'a\n') === 'resume');
  check('draft: the note was saved since: asked, never put in its place', draftState(d('a b', 'a'), 'a c') === 'changed' && draftState(d('mine', ''), 'theirs') === 'changed');
  check('draft: something that is no draft is none', draftState({ text: 1, base: 'a' } as never, 'a') === 'none' && draftState({} as never, null) === 'none');
  check('draft: one key per note, one for the new note', noteDraftKey('abc') === 'noteDraft:abc' && noteDraftKey(null) === 'noteDraft:new');
}
const keep = { title: 'Groceries', listContent: [{ text: 'milk', isChecked: true }, { text: 'eggs', isChecked: false }], labels: [{ name: 'Home stuff' }], isTrashed: false, isArchived: true, createdTimestampUsec: 2_000_000, userEditedTimestampUsec: 5_000_000 };
check('Keep note recognised', isKeepNote(keep) && !isKeepNote({ foo: 1 }));
const k = parseKeepNote(keep)!;
check('Keep: title, checklist, label as tag, archived, dates', k.text.startsWith('# Groceries') && k.text.includes('- [x] milk') && k.text.includes('- [ ] eggs') && tagsOf(k.text).includes('home_stuff') && k.archived === true && k.ts === 2000 && k.edited === 5000);
check("Keep: a note in Keep's bin is skipped", parseKeepNote({ ...keep, isTrashed: true }) === null);

// ---------- a reminder that arrived is no note ----------
{
  const quoteOf = { id: 'n'.repeat(22), author: 'p', kind: 'text' as const, snippet: 'Call the bank #work' };
  const rmd = row('', { id: 'r'.repeat(22), out: false, status: 'received', reply: quoteOf, rmd: { peer: 'p', id: 'n'.repeat(22) } });
  const note = row('Call the bank #work', { id: 'n'.repeat(22) });
  check('reminder row: no note card', noteCard(rmd) === null && noteCard(note)?.title === 'Call the bank #work');
  const cards = [note, rmd].map(noteCard).filter((c): c is NoteCard => c !== null);
  check('reminder row: not in the list view, on no shelf', shelfCards(cards, 'notes').length === 1 && shelfCards(cards, 'arch').length === 0 && shelfCards(cards, 'trash').length === 0);
  check('reminder row: not counted in the tag row', same(tagCounts(cards), [{ tag: 'work', n: 1 }]));
  check('reminder row: not exported', same(groupNotes([note, rmd]).map((g) => g.map((m) => m.id)), [['n'.repeat(22)]]));
  check('reminder row: the search of my notes does not find it by its quote', !searchHit(rmd, 'bank') && searchHit(note, 'bank'));
}

console.log(failures ? `\n${failures} failed.` : '\nAll notes checks passed.');
if (failures) process.exit(1);
