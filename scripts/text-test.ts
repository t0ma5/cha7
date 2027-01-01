// Unit test for web/src/lib/text.ts (links), markdown.ts (formatting) and paste.ts (pasted HTML as Markdown).
// Run: node scripts/text-test.ts

import { LINK_MAX, bigEmoji, cleanLinks, cutLink, joinLines, linkify, shortLink, shortLinks, shownLink, siteLabel, stripBidi, trimUrl } from '../web/src/lib/text.ts';
import {
  MAX_FORMAT_LINE, MAX_FORMAT_NOTE, SPOILER_MASK, boxesOf, formatText, linksOf, plainText, shownBlocks, spansOf, taskSummary, tidyBlocks, todoText, toggleTask, type Block, type Span,
} from '../web/src/lib/markdown.ts';
import { mdFromNode, type HNode } from '../web/src/lib/paste.ts';
import { NOTE_FILE_NAME, NOTE_FILE_TYPE, longCaption, longText, noteFile } from '../web/src/lib/longtext.ts';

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
check('Markdown marks after a link are not part of it', links('**https://a.example/x** and ~~https://b.example~~').join() === 'https://a.example/x,https://b.example');
check('a star inside a link stays', links('https://a.example/a*b*c').join() === 'https://a.example/a*b*c');

// ---------- Formatting: Markdown ----------

/** Spans as text: `B:bold`, `{code}`, `[link]` (with `(host)` when one is shown), a spoiler's number in front (0~…). */
const show = (spans: Span[]) =>
  spans
    .map((p) => {
      const sp = p.sp !== undefined ? `${p.sp}~` : '';
      const st = `${p.b ? 'B' : ''}${p.i ? 'I' : ''}${p.s ? 'S' : ''}`;
      if (p.href) return `${sp}${st}[${p.text}${p.host ? `(${p.host})` : ''}]`;
      if (p.code) return `${sp}${st}{${p.text}}`;
      return `${sp}${st}:${p.text}`;
    })
    .join('|');
/** Blocks as text, joined by " ⏎ ". */
const showB = (blocks: Block[]): string =>
  blocks
    .map((b) => {
      if (b.kind === 'p') return show(b.spans);
      if (b.kind === 'h') return `<h${b.level} ${show(b.spans)}>`;
      if (b.kind === 'pre') return `<pre${b.lang ? `:${b.lang}` : ''}:${b.text}>`;
      if (b.kind === 'hr') return '<hr>';
      if (b.kind === 'quote') return `<q ${showB(b.blocks)}>`;
      if (b.kind === 'list') return `<${b.ordered ? 'ol' : 'ul'} ${b.items.map((it) => `${it.num ?? ''}${it.box ? (it.box === 'done' ? '[x]' : '[ ]') : ''}(${showB(it.blocks)})`).join(' ')}>`;
      return `<t${b.align.join(',')} ${[b.head, ...b.rows].map((r) => r.map(show).join('¦')).join(' / ')}>`;
    })
    .join(' ⏎ ');
const fmt = (t: string) => showB(formatText(t));
const eq = (name: string, text: string, want: string) => {
  const got = fmt(text);
  check(name, got === want);
  if (got !== want) console.log(`      got:  ${JSON.stringify(got)}\n      want: ${JSON.stringify(want)}`);
};
const hrefs = (t: string) => spansOf(formatText(t)).filter((p) => p.href).map((p) => p.href);

// Bold, italic, strike
eq('bold', 'a **big** deal', ':a |B:big|: deal');
eq('bold with underscores', '__bold__ move', 'B:bold|: move');
eq('italic, both ways', '*soft* and _soft_', 'I:soft|: and |I:soft');
eq('strike needs two tildes', '~~gone~~ but ~not~ and ~5 min', 'S:gone|: but ~not~ and ~5 min');
eq('bold and italic together', '***both*** **_both_** _**both**_', 'BI:both|: |BI:both|: |BI:both');
eq('italic inside bold', '**a *b* c**', 'B:a |BI:b|B: c');
eq('punctuation after a marker still closes it', '**yes**, really', 'B:yes|:, really');
eq('a mark glued to a word', '**bold**text and 这是**重点**内容', 'B:bold|:text and 这是|B:重点|:内容');
eq('no line break inside a mark', '*a\nb*', ':*a\nb*');
eq('marks around spaces stay plain', 'x * not italic * y ** nor bold ** z', ':x * not italic * y ** nor bold ** z');
eq('an unclosed mark is text', '**a* then *b*', ':*|I:a|: then |I:b');
eq('snake_case stays plain', 'my_var_name and other_name_ too', ':my_var_name and other_name_ too');
eq('maths stays plain', '2*3*4 and a*b*c and 2 * 3 * 4', ':2*3*4 and a*b*c and 2 * 3 * 4');
eq('**kwargs outside code stays plain', 'def f(*args, **kwargs): pass', ':def f(*args, **kwargs): pass');
eq('**kwargs inside code is code', 'use `**kwargs` or **kwargs', ':use |{**kwargs}|: or **kwargs');
eq('a word in bold next to code', '**kwargs** and **`kwargs`**', 'B:kwargs|: and |B{kwargs}');

// Escapes
eq('a backslash makes a marker plain', '\\*not\\* \\_this\\_ \\`x\\` 1\\. \\# no', ':*not* _this_ `x` 1\\. # no');
eq('Windows paths keep their backslashes', 'C:\\Users\\X\\.claude\\new_file.txt', ':C:\\Users\\X\\.claude\\new_file.txt');

// Inline code
eq('code keeps markers as text', 'run `a **b** c` now', ':run |{a **b** c}|: now');
eq('more backticks hold a backtick', '``a ` b`` and `` `x` ``', '{a ` b}|: and |{`x`}');
eq('three backticks on one line are inline code', 'a ```b *c*``` d', ':a |{b *c*}|: d');
eq('a lone backtick is text', 'it`s fine, `` too', ':it`s fine, `` too');
eq('code does not span lines', '`a\nb`', ':`a\nb`');
check('no link inside inline code', fmt('`https://a.example/x`') === '{https://a.example/x}' && linksOf('run `cha7.pages.dev` now').length === 0);

// Links
eq('links are never formatted inside', 'see https://a.example/_x_/ ok', ':see |[https://a.example/_x_/]|: ok');
eq('a link with _ * and ) in it', 'https://en.example/A_(b)_c*d and (https://a.example/x_y)', '[https://en.example/A_(b)_c*d]|: and (|[https://a.example/x_y]|:)');
eq('bold around a link', '**https://a.example/x**', 'B[https://a.example/x]');
eq('angle brackets around a link go', '<https://a.example/x> ok', '[https://a.example/x]|: ok');
eq('[text](address) shows the real host', 'read the [docs](https://example.com/a?b=1) now', ':read the |[docs(example.com)]|: now');
check('[text](address) opens the address', hrefs('[docs](https://example.com/a?b=1)').join() === 'https://example.com/a?b=1');
eq('formatting inside the text of a link', '[**all** the `docs`](https://example.com)', 'B[all]|[ the ]|[docs(example.com)]');
check('code inside the text of a link is still code', spansOf(formatText('[the `docs`](https://example.com)'))[1].code === true);
eq('bold around a [link]', '**[docs](https://example.com)**', 'B[docs(example.com)]');
check('parentheses and a title in an address', hrefs('[w](https://en.example/A_(b) "title") [x](<https://a.example/a b>)').join() === 'https://en.example/A_(b),https://a.example/a b');
eq('text that is the address: a plain link', '[https://example.com/x](https://example.com/x) [example.com](https://example.com/)', '[https://example.com/x]|: |[example.com]');
eq('text that looks like another site: the real address is shown', '[https://good.example/login](https://evil.example/x)', '[https://evil.example/x]');
eq('text that names another site without https', '[paypal.com](https://evil.example)', '[https://evil.example]');
eq('an image is never loaded: a link', '![a cat](https://example.com/cat.png) ![](https://example.com/c.png)', '[a cat(example.com)]|: |[image(example.com)]');
eq('mailto shows the address', '[mail me](mailto:ana@example.com)', '[mail me(ana@example.com)]');
for (const bad of ['[x](javascript:alert(1))', '[x](data:text/html,hi)', '[x](/relative/path)', '[x](ftp://a.example/x)', '[x](vbscript:x)', '![x](javascript:alert(1))', '[x]( https://)']) {
  const spans = spansOf(formatText(bad));
  check(`not a link, shown as typed: ${bad}`, spans.map((p) => p.text).join('') === bad && spans.every((p) => !p.href));
}
check('markup-looking text stays text (one span, nothing interpreted)', (() => {
  const t = '<img src=x onerror=alert(1)> <b>hi</b> &lt; <script>x</script>';
  const f = spansOf(formatText(t));
  return f.length === 1 && f[0].text === t && !f[0].href && !f[0].code;
})());

