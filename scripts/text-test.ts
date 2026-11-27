// Unit test for web/src/lib/text.ts. Run: node scripts/text-test.ts

import { MAX_FORMAT_LINE, SPOILER_MASK, cleanLinks, formatText, linkify, linksOf, plainText, stripBidi, trimUrl, type Span } from '../web/src/lib/text.ts';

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
// Checklists: [ ] / [x] where a line starts.
const boxes = (t: string) => formatText(t).map((p) => (p.box ? `<${p.box}>` : p.text)).join('');
check('checklist open and done', boxes('[ ] milk\n[x] bread\n[X] eggs') === '<open>milk\n<done>bread\n<done>eggs');
check('checklist indented', boxes('list:\n  [ ] a') === 'list:\n  <open>a');
check('checklist only at line start', boxes('see [ ] here') === 'see [ ] here');
check('checklist needs a space after', boxes('[ ]x\n[x]') === '[ ]x\n[x]');
check('checklist keeps bold and links', show(formatText('[ ] *buy* https://example.com')).includes('B:buy') && linksOf('[ ] https://example.com').length === 1);
check('checklist not inside code', !formatText('```\n[ ] a\n```').some((p) => p.box));
check('checklist after inline code is mid-line', !formatText('`x` [ ] a').some((p) => p.box));
check('checklist in plain line', plainText('[ ] milk\n[x] bread') === '☐ milk\n☑ bread');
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

// Code blocks, inline code and spoilers
/** Like `show`, with <pre:…> for a code block and a spoiler's number in front (0~…). */
const show2 = (spans: Span[]) =>
  spans
    .map((p) => {
      const sp = p.sp !== undefined ? `${p.sp}~` : '';
      if (p.pre) return `${sp}<pre:${p.text}>`;
      if (p.href) return `${sp}[${p.text}]`;
      if (p.code) return `${sp}{${p.text}}`;
      return `${sp}${p.b ? 'B' : ''}${p.i ? 'I' : ''}${p.s ? 'S' : ''}:${p.text}`;
    })
    .join('|');
check('a code block keeps its text as typed', show2(formatText('```a *b* _c_```')) === '<pre:a *b* _c_>');
check('a code block spans lines and keeps its whitespace', show2(formatText('```\nif (x) {\n    y();\n}\n```')) === '<pre:if (x) {\n    y();\n}>');
check('the line breaks around a block are not drawn twice', show2(formatText('see:\n```\nx\n```\ndone')) === ':see:|<pre:x>|:done');
check('text on the same line as a block stays', show2(formatText('a ```b``` c')) === ':a |<pre:b>|: c');
check('no link inside a code block', show2(formatText('```https://a.example/x```')) === '<pre:https://a.example/x>' && linksOf('```https://a.example/x```').length === 0);
check('no link inside inline code', show2(formatText('`https://a.example/x`')) === '{https://a.example/x}' && linksOf('run `cha7.pages.dev` now').length === 0);
check('no spoiler inside code', show2(formatText('`a||b||c` and ```x ||y|| z```')) === '{a||b||c}|: and |<pre:x ||y|| z>');
check('an unclosed fence is text', show2(formatText('```not closed *b*')) === ':```not closed |B:b');
check('an empty fence is text', show2(formatText('``````')) === ':``````');
check('a block of only blank lines is kept as typed', formatText('```\n\n```')[0]?.pre === true);
check('two blocks', show2(formatText('```a```\n```b```')) === '<pre:a>|<pre:b>');
check('inline code next to a block', show2(formatText('`a` ```b```')) === '{a}|: |<pre:b>');
check('a spoiler is one numbered span', show2(formatText('the ||killer|| did it')) === ':the |0~:killer|: did it');
check('two spoilers get two numbers', show2(formatText('||a|| and ||b||')) === '0~:a|: and |1~:b');
check('formatting, links and code inside a spoiler share its number', show2(formatText('||see *this* https://a.example/x `y`||')) === '0~:see |0~B:this|0~: |0~[https://a.example/x]|0~: |0~{y}');
check('a spoiler may span lines', show2(formatText('||a\nb||')) === '0~:a\nb');
check('"a || b || c" is not a spoiler', show2(formatText('a || b || c')) === ':a || b || c');
check('bars with a space inside are not a spoiler', show2(formatText('|| a||')) === ':|| a||' && show2(formatText('||a ||')) === ':||a ||');
check('empty bars are text', show2(formatText('||||')) === ':||||');
check('an unclosed spoiler is text', show2(formatText('||never closed')) === ':||never closed');
check('a rejected opener does not eat a later spoiler', show2(formatText('x || y ||z|| w')) === ':x || y |0~:z|: w');
check('a backtick pair wins over bars that start inside it', show2(formatText('`||` then ||x||')) === '{||}|: then |0~:x');
check('markup-looking text stays text (one span, nothing interpreted)', (() => {
  const t = '<img src=x onerror=alert(1)> <b>hi</b> &lt;';
  const f = formatText(t);
  return f.length === 1 && f[0].text === t && !f[0].href && !f[0].pre && !f[0].code;
})());
check('a javascript: address inside a spoiler or code is never a link', linksOf('||javascript:alert(1)|| `javascript:x`').length === 0 && formatText('||javascript:alert(1)||').every((p) => !p.href));
check('spans rebuild the text minus the markers (code and spoilers)', formatText('a `b` ||c|| ```d``` e').map((p) => p.text).join('') === 'a b c d e');
// plainText: spoilers are hidden, code is plain
check('plainText hides each spoiler', plainText('the ||killer|| is ||*the* butler||') === `the ${SPOILER_MASK} is ${SPOILER_MASK}`);
check('plainText hides a spoiler that is the whole text', plainText('||secret||') === SPOILER_MASK);
check('plainText keeps code blocks as text', plainText('run:\n```\nnpm i\n```') === 'run:\nnpm i');
check('plainText leaves lone bars alone', plainText('a || b') === 'a || b');
// linksOf: what the chat's Links list shows
check('linksOf finds the links the chat draws', linksOf('see https://a.example/x and cha7.pages.dev').join() === 'https://a.example/x,https://cha7.pages.dev');
check('linksOf leaves out a link inside a spoiler', linksOf('||https://a.example/secret|| https://b.example').join() === 'https://b.example');
// One pass: unclosed markers in bulk must not take long
{
  const t0 = Date.now();
  formatText('||a '.repeat(3000));
  formatText('`\n'.repeat(5000));
  formatText('```'.repeat(3001));
  formatText('||a|| `b` '.repeat(1000));
  check('many unclosed markers are parsed quickly', Date.now() - t0 < 1500);
}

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
cl('https://x.com/GordoRepresion/status/2126076964309995534?a=r2EDPH1zSNwn1kLkzWQ', 'https://x.com/GordoRepresion/status/2126076964309995534', 'X post: the whole query goes');
cl('https://twitter.com/a/status/123?s=20&t=abc', 'https://twitter.com/a/status/123', 'Twitter post: the whole query goes');
cl('https://www.threads.com/@collinrealestateri/post/Dfcs9VNFjtC?xmt=AQG0VHQWpdU6lgctrM9frLXbtz_O0-8-vl-F0TSQwstq1QffUo9SuHyXVvECbAe2XBnF_gc&slof=1', 'https://www.threads.com/@collinrealestateri/post/Dfcs9VNFjtC', 'Threads post: the whole query goes');
cl('https://www.threads.net/@a/post/Xyz?xmt=1', 'https://www.threads.net/@a/post/Xyz', 'threads.net post: the whole query goes');
cl('https://x.com/search?q=cha7&src=typed_query', 'https://x.com/search?q=cha7&src=typed_query', 'X search keeps its query');
cl('https://example.com/', 'https://example.com/', 'a clean link is left exactly as typed');

