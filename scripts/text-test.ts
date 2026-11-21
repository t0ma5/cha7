// Unit test for web/src/lib/text.ts. Run: node scripts/text-test.ts

import { MAX_FORMAT_LINE, cleanLinks, formatText, linkify, plainText, trimUrl, type Span } from '../web/src/lib/text.ts';

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failures++;
};

const links = (s: string) => linkify(s).filter((p) => p.kind === 'link').map((p) => p.href);
const plain = (s: string) => linkify(s).every((p) => p.kind === 'text');

check('plain text is untouched', linkify('hola mundo').length === 1 && linkify('hola mundo')[0].text === 'hola mundo');
check('empty text has no parts', linkify('').length === 0);
check('a bare link becomes one part', links('https://cha7.pages.dev').join() === 'https://cha7.pages.dev');
check('text before and after is preserved', linkify('see https://a.example/x now').map((p) => p.kind).join() === 'text,link,text');
check('two links in one message', links('https://a.example and https://b.example').length === 2);

// Sentence punctuation never becomes part of the link
check('trailing full stop is text', links('go to https://a.example/x.') [0] === 'https://a.example/x');
check('trailing comma and colon are text', links('https://a.example/x, and') [0] === 'https://a.example/x');
check('closing parenthesis of a sentence is text', links('(see https://a.example/x)') [0] === 'https://a.example/x');
check('balanced parentheses stay in the link', links('https://en.example/A_(b)') [0] === 'https://en.example/A_(b)');
check('quotes end the link', links('"https://a.example/x"') [0] === 'https://a.example/x');
check('angle brackets end the link', links('<https://a.example/x>') [0] === 'https://a.example/x');

// Only absolute http(s)
check('javascript: is not a link', plain('javascript:alert(1)'));
check('data: is not a link', plain('data:text/html,hi'));
check('ftp: is not a link', plain('ftp://a.example/x'));
check('a relative path is not a link', plain('/inbox/abc'));
check('a word glued to a scheme is text', plain('xhttps://a.example'));
check('a scheme with nothing after it is text', plain('https://'));

// Parts rebuild the original text except for the trimmed punctuation
for (const s of ['a https://a.example/x b', 'https://a.example', 'no links here', 'x https://a.example/y. z']) {
  const rebuilt = linkify(s).map((p) => p.text).join('');
  check(`parts rebuild ${JSON.stringify(s)}`, rebuilt.length > 0 && s.includes(rebuilt));
}

check('trimUrl keeps a clean url', trimUrl('https://a.example/x') === 'https://a.example/x');
check('trimUrl strips a sentence period', trimUrl('https://a.example/x.') === 'https://a.example/x');
check('trimUrl strips an unbalanced close paren', trimUrl('https://a.example/x)') === 'https://a.example/x');

// Bare addresses (no https://) open as https://
check('bare address becomes a link', links('see cha7.pages.dev now').join() === 'https://cha7.pages.dev');
check('bare address with a path', links('go to example.com/a/b?x=1.').join() === 'https://example.com/a/b?x=1');
check('www address', links('www.example.org').join() === 'https://www.example.org');
check('shown text stays as typed', linkify('cha7.pages.dev').find((p) => p.kind === 'link')?.text === 'cha7.pages.dev');
check('email stays text', plain('mail me at ana@example.com'));
check('file names stay text', plain('open file.js and readme.md'));
check('abbreviations and versions stay text', plain('e.g. this, v1.2 and 3.14'));
check('sentence end is not an address', plain('ok. fine.'));
check('a path segment is not a new link', links('https://a.example/x.com/y').join() === 'https://a.example/x.com/y');
check('bare and full links together', links('cha7.pages.dev and https://b.example').join() === 'https://cha7.pages.dev,https://b.example');

// Formatting
const show = (spans: Span[]) =>
  spans.map((p) => (p.href ? `[${p.text}]` : p.code ? `{${p.text}}` : `${p.b ? 'B' : ''}${p.i ? 'I' : ''}${p.s ? 'S' : ''}:${p.text}`)).join('|');
check('bold', show(formatText('a *big* deal')) === ':a |B:big|: deal');
check('italic and strike', show(formatText('_soft_ ~gone~')) === 'I:soft|: |S:gone');
check('nested bold italic', show(formatText('*_both_*')) === 'BI:both');
check('code keeps markers as text', show(formatText('run `a *b* c` now')) === ':run |{a *b* c}|: now');
check('snake_case stays plain', show(formatText('my_var_name')) === ':my_var_name');
check('maths stays plain', show(formatText('2*3*4')) === ':2*3*4');
check('markers around spaces stay plain', show(formatText('* not bold *')) === ':* not bold *');
check('links are never formatted inside', show(formatText('see https://a.example/_x_/ ok')) === ':see |[https://a.example/_x_/]|: ok');
check('punctuation after a marker still closes it', show(formatText('*yes*, really')) === 'B:yes|:, really');
check('no newline inside a mark', show(formatText('*a\nb*')) === ':*a\nb*');