// Headings, rules
eq('headings', '# One\n## Two\n###### Six ##', '<h1 :One> ⏎ <h2 :Two> ⏎ <h6 :Six>');
eq('a heading with formatting', '## The **big** `plan`', '<h2 :The |B:big|: |{plan}>');
eq('#hashtag is not a heading', '#hashtag and #1\n#\n####### seven', ':#hashtag and #1\n#\n####### seven');
eq('a rule', 'a\n---\nb\n***\n_ _ _', ':a ⏎ <hr> ⏎ :b ⏎ <hr> ⏎ <hr>');
eq('two dashes are text', '--\n-- x', ':--\n-- x');

// Lists
eq('a bullet list', '- a\n* b\n+ c', '<ul (:a) (:b) (:c)>');
eq('"* not italic *" is a list item', '* not italic *', '<ul (:not italic *)>');
eq('an ordered list keeps its numbers', '1. a\n2. b\n\n7) c', '<ol 1(:a) 2(:b) 7(:c)>');
eq('a list that starts at 5', '5. five\n6. six', '<ol 5(:five) 6(:six)>');
eq('-1 and 1.5 kg are text', '-1 degrees\n1.5 kg of flour\n1.\n-\n3.14', ':-1 degrees\n1.5 kg of flour\n1.\n-\n3.14');
eq('nested lists', '- a\n  - b\n    - c\n- d', '<ul (:a ⏎ <ul (:b ⏎ <ul (:c)>)>) (:d)>');
eq('a bullet list inside a numbered one, two or three spaces in', '1. a\n  - b\n2. c\n   - d', '<ol 1(:a ⏎ <ul (:b)>) 2(:c ⏎ <ul (:d)>)>');
eq('an item goes on over indented lines', '- a\n  more\n\n  and more\nout', '<ul (:a\nmore\n\nand more)> ⏎ :out');
eq('items with empty lines between them are one list', '1. a\n\n2. b\n\ntext', '<ol 1(:a) 2(:b)> ⏎ :text');
eq('bullets after numbers are another list', '1. a\n- b', '<ol 1(:a)> ⏎ <ul (:b)>');
eq('a list right after text', 'buy:\n- milk', ':buy: ⏎ <ul (:milk)>');
eq('formatting in an item', '- **a** https://a.example', '<ul (B:a|: |[https://a.example])>');

// Tasks and checklists
eq('a task list', '- [ ] milk\n- [x] bread\n* [X] eggs', '<ul [ ](:milk) [x](:bread) [x](:eggs)>');
eq('a checklist without bullets', 'list:\n  [ ] milk\n  [x] bread\n[X] eggs', ':list: ⏎ <ul [ ](:milk) [x](:bread) [x](:eggs)>');
eq('a numbered task', '1. [ ] a', '<ol 1[ ](:a)>');
eq('a box only where a line starts, with a space after', 'see [ ] here\n[ ]x\n[x]', ':see [ ] here\n[ ]x\n[x]');
check('a task keeps bold and links', fmt('[ ] **buy** https://example.com') === '<ul [ ](B:buy|: |[https://example.com])>');
check('no box inside code', fmt('```\n[ ] a\n```') === '<pre:[ ] a>');
check('a box is not a link', fmt('[x](https://example.com)') === '[x(example.com)]');

// Quotes
eq('a quote', '> a\n> b\nc', '<q :a\nb> ⏎ :c');
eq('a quote in a quote, a list in a quote', '> a\n>> b\n> - c', '<q :a ⏎ <q :b> ⏎ <ul (:c)>>');
eq('">" needs a space', '>:( no\n>no\n>_<', ':>:( no\n>no\n>_<');

// Code blocks
eq('a code block with a language', '```js\nconst a = 1;\n```', '<pre:js:const a = 1;>');
eq('a code block keeps its text as typed', '```\nif (x) {\n    y **z**();\n}\n\n```', '<pre:if (x) {\n    y **z**();\n}\n>');
eq('tildes fence too', '~~~\na\n```\n~~~', '<pre:a\n```>');
eq('a longer fence holds a shorter one', '````md\n```js\nx\n```\n````', '<pre:md:```js\nx\n```>');
eq('text around a block', 'see:\n```\nx\n```\ndone', ':see: ⏎ <pre:x> ⏎ :done');
eq('an unclosed fence runs to the end', 'a\n```py\nx = **1**\n\n# y', ':a ⏎ <pre:py:x = **1**\n\n# y>');
eq('a fence with nothing after it is text', 'so\n```', ':so\n```');
eq('four spaces are not code', '    still text\n\tand a tab', ':    still text\n\tand a tab');
check('no link, spoiler or box inside a code block', linksOf('```\nhttps://a.example/x ||y||\n```').length === 0 && fmt('```\nhttps://a.example ||y||\n```') === '<pre:https://a.example ||y||>');
eq('a code block in a list item', '- run:\n  ```sh\n  npm i\n  ```\n- done', '<ul (:run: ⏎ <pre:sh:npm i>) (:done)>');

// Tables
eq('a table', '| a | b |\n|---|:-:|\n| 1 | **2** |\n| 3 |', '<t,c :a¦:b / :1¦B:2 / :3¦>');
eq('a table without outer bars, with alignment', 'a | b | c\n:--|--:|:-:\n1 | 2 | 3\nafter', '<tl,r,c :a¦:b¦:c / :1¦:2¦:3> ⏎ :after');
eq('bars inside code and escaped bars do not split', '| x | `a|b` |\n|---|---|\n| `c\\|d` | e \\| f |', '<t, :x¦{a|b} / {c|d}¦:e | f>');
eq('no row of dashes, no table', 'a | b\nc | d', ':a | b\nc | d');
eq('columns must match', 'a | b\n---\nc', ':a | b ⏎ <hr> ⏎ :c');
eq('a spoiler in a table stays hidden', '| who | ||the butler|| |\n|---|---|', '<t, :who¦0~:the butler>');

// Empty lines
eq('empty lines in plain text are kept', 'a\n\n\nb', ':a\n\n\nb');
eq('empty lines between blocks are not drawn twice', '# T\n\ntext\n\nmore\n\n- a\n\n\nend', '<h1 :T> ⏎ :text\n\nmore ⏎ <ul (:a)> ⏎ :end');
eq('an AI reply', '## Plan\n\nDo **this**:\n\n1. Install: `npm i`\n2. Read the [docs](https://example.com/d)\n\n> Note: _careful_.', '<h2 :Plan> ⏎ :Do |B:this|:: ⏎ <ol 1(:Install: |{npm i}) 2(:Read the |[docs(example.com)])> ⏎ <q :Note: |I:careful|:.>');

// Spoilers
eq('a spoiler is one numbered span', 'the ||killer|| did it', ':the |0~:killer|: did it');
eq('two spoilers get two numbers', '||a|| and ||b||', '0~:a|: and |1~:b');
eq('formatting, links and code inside a spoiler share its number', '||see **this** https://a.example/x `y`||', '0~:see |0~B:this|0~: |0~[https://a.example/x]|0~: |0~{y}');
eq('spoilers are numbered through the blocks', '- ||a||\n- ||b||\n\n||c||', '<ul (0~:a) (1~:b)> ⏎ 2~:c');
eq('a spoiler may span lines', '||a\nb||', '0~:a\nb');
eq('"a || b || c" is not a spoiler', 'a || b || c', ':a || b || c');
check('bars with a space inside are not a spoiler', fmt('|| a||') === ':|| a||' && fmt('||a ||') === ':||a ||');
eq('empty bars are text', '||||', ':||||');
eq('an unclosed spoiler is text', '||never closed', ':||never closed');
eq('a rejected opener does not eat a later spoiler', 'x || y ||z|| w', ':x || y |0~:z|: w');
eq('a backtick pair wins over bars that start inside it', '`||` then ||x||', '{||}|: then |0~:x');
eq('no spoiler inside code', '`a||b||c`', '{a||b||c}');
check('a javascript: address inside a spoiler or code is never a link', linksOf('||javascript:alert(1)|| `javascript:x` ||[x](javascript:y)||').length === 0 && hrefs('||[x](javascript:alert(1))||').length === 0);

