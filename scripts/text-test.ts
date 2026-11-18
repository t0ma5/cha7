// Unit test for web/src/lib/text.ts. Run: node scripts/text-test.ts

import { formatText, linkify, trimUrl, type Span } from '../web/src/lib/text.ts';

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

console.log(failures === 0 ? '\nAll text checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
