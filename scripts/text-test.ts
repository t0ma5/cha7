// Unit test for web/src/lib/text.ts (links), markdown.ts (formatting) and paste.ts (pasted HTML as Markdown).
// Run: node scripts/text-test.ts

import { cleanLinks, linkify, shortLink, stripBidi, trimUrl } from '../web/src/lib/text.ts';
import { MAX_FORMAT_LINE, SPOILER_MASK, formatText, linksOf, plainText, spansOf, type Block, type Span } from '../web/src/lib/markdown.ts';
import { mdFromNode, type HNode } from '../web/src/lib/paste.ts';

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

console.log(failures === 0 ? '\nAll text checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