// Very long lines and texts
{
  const long = '**x** '.repeat(2000); // 12,000 characters, one line
  const t0 = Date.now();
  const spans = spansOf(formatText(long));
  check('a 10k line is shown as typed, quickly', spans.every((p) => !p.b) && spans.map((p) => p.text).join('') === long && Date.now() - t0 < 300);
  check('the limit is the line', '*x* '.repeat(MAX_FORMAT_LINE / 4 + 1).length > MAX_FORMAT_LINE);
  const mixed = `**short**\n${long}\n_tail_`;
  check('short lines around a long one still format', fmt(mixed).startsWith('B:short|') && fmt(mixed).endsWith('|I:tail'));
  check('spans rebuild the text minus the markers', spansOf(formatText(mixed)).map((p) => p.text).join('') === `short\n${long}\ntail`);
  const huge = '# x\n'.repeat(20_000);
  check('a huge text is shown as typed', fmt(huge) === `:${huge}`);
}
// One pass: markers in bulk must not take long
{
  const t0 = Date.now();
  for (const t of [
    '||a '.repeat(3000),
    '`\n'.repeat(5000),
    '```'.repeat(3001),
    '```x\n'.repeat(3000),
    '||a|| `b` '.repeat(1000),
    '['.repeat(10_000),
    '[a]('.repeat(2500),
    '[a](<'.repeat(2000),
    '*a _b '.repeat(300),
    '**a** '.repeat(300),
    '> '.repeat(4000) + 'x',
    Array.from({ length: 2000 }, (_, k) => ' '.repeat(k % 40) + '- x').join('\n'),
    '- a\n\n'.repeat(3000),
    '|'.repeat(5000) + '\n' + '-|'.repeat(2500),
    'a|b\n-|-\n' + '`|'.repeat(4000),
    '<https://a'.repeat(1000),
    '\\*'.repeat(5000),
  ]) {
    formatText(t);
    plainText(t);
  }
  check('many markers are parsed quickly', Date.now() - t0 < 2000);
  console.log(`      (${Date.now() - t0} ms)`);
}

// plainText: one plain line for the chat list, quotes and notifications
check('plainText strips markers', plainText('a **big** _soft_ ~~gone~~ `code` deal') === 'a big soft gone code deal');
check('plainText strips nested markers', plainText('***both***') === 'both');
check('plainText keeps what is not formatting', plainText('my_var_name 2*3*4 x * no * y #tag') === 'my_var_name 2*3*4 x * no * y #tag');
check('plainText keeps links whole', plainText('see https://a.example/_x_/ **now**') === 'see https://a.example/_x_/ now');
check('plainText leaves plain text alone', plainText('hola mundo') === 'hola mundo' && plainText('') === '');
check('plainText: a heading, list items, a quote', plainText('# Title\n- one\n- two\n3. three\n> said') === 'Title\none\ntwo\nthree\nsaid');
check('plainText: a link is its text', plainText('the [docs](https://example.com/x) and ![cat](https://example.com/c.png)') === 'the docs and cat');
check('plainText: a table is its cells', plainText('| a | b |\n|---|---|\n| 1 | **2** |') === 'a | b\n1 | 2');
check('plainText: tasks', plainText('[ ] milk\n[x] bread') === '☐ milk\n✓ bread' && plainText('- [ ] milk') === '☐ milk');
check('plainText keeps code blocks as text', plainText('run:\n```sh\nnpm i\n```') === 'run:\nnpm i');
check('plainText drops a rule', plainText('a\n---\nb') === 'a\nb');
check('plainText hides each spoiler', plainText('the ||killer|| is ||**the** butler||') === `the ${SPOILER_MASK} is ${SPOILER_MASK}`);
check('plainText hides a spoiler that is the whole text', plainText('||secret||') === SPOILER_MASK);
check('plainText hides a spoiler in a list and in a table', plainText('- ||a||\n\n| x | ||b|| |\n|---|---|') === `${SPOILER_MASK}\nx | ${SPOILER_MASK}`);
check('plainText leaves lone bars alone', plainText('a || b') === 'a || b');
// linksOf: what the chat's Links list shows
check('linksOf finds the links the chat draws', linksOf('see https://a.example/x and cha7.pages.dev').join() === 'https://a.example/x,https://cha7.pages.dev');
check('linksOf leaves out a link inside a spoiler', linksOf('||https://a.example/secret|| https://b.example').join() === 'https://b.example');
check('linksOf: [text](address) once, mail left out, lists and tables read', linksOf('[**a** b](https://a.example/1) [m](mailto:a@b.example)\n- https://a.example/2\n\n| https://a.example/3 |\n|---|').join() === 'https://a.example/1,https://a.example/2,https://a.example/3');

// ---------- Pasted HTML as Markdown ----------
{
  type Kid = HNode | string;
  const el = (name: string, attrs: Record<string, string>, ...kids: Kid[]): HNode => {
    const childNodes = kids.map((k): HNode => (typeof k === 'string' ? { nodeType: 3, nodeName: '#text', childNodes: [], textContent: k } : k));
    return { nodeType: 1, nodeName: name.toUpperCase(), childNodes, textContent: childNodes.map((c) => c.textContent ?? '').join(''), getAttribute: (n) => attrs[n] ?? null };
  };
  const h = (name: string, ...kids: Kid[]) => el(name, {}, ...kids);
  const md = (...kids: Kid[]) => mdFromNode(h('body', ...kids));
  const pm = (name: string, got: string | null, want: string | null) => {
    check(`paste: ${name}`, got === want);
    if (got !== want) console.log(`      got:  ${JSON.stringify(got)}\n      want: ${JSON.stringify(want)}`);
  };
  pm('no formatting: nothing to do', md(h('span', 'just '), h('div', 'text')), null);
  pm('bold, italic, strike, code', md(h('p', 'a ', h('strong', 'big'), ' ', h('em', 'soft'), ' ', h('del', 'gone'), ' ', h('code', 'x*y'), ' deal')), 'a **big** *soft* ~~gone~~ `x*y` deal');
  pm('spaces move out of the marks', md(h('p', 'a', h('b', ' big '), 'deal')), 'a **big** deal');
  pm('bold in bold is one bold', md(h('p', h('strong', 'a ', h('b', 'b')))), '**a b**');
  pm('code with a backtick', md(h('p', h('code', 'a`b'))), '``a`b``');
  pm('paragraphs and headings', md(h('h2', h('strong', 'Plan')), h('p', 'One.'), h('p', 'Two.')), '## Plan\n\nOne.\n\nTwo.');
  pm('lines of plain containers', md(h('div', 'a'), h('div', h('b', 'b'))), 'a\n**b**');
  pm('a line break', md(h('p', 'a', h('br'), h('i', 'b'))), 'a\n*b*');
  pm('lists, nested', md(h('ul', h('li', 'a', h('ol', h('li', 'x'), h('li', 'y'))), h('li', h('p', 'b')))), '- a\n  1. x\n  2. y\n- b');
  pm('a numbered list keeps its start', md(el('ol', { start: '4' }, h('li', 'a'), h('li', 'b'))), '4. a\n5. b');
  pm('tasks', md(h('ul', h('li', el('input', { type: 'checkbox' }), ' milk'), h('li', el('input', { type: 'checkbox', checked: '' }), ' bread'))), '- [ ] milk\n- [x] bread');
  pm('a quote', md(h('blockquote', h('p', 'a'), h('p', 'b'))), '> a\n>\n> b');
  pm('a code block with its language, the Copy button left out', md(h('pre', h('div', 'python', h('button', 'Copy')), el('code', { class: 'language-python' }, 'x = 1\n  y = `2`\n'))), '```python\nx = 1\n  y = `2`\n```');
  pm('a code block that holds a fence', md(h('pre', '```\nx\n```')), '````\n```\nx\n```\n````');
  pm('a link', md(h('p', 'the ', el('a', { href: 'https://example.com/a(b)' }, 'docs'), '.')), 'the [docs](https://example.com/a%28b%29).');
  pm('a link whose text is its address', md(h('p', el('a', { href: 'https://example.com/' }, 'example.com'), ' ', h('b', 'x'))), 'https://example.com/ **x**');
  pm('a javascript: link is its text', md(h('p', el('a', { href: 'javascript:alert(1)' }, 'click'), ' ', h('b', 'x'))), 'click **x**');
  pm('a rule', md(h('p', 'a'), h('hr'), h('p', h('b', 'b'))), 'a\n\n---\n\n**b**');
  pm(
    'a table',
    md(h('table', h('thead', h('tr', h('th', 'a'), el('th', { style: 'text-align: right' }, 'b'))), h('tbody', h('tr', h('td', '1'), h('td', h('code', 'x|y')))))),
    '| a | b |\n| --- | --: |\n| 1 | `x\\|y` |',
  );
  pm('Google Docs: its outer <b> is not bold', md(el('b', { style: 'font-weight:normal;' }, h('p', 'a ', h('i', 'b')), h('p', 'c'))), 'a *b*\n\nc');
  pm('scripts and styles are left out', md(h('p', h('b', 'a'), h('script', 'alert(1)'), h('style', 'p{}'))), '**a**');
  // What is pasted is drawn as it was copied.
  const back = md(h('h1', 'T'), h('p', 'Do ', h('strong', 'this'), ':'), h('ol', h('li', 'a ', h('code', 'b')), h('li', el('a', { href: 'https://example.com/x' }, 'docs'))), h('table', h('tr', h('th', 'k'), h('th', 'v')), h('tr', h('td', '1'), h('td', h('code', 'a|b')))));
  check('paste: the Markdown reads back as the same blocks', fmt(back ?? '') === '<h1 :T> ⏎ :Do |B:this|:: ⏎ <ol 1(:a |{b}) 2([docs(example.com)])> ⏎ <t, :k¦:v / :1¦{a|b}>');
}