// A marker next to the same marker never opens or closes
check('__init__ stays plain', show(formatText('__init__')) === ':__init__');
check('__init__ inside a sentence stays plain', show(formatText('call __init__ first')) === ':call __init__ first');
check('**double** stays plain', show(formatText('**double**')) === ':**double**');
check('~~double~~ stays plain', show(formatText('~~double~~')) === ':~~double~~');
check('a doubled opener stays plain', show(formatText('**a*')) === ':**a*');
check('a different marker may still touch', show(formatText('_*both*_ and *a*_b_')) === 'BI:both|: and |B:a|I:b');
check('a single-letter mark still works', show(formatText('*a* _b_ ~c~')) === 'B:a|: |I:b|: |S:c');
check('text after a rejected double marker is still formatted', show(formatText('**a* then *b*')) === ':**a* then |B:b');

// Very long lines are left as typed; other lines of the same message still format
const long = '*x* '.repeat(MAX_FORMAT_LINE / 2);
check('a line over the limit is not formatted', formatText(long).every((p) => !p.b) && formatText(long).map((p) => p.text).join('') === long);
const mixed = `*short*\n${long}\n_tail_`;
check('short lines around a long one still format', show(formatText(mixed)).startsWith('B:short|') && show(formatText(mixed)).endsWith('|I:tail'));
check('spans rebuild the text minus the markers', formatText(mixed).map((p) => p.text).join('') === `short\n${long}\ntail`);

// plainText: one plain line for the chat list, quotes and notifications
check('plainText strips markers', plainText('a *big* _soft_ ~gone~ `code` deal') === 'a big soft gone code deal');
check('plainText strips nested markers', plainText('*_both_*') === 'both');
check('plainText keeps what is not formatting', plainText('my_var_name 2*3*4 __init__ * no *') === 'my_var_name 2*3*4 __init__ * no *');
check('plainText keeps links whole', plainText('see https://a.example/_x_/ *now*') === 'see https://a.example/_x_/ now');
check('plainText leaves plain text alone', plainText('hola mundo') === 'hola mundo' && plainText('') === '');

// Link cleaning: known trackers and AMP wrappers go, the page's own parameters stay
const cl = (a: string, b: string, name: string) => check(name, cleanLinks(a) === b);
cl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&si=abc&feature=share', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'YouTube keeps the video, drops si and feature');
cl('see https://example.com/a?utm_source=x&utm_medium=y&id=5 now', 'see https://example.com/a?id=5 now', 'utm_* dropped, other parameters and text kept');
cl('https://www.google.com/amp/s/www.bbc.com/news/x?utm_campaign=z', 'https://www.bbc.com/news/x', 'Google AMP link becomes the page');
cl('https://www-theguardian-com.cdn.ampproject.org/c/s/www.theguardian.com/world/x?amp=1', 'https://www.theguardian.com/world/x', 'AMP cache link becomes the page');
cl('https://news.example/story/amp/', 'https://news.example/story/', 'trailing /amp dropped');
cl('example.com/page?fbclid=IwAR0', 'example.com/page', 'a bare link stays bare');
cl('https://www.google.com/search?q=cha7', 'https://www.google.com/search?q=cha7', 'search query kept');
cl('https://github.com/a/b/tree/main?ref=main', 'https://github.com/a/b/tree/main?ref=main', 'ref kept outside Amazon');
cl('https://open.spotify.com/track/1?si=xyz', 'https://open.spotify.com/track/1', 'Spotify si dropped');
cl('no links here, ok.', 'no links here, ok.', 'text without links unchanged');
cl('https://www.instagram.com/reel/Df4cyEaOHzZ/?cnvx=MXZ1eGpoNXVkbW40Nw==', 'https://www.instagram.com/reel/Df4cyEaOHzZ/', 'Instagram: the whole query goes (cnvx, igsh…)');
cl('https://www.tiktok.com/@a/video/123?is_from_webapp=1&sender_device=pc&foo=bar', 'https://www.tiktok.com/@a/video/123', 'TikTok: the whole query goes');
cl('https://example.com/', 'https://example.com/', 'a clean link is left exactly as typed');

console.log(failures === 0 ? '\nAll text checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