// --- Text-direction controls: a link is never drawn in another order than its address
{
  const RLO = '\u202E';
  const PDF = '\u202C';
  // Drawn with the override this reads "https://evil.com/https://good.example"; the address is another.
  const trick = `https://evil.com/${RLO}elpmaxe.doog//:sptth${PDF}`;
  const spans = formatText(trick);
  check('bidi: an override inside a link is gone from what is shown and from the address', spans.length === 1 && spans[0].href === 'https://evil.com/elpmaxe.doog//:sptth' && spans[0].text === spans[0].href);
  const all = ['061C', '200E', '200F', '202A', '202B', '202C', '202D', '202E', '2066', '2067', '2068', '2069'].map((h) => String.fromCodePoint(parseInt(h, 16)));
  const noisy = all.map((c) => `a${c}`).join('') + ' b';
  check('bidi: every direction control is taken out of drawn text', formatText(noisy).map((p) => p.text).join('') === 'a'.repeat(all.length) + ' b');
  check('bidi: also in the one-line summary, with and without formatting', plainText(`x${RLO}y`) === 'xy' && plainText(`*x${RLO}y*`) === 'xy');
  check('bidi: also in code and behind a spoiler', formatText('`a' + RLO + 'b`')[0].text === 'ab' && formatText('||a' + RLO + 'b||')[0].text === 'ab');
  check('bidi: linkify alone drops them too', linkify(`see ${RLO}https://a.example/x`).map((p) => p.text).join('') === 'see https://a.example/x');
  check('bidi: the list of links has the real address', linksOf(`https://a.example/${RLO}x`).join() === 'https://a.example/x');
  check('bidi: a control between a link and its tail cannot hide the tail', links('https://a.example' + RLO + '.evil.example/x')[0] === 'https://a.example.evil.example/x');
  check('bidi: right-to-left letters themselves stay', formatText('\u05E9\u05DC\u05D5\u05DD abc')[0].text === '\u05E9\u05DC\u05D5\u05DD abc');
  check('bidi: stripBidi leaves other text alone', stripBidi('plain \u200D text') === 'plain \u200D text');
}

console.log(failures === 0 ? '\nAll text checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