// Link cleaning: known trackers and AMP wrappers go, the page's own parameters stay
const cl = (a: string, b: string, name: string) => check(name, cleanLinks(a) === b);
cl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&si=abc&feature=share', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'YouTube keeps the video, drops si and feature');
cl('see https://example.com/a?utm_source=x&utm_medium=y&id=5 now', 'see https://example.com/a?id=5 now', 'utm_* dropped, other parameters and text kept');
cl('https://www.google.com/amp/s/www.bbc.com/news/x?utm_campaign=z', 'https://www.bbc.com/news/x', 'Google AMP link becomes the page');
cl('https://www-theguardian-com.cdn.ampproject.org/c/s/www.theguardian.com/world/x?amp=1', 'https://www.theguardian.com/world/x', 'AMP cache link becomes the page');
cl('https://www.google.com/amp/s/news.example/story/amp/', 'https://news.example/story/', 'trailing /amp dropped behind an AMP wrapper');
const same = (a: string, name: string) => cl(a, a, name);
for (const x of ['https://en.wikipedia.org/wiki/Amp', 'https://www.reddit.com/r/amp', 'https://github.com/someone/amp', 'https://www.npmjs.com/package/amp/', 'https://news.example/story/amp/']) same(x, `/amp can be the page itself: ${x}`);
cl('https://news.example/story?amp=1&id=2', 'https://news.example/story?id=2', 'amp=1 dropped');
cl('https://news.example/story?outputType=amp', 'https://news.example/story', 'outputType=amp dropped');
same('https://a.example/report?outputType=pdf', 'outputType=pdf is the page');
same('https://shop.example/guitars?amp=fender', 'amp=fender is the page');
// Instagram and TikTok: only a post or a person needs no query
same('https://www.tiktok.com/search?q=cats&t=170', 'TikTok search kept');
same('https://ads.tiktok.com/help/article?aid=100&lang=en', 'another TikTok site kept');
same('https://l.instagram.com/?u=https%3A%2F%2Fexample.com%2Fa&e=AT0', 'Instagram redirect kept');
same('https://www.instagram.com/explore/search/keyword/?q=cats', 'Instagram search kept');
same('https://www.instagram.com/accounts/login/?next=%2Fnasa%2F', 'Instagram login kept');
cl('https://www.tiktok.com/search?q=cats&is_from_webapp=1', 'https://www.tiktok.com/search?q=cats', 'TikTok search: the known trackers go');
cl('https://www.tiktok.com/@a?lang=en&new=1', 'https://www.tiktok.com/@a', 'TikTok person: the whole query goes');
cl('https://vm.tiktok.com/ZMabc/?k=1', 'https://vm.tiktok.com/ZMabc/', 'TikTok short link: the whole query goes');
cl('https://www.instagram.com/nasa?igsh=1&utm_source=qr', 'https://www.instagram.com/nasa', 'Instagram person: the trackers go');
for (const x of ['consent/?flow=1', 'emailsignup?next=/x', 'qr?x=1', 'challenge/?next=/x', 'accounts/password/reset/?token=a']) same(`https://www.instagram.com/${x}`, `Instagram page kept: ${x}`);
same('https://help.instagram.com/1234?helpref=faq', 'Instagram help kept');
same('https://www.tiktok.com/login?redirect_url=https%3A%2F%2Fwww.tiktok.com%2F', 'TikTok login kept');
cl('https://www.instagram.com/stories/nasa/123/?new=1', 'https://www.instagram.com/stories/nasa/123/', 'Instagram story: the whole query goes');
cl('https://www.instagram.com/p/Cabc/?new=1&img_index=3&igsh=x', 'https://www.instagram.com/p/Cabc/?img_index=3', 'Instagram post: which photo of it stays');
// The other parameters stay as they were written
cl('https://a.example/find?q=red%20shoes&utm_source=x', 'https://a.example/find?q=red%20shoes', '%20 stays %20');
cl('https://a.example/p?flag&utm_source=x', 'https://a.example/p?flag', 'a parameter without a value stays one');
cl('https://a.example/s?sig=a%2Fb~c%27&fbclid=1', 'https://a.example/s?sig=a%2Fb~c%27', 'a signature is not rewritten');
cl('https://a.example?utm_source=x', 'https://a.example', 'no / is added');
cl('https://a.example/\u00C4iti?utm_source=x#part', 'https://a.example/\u00C4iti#part', 'letters in the path and the part after # stay');
cl('https://a.example/?a=1&amp;utm_source=x&amp;b=2', 'https://a.example/?a=1&amp;b=2', 'copied with &amp;');
cl('https://a.example/?utm_source=x&amp;b=2', 'https://a.example/?b=2', 'copied with &amp;, the first one goes');
same('https://a.example/?a=%E0%A4%A&b=1', 'a broken % code is left alone');
cl('https://es.example/Espa\u00F1a?q=ni\u00F1o&fbclid=1', 'https://es.example/Espa\u00F1a?q=ni\u00F1o', 'letters such as \u00F1 stay letters, in the path and the query');
cl('https://m\u00FCnchen.example/x?fbclid=1', 'https://m\u00FCnchen.example/x', 'also in the name of the site');
cl('https://www.google.com/amp/s/es.example/espa\u00F1a/amp?utm_source=x&q=\u00FC#\u00F1', 'https://es.example/espa\u00F1a/?q=\u00FC#\u00F1', 'also behind an AMP wrapper');
// Typed without https://, with another address inside
cl('example.com/go?u=https://b.example/x&utm_source=y', 'example.com/go?u=https://b.example/x', 'bare, an address in its query: cleaned');
cl('example.com/go?fbclid=1&u=https://b.example/x', 'example.com/go?u=https://b.example/x', 'bare, the tracker before the address');
cl('web.archive.org/web/2020/https://b.example/x?utm_source=y', 'web.archive.org/web/2020/https://b.example/x', 'bare, an address in its path: cleaned');
// A bare address with other letters: never a link to what is left of it
check('espa\u00F1a.com is not a link to a.com', links('espa\u00F1a.com/x').length === 0 && links('espan\u0303a.com').length === 0 && links('see m\u00FCnchen.de now').length === 0);
check('example.co\u00F1 is not a link to example.co', links('example.co\u00F1').length === 0);
check('with https:// it is one', links('https://espa\u00F1a.com/x')[0] === 'https://espa\u00F1a.com/x');
check('an emoji may touch an address', links('\u2764\uFE0Fexample.com')[0] === 'https://example.com');
check('text in another script may touch an address', links('\u770Bexample.com')[0] === 'https://example.com');
// What follows a link is never taken along
cl('[a](https://a.example/?fbclid=1)[b](https://b.example/?fbclid=2)!', '[a](https://a.example/)[b](https://b.example/)!', 'two links side by side');
cl('(https://a.example/?fbclid=1)and more', '(https://a.example/)and more', 'text right behind a bracket');
cl('https://a.example/?fbclid=1,https://b.example/?x=1&fbclid=2', 'https://a.example/,https://b.example/?x=1', 'two links with a comma');
cl('||https://a.example/?fbclid=1|| and ||x||', '||https://a.example/|| and ||x||', 'a spoiler stays closed');
cl('||https://a.example/?fbclid=1||.', '||https://a.example/||.', 'a spoiler stays closed, at the end');
cl('| a | b |\n| - | - |\n|https://a.example/?fbclid=1|text|', '| a | b |\n| - | - |\n|https://a.example/|text|', "a table's cells stay");
cl('x|https://a.example/?utm_campaign=a|b&id=1', 'x|https://a.example/?id=1', 'outside a table a | can be in a value');
cl('[https://a.example/?fbclid=1](https://b.example/?fbclid=2)', '[https://a.example/](https://b.example/)', 'a link whose text is a link');
cl('**https://a.example/?fbclid=1**', '**https://a.example/**', 'bold stays closed');
cl('https://a.example/wiki/Foo_(bar)?fbclid=1', 'https://a.example/wiki/Foo_(bar)', 'brackets in the address stay');
{
  const t0 = Date.now();
  for (const x of ['](https://', '|https://a.b/?fbclid=1|', ')https://', '(https://a.b/?fbclid=1)', ',https://', '&utm_a=1']) cleanLinks(`https://a.b/?${x.repeat(6000)}`);
  check(`link cleaning: a long odd text takes no time (${Date.now() - t0} ms)`, Date.now() - t0 < 1500);
}
cl('example.com/page?fbclid=IwAR0', 'example.com/page', 'a bare link stays bare');
cl('https://www.google.com/search?q=cha7', 'https://www.google.com/search?q=cha7', 'search query kept');
// Only the real domain counts, never a look-alike with the name in front of someone else's.
cl('https://www.google.co.uk/amp/s/www.bbc.com/news/x', 'https://www.bbc.com/news/x', 'Google AMP: a country domain (co.uk) is Google');
cl('https://www.google.com.br/amp/s/www.bbc.com/news/x', 'https://www.bbc.com/news/x', 'Google AMP: a country domain (com.br) is Google');
cl('https://google.scam.com/amp/s/www.bbc.com/news/x', 'https://google.scam.com/amp/s/www.bbc.com/news/x', 'google.scam.com is not Google: no AMP unwrap');
cl('https://google.com.scam.net/amp/s/www.bbc.com/news/x', 'https://google.com.scam.net/amp/s/www.bbc.com/news/x', 'google.com.scam.net is not Google');
cl('https://www.amazon.de/dp/B0?tag=x-21&ref=y', 'https://www.amazon.de/dp/B0', 'Amazon country domain: tag and ref dropped');
cl('https://www.amazon.co.uk/dp/B0?tag=x-21', 'https://www.amazon.co.uk/dp/B0', 'Amazon co.uk: tag dropped');
cl('https://amazon.scam.com/dp/B0?tag=x&ref=y', 'https://amazon.scam.com/dp/B0?tag=x&ref=y', 'amazon.scam.com is not Amazon: its query stays');
cl('https://notamazon.com/dp/B0?tag=x', 'https://notamazon.com/dp/B0?tag=x', 'notamazon.com is not Amazon');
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
  const spans = spansOf(formatText(trick));
  check('bidi: an override inside a link is gone from what is shown and from the address', spans.length === 1 && spans[0].href === 'https://evil.com/elpmaxe.doog//:sptth' && spans[0].text === spans[0].href);
  const all = ['061C', '200E', '200F', '202A', '202B', '202C', '202D', '202E', '2066', '2067', '2068', '2069'].map((h) => String.fromCodePoint(parseInt(h, 16)));
  const noisy = all.map((c) => `a${c}`).join('') + ' b';
  check('bidi: every direction control is taken out of drawn text', spansOf(formatText(noisy)).map((p) => p.text).join('') ==='a'.repeat(all.length) + ' b');
  check('bidi: also in the one-line summary, with and without formatting', plainText(`x${RLO}y`) === 'xy' && plainText(`*x${RLO}y*`) === 'xy');
  check('bidi: also in code and behind a spoiler', spansOf(formatText('`a' + RLO + 'b`'))[0].text === 'ab' && spansOf(formatText('||a' + RLO + 'b||'))[0].text === 'ab');
  check('bidi: linkify alone drops them too', linkify(`see ${RLO}https://a.example/x`).map((p) => p.text).join('') === 'see https://a.example/x');
  check('bidi: the list of links has the real address', linksOf(`https://a.example/${RLO}x`).join() === 'https://a.example/x');
  check('bidi: a control between a link and its tail cannot hide the tail', links('https://a.example' + RLO + '.evil.example/x')[0] === 'https://a.example.evil.example/x');
  check('bidi: right-to-left letters themselves stay', spansOf(formatText('\u05E9\u05DC\u05D5\u05DD abc'))[0].text ==='\u05E9\u05DC\u05D5\u05DD abc');
  check('bidi: stripBidi leaves other text alone', stripBidi('plain \u200D text') === 'plain \u200D text');
}

// ---------- How a link is shown (shortLink): only the drawn text, never the address ----------
{
  check('short: https://www. goes', shortLink('https://www.tiktok.com/@x/video/1') === 'tiktok.com/@x/video/1');
  check('short: http:// and www. go', shortLink('http://www.example.com/a?b=1#c') === 'example.com/a?b=1#c');
  check('short: https:// without www', shortLink('https://x.com/a/status/1') === 'x.com/a/status/1');
  check('short: a lone end slash goes', shortLink('https://www.example.com/') === 'example.com');
  check('short: a path keeps its end slash', shortLink('https://example.com/a/') === 'example.com/a/');
  check('short: a bare address stays', shortLink('cha7.pages.dev/x') === 'cha7.pages.dev/x');
  check('short: www. stays when nothing with a dot is left', shortLink('https://www.localhost:8788/') === 'www.localhost:8788');
  check('short: "www" as part of a name stays', shortLink('https://wwwfoo.com/') === 'wwwfoo.com');
  check('short: upper case scheme', shortLink('HTTPS://WWW.Example.com/A') === 'Example.com/A');
  check('short: the address of a link is never touched', linkify('see https://www.example.com/a ok').some((p) => p.kind === 'link' && p.href === 'https://www.example.com/a'));
  check('short: plainText keeps the whole address', plainText('see https://www.example.com/a **now**') === 'see https://www.example.com/a now');
}

// ---------- Big emoji: a message of only 1 to 3 emoji ----------
{
  const SMILE = '\u{1F600}';
  const THUMB_TONE = '\u{1F44D}\u{1F3FD}'; // thumbs up, medium skin tone
  const FAMILY = '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}'; // man, woman, girl, boy joined
  const FLAG_ES = '\u{1F1EA}\u{1F1F8}';
  const SCOTLAND = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}';
  const RAINBOW = '\u{1F3F3}️‍\u{1F308}';
  const HEART = '❤️';
  const KEYCAP = '1️⃣';
  const HASHCAP = '#️⃣';
  // Both ways of counting must agree: the browser's (Intl.Segmenter) and the pattern used without it.
  const big = (name: string, text: string, want: number) => {
    const a = bigEmoji(text);
    const b = bigEmoji(text, false);
    check(`emoji: ${name}`, a === want && b === want);
    if (a !== want || b !== want) console.log(`      got: ${a} (segmenter), ${b} (pattern); want: ${want}`);
  };
  big('one', SMILE, 1);
  big('one, with spaces and a line break around it', ` \n${SMILE} `, 1);
  big('two are text', SMILE + SMILE, 0);
  big('three are text', ` ${SMILE} ${HEART}\n${SMILE} `, 0);
  big('four are text', SMILE.repeat(4), 0);
  big('a skin tone is one', THUMB_TONE, 1);
  big('a joined family is one', FAMILY, 1);
  big('a family, a flag and a keycap are three: text', `${FAMILY}${FLAG_ES}${KEYCAP}`, 0);
  big('a flag is one', FLAG_ES, 1);
  big('two flags are text', FLAG_ES + FLAG_ES, 0);
  big('a flag made of tags is one', SCOTLAND, 1);
  big('a joined flag is one', RAINBOW, 1);
  big('half a flag is text', '\u{1F1EA}', 0);
  big('a heart drawn as an emoji', HEART, 1);
  big('a keycap', KEYCAP, 1);
  big('a # keycap', HASHCAP, 1);
  big('a digit is text', '1', 0);
  big('# is text', '#', 0);
  big('digits and signs are text', '12 # *', 0);
  big('"ok :)" is text', 'ok :)', 0);
  big('a smiley of signs is text', ':)', 0);
  big('an emoji with a word is text', `${SMILE} ok`, 0);
  big('an emoji with a digit is text', `${SMILE}1`, 0);
  big('text signs stay small', '©', 0);
  big('a text heart (no emoji form asked) stays small', '❤', 0);
  big('a mark stacked on an emoji is text', `${SMILE}́`, 0);
  big('empty and blank', '', 0);
  big('only spaces', '  \n ', 0);
  big('a long text is not looked at', SMILE + ' '.repeat(200), 0);
  check('emoji: formatting leaves such a text alone', plainText(`${SMILE} ${FAMILY}`) === `${SMILE} ${FAMILY}`);
}

// ---------- Site labels (siteLabel): from the address alone ----------
{
  const sl = (href: string, want: string | null) => {
    const got = siteLabel(href);
    check(`label: ${href} -> ${want}`, got === want);
    if (got !== want) console.log(`      got: ${JSON.stringify(got)}`);
  };
  sl('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'YouTube · dQw4w9WgXcQ');
  sl('https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=10', 'YouTube · dQw4w9WgXcQ');
  sl('https://youtu.be/dQw4w9WgXcQ', 'YouTube · dQw4w9WgXcQ');
  sl('https://youtube.com/shorts/abc123XYZ_-', 'YouTube · abc123XYZ_-');
  sl('https://www.youtube.com/live/abc123', 'YouTube · abc123');
  sl('https://www.youtube.com/playlist?list=PL123', 'YouTube · PL123');
  sl('https://www.youtube.com/@veritasium', 'YouTube · @veritasium');
  sl('https://www.youtube.com/@veritasium/videos', 'YouTube · @veritasium');
  sl('https://www.youtube.com/watch', null);
  sl('https://www.youtube.com/', null);
  sl('https://www.youtube.com/feed/subscriptions', null);
  sl('https://www.youtube.com/@%D0%B8%D0%BC%D1%8F', null);
  sl('https://x.com/jack/status/20', 'X · @jack');
  sl('https://twitter.com/jack/status/20/photo/1', 'X · @jack');
  sl('https://mobile.twitter.com/jack', 'X · @jack');
  sl('https://x.com/jack', 'X · @jack');
  for (const page of ['home', 'search?q=cha7', 'explore', 'i/flow/login', 'settings/account', 'Notifications', 'hashtag/x', 'intent/post?text=hi']) sl(`https://x.com/${page}`, null);
  sl('https://x.com/jack/followers', null);
  sl('https://x.com/a-b', null);
  sl('https://x.com/this_name_is_far_too_long', null);
  sl('https://www.tiktok.com/@some.user/video/7300000000000000000', 'TikTok · @some.user');
  sl('https://www.tiktok.com/@some.user', 'TikTok · @some.user');
  sl('https://vm.tiktok.com/ZMabcdef/', 'TikTok');
  sl('https://www.tiktok.com/t/ZTabcdef/', 'TikTok');
  sl('https://www.tiktok.com/explore', null);
  sl('https://www.tiktok.com/@some.user/video/not-a-number', null);
  sl('https://www.instagram.com/reel/Df4cyEaOHzZ/', 'Instagram · Df4cyEaOHzZ');
  sl('https://www.instagram.com/p/Cabc123/', 'Instagram · Cabc123');
  sl('https://www.instagram.com/nasa/', 'Instagram · @nasa');
  sl('https://www.instagram.com/nasa/reel/Df4cyEaOHzZ/', 'Instagram · Df4cyEaOHzZ');
  for (const page of ['explore/', 'explore/tags/x/', 'accounts/login/', 'direct/inbox/', 'reels/', 'stories/nasa/123/', 'p/', 'about']) sl(`https://www.instagram.com/${page}`, null);
  sl('https://www.threads.com/@zuck/post/Dfcs9VNFjtC', 'Threads · @zuck');
  sl('https://www.threads.net/@zuck', 'Threads · @zuck');
  sl('https://www.threads.net/search?q=x', null);
  check('label: two videos never read the same', siteLabel('https://youtu.be/aaaaaaaaaaa') !== siteLabel('https://youtu.be/bbbbbbbbbbb'));
  for (const x of ['https://www.youtube.com/watch?v=Call%20now', 'https://www.youtube.com/watch', 'https://www.youtube.com/watch?v=', `https://youtu.be/${'a'.repeat(41)}`, 'https://www.instagram.com/p/a%20b/']) sl(x, null);
  sl('https://www.threads.com/share/_hJMasPrM', 'Threads · _hJMasPrM');
  sl('https://www.threads.com/share/', null);
  check('a Threads share link loses its query', cleanLinks('https://www.threads.com/share/_hJMasPrM?xmt=abc') === 'https://www.threads.com/share/_hJMasPrM');
  sl('https://www.imdb.com/title/tt38973703/', 'IMDb · tt38973703');
  sl('https://m.imdb.com/name/nm0000123/', 'IMDb · nm0000123');
  sl('https://www.imdb.com/chart/top/', null);
  sl('https://imdb.com.evil.example/title/tt38973703/', null);
  check('IMDb: the ref_ tracker goes', cleanLinks('https://www.imdb.com/title/tt38973703/?ref_=ext_shr_lnk') === 'https://www.imdb.com/title/tt38973703/');
  sl('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT', 'Spotify · 4cOdK2wGLETKBW3PvgPWqT');
  sl('https://open.spotify.com/intl-es/album/1DFixLWuPkv3KT3TnV35m3', 'Spotify · 1DFixLWuPkv3KT3TnV35m3');
  for (const kind of ['playlist', 'episode', 'artist', 'show']) sl(`https://open.spotify.com/${kind}/abc123`, `Spotify · abc123`);
  sl('https://open.spotify.com/search/abc', null);
  sl('https://spotify.com/track/abc', null);
  sl('https://github.com/sveltejs/svelte', 'GitHub · sveltejs/svelte');
  sl('https://github.com/sveltejs/svelte/issues/123', 'GitHub · sveltejs/svelte #123');
  sl('https://github.com/sveltejs/svelte/pull/45#discussion_r1', 'GitHub · sveltejs/svelte #45');
  sl('https://github.com/sveltejs/svelte/blob/main/README.md', null);
  sl('https://github.com/sveltejs/svelte/issues', null);
  sl('https://github.com/sveltejs', null);
  for (const page of ['settings/profile', 'orgs/x', 'features/copilot', 'login/oauth', 'Marketplace/actions', 'search/advanced']) sl(`https://github.com/${page}`, null);
  sl('https://gist.github.com/someone/abcdef', null);
  sl('https://www.google.com/maps/place/Madrid/@40.4,-3.7,12z', 'Maps');
  sl('https://maps.google.com/?q=40.4,-3.7', 'Maps');
  sl('https://maps.app.goo.gl/AbCdEf123', 'Maps');
  sl('https://goo.gl/maps/AbCdEf123', 'Maps');
  sl('https://maps.apple.com/?ll=40.4,-3.7', 'Maps');
  sl('https://www.google.com/search?q=maps', null);
  sl('https://goo.gl/abc', null);
  sl('https://www.reddit.com/r/privacy/comments/abc/some_title/', 'Reddit · r/privacy');
  sl('https://old.reddit.com/r/privacy', 'Reddit · r/privacy');
  sl('https://www.reddit.com/user/some-one', 'Reddit · u/some-one');
  sl('https://www.reddit.com/r/', null);
  sl('https://www.reddit.com/settings', null);
  // A host that only looks like the site is not the site.
  for (const fake of [
    'https://evil-x.com/jack',
    'https://x.com.example/jack',
    'https://notx.com/jack',
    'https://x.com.evil.example/jack/status/1',
    'https://x.com@evil.example/jack',
    'https://evil.example/x.com/jack',
    'https://evil.example/?u=https://x.com/jack',
    'https://x.com:8443/jack',
    'https://sub.x.com/jack',
    'https://youtube.com.evil.example/watch?v=1',
    'https://myyoutube.com/watch?v=1',
    'https://github.com.evil.example/a/b',
    'https://xn--80a.com/jack', // a Cyrillic letter that looks like a Latin one
    'https://instagram.com.co/nasa',
  ])
    sl(fake, null);
  // A name from the path can't bring words of its own into a label.
  sl('https://x.com/%20Official%20Support', null);
  sl('https://www.instagram.com/nasa%20%C2%B7%20verified', null);
  sl('https://www.tiktok.com/@a%E2%80%AEb', null);
  sl('https://github.com/a/b%20%23999', null);
  sl('https://github.com/a/..', null);
  sl(`https://www.instagram.com/${'a'.repeat(31)}`, null);
  sl('javascript:alert(1)', null);
  sl('not a link', null);
  check('label: shownLink uses the label, else the short address', shownLink('https://x.com/jack/status/20', 'https://x.com/jack/status/20') === 'X · @jack' && shownLink('x.com/home', 'https://x.com/home') === 'x.com/home');
  check('label: a bare address gets its label too', shownLink('youtu.be/dQw4w9WgXcQ', 'https://youtu.be/dQw4w9WgXcQ') === 'YouTube · dQw4w9WgXcQ');
  check('label: the message keeps the address', plainText('see https://x.com/jack/status/20 **now**') === 'see https://x.com/jack/status/20 now' && linksOf('https://x.com/jack/status/20').join() === 'https://x.com/jack/status/20');
}

// ---------- Long links cut in the middle (cutLink) ----------
{
  const cut = (name: string, got: string, want: string) => {
    check(`cut: ${name}`, got === want);
    if (got !== want) console.log(`      got:  ${JSON.stringify(got)}\n      want: ${JSON.stringify(want)}`);
  };
  check('cut: the limit', LINK_MAX === 48);
  cut('the first and the last part stay', cutLink('example.com/very/long/path/to/article-name', 40), 'example.com/very/…/article-name');
  cut('a long path', cutLink('example.com/news/2026/12/06/world/europe/some-article-name'), 'example.com/news/…/some-article-name');
  cut('short links are untouched', cutLink('example.com/very/long/path/to/article-name'), 'example.com/very/long/path/to/article-name');
  cut('exactly at the limit: untouched', cutLink('example.com/' + 'a/'.repeat(18)), 'example.com/' + 'a/'.repeat(18));
  cut('no path: untouched', cutLink('example.com'), 'example.com');
  const longHost = 'a-very-long-subdomain-name.of-another-long-name.example.com';
  cut('the host is never cut', cutLink(longHost), longHost);
  cut('the host is never cut, the path after it is', cutLink(`${longHost}/one/two/three/four`), `${longHost}/one/…/four`);
  check('cut: the host is whole in every result', [`${longHost}/${'x'.repeat(80)}`, `${longHost}?q=${'x'.repeat(80)}`, `${longHost}#${'x'.repeat(80)}`].every((s) => cutLink(s).startsWith(longHost) && cutLink(s).length < s.length));
  cut('one very long segment: its end', cutLink('example.com/this-is-one-very-long-segment-without-any-slash-in-it'), 'example.com/…-any-slash-in-it');
  cut('a long query: its end', cutLink('example.com/search?q=some+long+query&page=2&sort=newest&lang=en'), 'example.com/search?…t=newest&lang=en');
  cut('a query right after the host', cutLink('example.com?token=abcdefghijklmnopqrstuvwxyz0123456789ABCDEF'), 'example.com?…0123456789ABCDEF');
  cut('a long first segment is not kept', cutLink('example.com/a-first-segment-that-is-quite-long-indeed/and/more/end'), 'example.com/…/end');
  cut('an end slash stays with the last part', cutLink('example.com/one/two/three/four/five/six/seven/last-part/'), 'example.com/one/…/last-part/');
  cut('nothing to leave out: untouched', cutLink('example.com/first-segment-of-twenty4/last-segment-of-twenty4x'), 'example.com/first-segment-of-twenty4/last-segment-of-twenty4x');
  check('cut: never longer than the link', ['a.io/' + 'b'.repeat(60), 'a.io/x/' + 'b'.repeat(60) + '/y', 'a.io/?' + 'b'.repeat(60), 'a.io/' + '\u{1F600}'.repeat(30)].every((s) => cutLink(s).length < s.length));
  check('cut: an emoji in the path is not split', !/[\uD800-\uDBFF]$|…[\uDC00-\uDFFF]/.test(cutLink('a.io/' + '\u{1F600}'.repeat(30) + 'x')));
  check('cut: shownLink cuts what has no label', shownLink('https://www.example.com/news/2026/12/06/world/europe/some-article-name', 'https://www.example.com/news/2026/12/06/world/europe/some-article-name') === 'example.com/news/…/some-article-name');
  check('cut: the address of the link is never touched', hrefs('https://www.example.com/news/2026/12/06/world/europe/some-article-name').join() === 'https://www.example.com/news/2026/12/06/world/europe/some-article-name');
}

// ---------- Tidy white space (tidyBlocks, shownBlocks): only what is drawn ----------
{
  const shown = (t: string) => showB(shownBlocks(t));
  const td = (name: string, text: string, want: string) => {
    const got = shown(text);
    check(`tidy: ${name}`, got === want);
    if (got !== want) console.log(`      got:  ${JSON.stringify(got)}\n      want: ${JSON.stringify(want)}`);
  };
  td('spaces and tabs at the end of lines go', 'a  \nb\t\nc \t ', ':a\nb\nc');
  td('one empty line stays', 'a\n\nb', ':a\n\nb');
  td('two empty lines are one', 'a\n\n\nb', ':a\n\nb');
  td('many empty lines are one', 'a\n\n\n\n\n\nb', ':a\n\nb');
  td('lines of only spaces are empty lines', 'a\n  \n\t\n   \nb', ':a\n\nb');
  td('empty lines before and after the message go', '\n\n  \na\n\n\n', ':a');
  td('the indent of the first line stays', '\n   a\n  b', ':   a\n  b');
  td('spaces inside a line stay', 'a   b    c', ':a   b    c');
  td('plain text is the same object of text', 'hola mundo', ':hola mundo');
  td('inline code is as typed', 'run `a  ` \nnow `  b  `', ':run |{a  }|:\nnow |{ b }');
  td('code at the end of a line keeps its spaces', 'x `  y  `', ':x |{ y }');
  td('a code block is as typed', '```\na  \n\n\n\nb\t\n```', '<pre:a  \n\n\n\nb\t>');
  td('a code block between text', 'a  \n\n\n\n```\nx  \n\n\n\ny\n```\n\n\n\nb  ', ':a ⏎ <pre:x  \n\n\n\ny> ⏎ :b');
  td('an unclosed code block is as typed', 'a\n```py\nx  \n\n\n\ny  ', ':a ⏎ <pre:py:x  \n\n\n\ny  >');
  td('a tilde fence too', '~~~\na  \n\n\n\nb\n~~~', '<pre:a  \n\n\n\nb>');
  td('a code block in a quote and in a list', '> ```\n> a  \n>\n>\n>\n> b\n> ```\n\n- x\n  ```\n  c  \n\n\n\n  d\n  ```', '<q <pre:a  \n\n\n\nb>> ⏎ <ul (:x ⏎ <pre:c  \n\n\n\nd>)>');
  td('with bold, links and a spoiler', '**a**  \n\n\n\nhttps://a.example/x  \n||s||  ', 'B:a|:\n\n|[https://a.example/x]|:\n|0~:s');
  td('paragraphs between blocks', '# T  \n\n\n\na  \n\n\n\nb  \n\n\n- c  \n\n\n\nend  ', '<h1 :T> ⏎ :a\n\nb ⏎ <ul (:c)> ⏎ :end');
  td('inside a list item and a quote', '- a  \n  b\n\n\n\n  c  \n> q  \n> r   ', '<ul (:a\nb\n\nc)> ⏎ <q :q\nr>');
  td('a table and a rule are left alone', '| a | b |\n|---|---|\n| 1 | 2 |\n\n\n\n---\n\n\n\nx  ', '<t, :a¦:b / :1¦:2> ⏎ <hr> ⏎ :x');
  // Same blocks as untidied text: tidying is done after parsing, so it can't change what the text is parsed as.
  for (const t of ['# T  \n- a  \n\n\n\n- b\n\n\n> q  \n\n1. x  \n   y  ', 'a | b  \n---|---  \n1 | 2  ', '- [ ] a  \n- [x] b  ', '```js  \nx\n```  ', '  \n\n# T\n\n\n']) {
    const kinds = (bs: Block[]): string => bs.map((b) => (b.kind === 'quote' ? `q(${kinds(b.blocks)})` : b.kind === 'list' ? `l(${b.items.map((it) => kinds(it.blocks)).join(';')})` : b.kind)).join(',');
    check(`tidy: same blocks as typed: ${JSON.stringify(t)}`, kinds(shownBlocks(t)) === kinds(formatText(t)));
  }
  check('tidy: formatText itself is not tidied', fmt('a  \n\n\n\nb  ') === ':a  \n\n\n\nb  ');
  check('tidy: tidyBlocks does not change the blocks it is given', (() => {
    const blocks = formatText('a  \n\n\n\nb  ');
    const before = showB(blocks);
    tidyBlocks(blocks);
    return showB(blocks) === before;
  })());
  check('tidy: a text too long to format is as typed', (() => {
    const long = 'a  \n\n\n\n'.repeat(6000);
    return showB(shownBlocks(long)) === `:${long}`;
  })());
  check('tidy: many spaces are tidied quickly', (() => {
    const t0 = Date.now();
    shownBlocks(' '.repeat(15_000) + 'x\n' + ' \n'.repeat(5000) + 'y');
    return Date.now() - t0 < 300;
  })());
  // The text is never changed: one-line summaries, links and copies come from the text as typed.
  for (const t of ['a  \n\n\n\nb  ', '  hola  ', 'a \n b', 'see https://www.example.com/news/2026/12/06/world/europe/some-article-name  \n\n\n\nok', '\u{1F600} \u{1F600}']) {
    check(`tidy: plainText returns the text as typed: ${JSON.stringify(t)}`, plainText(t) === t);
  }
  check('tidy: plainText of formatted text keeps its lines', plainText('**a**  \n\n\n\nb') === 'a  \n\n\n\nb');
}

// ---------- Links drawn short in one plain line (quotes, the chat list) ----------
check('shortLinks: a link in a line is drawn short', shortLinks('see https://www.example.com/a now') === 'see example.com/a now');
check('shortLinks: a known site gets its label', shortLinks('https://www.youtube.com/watch?v=abc123 !') === 'YouTube · abc123 !');
check('shortLinks: text without links is as it was', shortLinks('just words. more words') === 'just words. more words' && shortLinks('') === '');
check('shortLinks: a line that may be cut gives its last link no label', shortLinks('x https://youtu.be/abc', true) === 'x youtu.be/abc' && shortLinks('x https://youtu.be/abc') === 'x YouTube · abc');
check('shortLinks: a link cut with … keeps the …, without a label', shortLinks('https://9gag.com/gag/a…') === '9gag.com/gag/a…');
check('shortLinks: a long link is cut in the middle', shortLinks('https://example.com/very/long/path/to/some/article-name-here-ok').length <= LINK_MAX);

// ---------- Checklists (todo lists) ----------
check('todoText: every line with text becomes a task', todoText('milk\nbread') === '- [ ] milk\n- [ ] bread');
check('todoText: empty lines stay, a task stays a task', todoText('milk\n\n- [x] tea\n[ ] jam') === '- [ ] milk\n\n- [x] tea\n- [ ] jam');
check('todoText: a bullet or a number is not doubled', todoText('- milk\n* tea\n1. eggs') === '- [ ] milk\n- [ ] tea\n1. [ ] eggs');
check('todoText: what it makes is drawn as tasks', boxesOf(formatText(todoText('milk\n- bread\n1. eggs'))).join() === 'false,false,false');
check('toggleTask: ticks and unticks one line', toggleTask('- [ ] a\n- [x] b', 0) === '- [x] a\n- [x] b' && toggleTask('- [ ] a\n- [x] b', 1) === '- [ ] a\n- [ ] b');
check('toggleTask: a title and bare boxes', toggleTask('List\n[x] a\n[ ] b', 1) === 'List\n[x] a\n[x] b');
check('toggleTask: nothing to tick, or no such box', toggleTask('no boxes', 0) === null && toggleTask('- [ ] a', 1) === null && toggleTask('- [ ] a', -1) === null);
check('toggleTask: a box inside a code block is not counted, so nothing is switched', toggleTask('```\n- [ ] code\n```\n- [ ] real', 0) === null);
check('toggleTask: the rest of the text is untouched', toggleTask('  - [ ]  two  spaces\n**b**', 0) === '  - [x]  two  spaces\n**b**');
check('taskSummary: done of all, named by the first task', JSON.stringify(taskSummary('- [x] a\n- [ ] b\n- [ ] c')) === JSON.stringify({ done: 1, total: 3, first: 'a' }));
check('taskSummary: a title line names the list', taskSummary('Packing list\n[x] Water\n[ ] Map')?.first === 'Packing list' && taskSummary('Packing list\n[x] Water\n[ ] Map')?.total === 2);
check('taskSummary: other text is no checklist', taskSummary('hello') === null && taskSummary('- a\n- b') === null && taskSummary('# a\nb\n\n- [ ] c') === null && taskSummary('- [ ] a\n- b') === null);

// ---------- a text too long for one message goes as a text file (lib/longtext.ts) ----------
{
  const LIMIT = 10 * 1024;
  check('longText: a text at the limit fits, nothing is asked', longText('a'.repeat(LIMIT)) === null && longText('hola') === null && longText('') === null);
  const over = longText('a'.repeat(LIMIT + 1));
  check('longText: one byte over is offered as a file', over !== null && over.bytes === LIMIT + 1 && over.text.length === LIMIT + 1);
  check('longText: the question, with the size rounded up (never "10 KB")', over?.ask === 'Too long for one message (11 KB).');
  check('longText: the size is UTF-8 bytes, not characters', longText('ñ'.repeat(LIMIT / 2)) === null && longText('ñ'.repeat(LIMIT / 2 + 1))?.bytes === LIMIT + 2 && longText('😀'.repeat(LIMIT / 4 + 1))?.bytes === LIMIT + 4);
  check('longText: bigger texts say their size', longText('a'.repeat(300 * 1024))?.ask === 'Too long for one message (300 KB).');
  // Links are cleaned first, as in every message: the file holds what would have been sent.
  const tracked = `${'a'.repeat(LIMIT - 30)} https://a.example/x?utm_source=news`;
  check('longText: counted as it would be sent (a text that fits once its links are cleaned is not asked about)', cleanLinks(tracked).length <= LIMIT && tracked.length > LIMIT && longText(tracked) === null);
  const big = `${'a'.repeat(LIMIT)} https://a.example/x?utm_source=news`;
  check('longText: the file gets the cleaned text', longText(big)?.text === cleanLinks(big) && !longText(big)!.text.includes('utm_source'));
  // A caption: asked before the composer clears anything, with the measure the send uses.
  check('longCaption: 2 KB fits', longCaption('a'.repeat(2048)) === '' && longCaption('') === '');
  check('longCaption: one byte more does not', longCaption('a'.repeat(2049)) === 'Caption is over 2 KB.');
  check('longCaption: counted in bytes, not characters', longCaption('ñ'.repeat(1024)) === '' && longCaption('ñ'.repeat(1025)) !== '' && longCaption('😀'.repeat(513)) !== '');
  const cap = `${'a'.repeat(2048 - 20)} https://a.example/x?utm_source=news`;
  check('longCaption: counted as it would be sent (links cleaned first)', cap.length > 2048 && longCaption(cap) === '');
  const f = noteFile('año 😀\nline two');
  check('noteFile: note.txt, text/plain', f.name === 'note.txt' && f.name === NOTE_FILE_NAME && f.type === 'text/plain' && f.type === NOTE_FILE_TYPE);
  const bytes = new Uint8Array(await f.arrayBuffer());
  check('noteFile: the text as UTF-8, nothing added (no BOM)', new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) === 'año 😀\nline two' && bytes.length === 18 && f.size === 18);
  check('noteFile: a long text keeps every byte', noteFile(over!.text).size === LIMIT + 1);
}

// ---------- One long odd text never takes long ----------
// Reading a text takes time in step with its length, whatever is in it: a
// note is up to 1 MB. Each of these is 100,000 characters and read in a few
// milliseconds; the bound is far above that, for a slow machine.
{
  const N = 100_000;
  const BOUND_MS = 1500;
  const quick = (name: string, fn: () => unknown, ok: (r: any) => boolean = () => true) => {
    const t = performance.now();
    const r = fn();
    const ms = performance.now() - t;
    check(`quick: ${name} (${ms.toFixed(0)} ms)`, ms < BOUND_MS && ok(r));
  };
  const hrefs = (s: string) => linkify(s).filter((p) => p.kind === 'link').map((p) => p.text);
  quick('a link and many closing parentheses', () => hrefs(`https://a.example/${')'.repeat(N)}`), (r) => r.length === 1 && r[0] === 'https://a.example/');
  quick('a link, many dots, a letter', () => hrefs(`https://a.example/${'.'.repeat(N)}x`), (r) => r.length === 1 && r[0].length === N + 19);
  quick('a link and many dots', () => hrefs(`https://a.example/x${'.'.repeat(N)}`), (r) => r.join() === 'https://a.example/x');
  quick('many labels and no ending', () => hrefs('a.'.repeat(N / 2)), (r) => r.length === 0);
  quick('many labels, then an ending', () => hrefs(`${'a.'.repeat(N / 2)}com/x`), (r) => r.length === 1 && r[0].length === N + 5);
  quick('many labels with hyphens', () => hrefs('a-a.'.repeat(N / 4)), (r) => r.length === 0);
  quick('cleanLinks on the same', () => cleanLinks('a.'.repeat(N / 2)), (r) => r.length === N);
  const note = (s: string) => formatText(s, MAX_FORMAT_NOTE);
  quick('# and many spaces', () => note(`#${' '.repeat(N)}`), (r) => r.length === 1 && r[0].kind === 'p');
  quick('a heading, many spaces, a word', () => note(`# a${' '.repeat(N)}b`), (r) => r[0].kind === 'h' && r[0].spans[0].text.length === N + 2);
  quick('a heading, many spaces, closing #s', () => note(`# a${' '.repeat(N)}##`), (r) => r[0].kind === 'h' && r[0].spans[0].text === 'a');
  quick('plainText of the same', () => plainText(`# a${' '.repeat(N)}b`));
  quick('a row of dashes and many spaces under a row with |', () => note(`a|b\n-${' '.repeat(N)}x`), (r) => r.length === 2 && r[1].kind === 'list');
  quick('a fence line of many backticks with a line separator', () => note(`${'`'.repeat(N)}\u2028`), (r) => r[0].kind === 'p');
  quick('a fence line of many spaces with a line separator', () => note(`\`\`\`${' '.repeat(N)}\u2028x\ncode`), (r) => r[0].kind === 'p');
  quick('backtick runs of every length', () => note(Array.from({ length: 1400 }, (_, i) => '`'.repeat(i + 1)).join(' ')), (r) => r.length === 1);
  quick('joinLines: many spaces, no line break', () => joinLines(`${' '.repeat(N)}x`), (r) => r.length === N + 1);
  quick('todoText: a line of spaces with a line separator', () => todoText(`${' '.repeat(N)}\u2028x`), (r) => r.startsWith('- [ ] ') || r.includes('- [ ] '));

  // And what they read is what it was.
  eq('closing #s: only after a space', '# a #\n# b#\n# c ## #\n#  d  ##  ', '<h1 :a> ⏎ <h1 :b#> ⏎ <h1 :c ##> ⏎ <h1 :d>');
  eq('a title of #s only is no heading', '# ##\n# #', ':# ##\n# #');
  eq('a heading ends on something that shows', '# a\u00a0\n#\ta\t', ':# a\u00a0 ⏎ <h1 :a>');
  eq('a table whose row of dashes has spaces everywhere', ' a | b \n | :- |  -: | \n1|2', '<tl,r :a¦:b / :1¦:2>');
  eq('a code span closes at the next run of its length', '`a `` b` and ``c ` d`` and ```e', '{a `` b}|: and |{c ` d}|: and ```e');
  eq('an escaped backtick opens nothing, the next one does', '\\`a` b`', ':`a|{ b}');
  check('joinLines: a line break and the space around it is one space', joinLines('a \n\t b\n\nc  d\n') === 'a b c  d ');
  check('trimUrl: sentence punctuation and unpaired parentheses go', trimUrl('https://a.example/x_(y)).,') === 'https://a.example/x_(y)' && trimUrl('a.example/(x') === 'a.example/(x' && trimUrl('a.example/x))') === 'a.example/x');
  check('todoText: a line with a line separator is a task too', todoText('milk\u2028eggs') === '- [ ] milk\u2028eggs');
  check('bare addresses: the last ending wins, a label is at most 63 long', hrefs('a.com.b.io.xx x.co y.comx -ab.com.').join() === 'a.com.b.io,x.co' && hrefs(`${'a'.repeat(63)}.com ${'a'.repeat(64)}.com`).length === 1);
}

console.log(failures === 0 ? '\nAll text checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
