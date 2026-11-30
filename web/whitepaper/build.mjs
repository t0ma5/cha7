// Builds the white paper page: WHITEPAPER.md (repository root) -> dist/whitepaper.html,
// served at /whitepaper. Run by `npm run build` after the app.
//
// A small Markdown reader for what WHITEPAPER.md uses, no dependency:
// headings, paragraphs, lists (nested, with blocks inside), tables, fenced
// code, rules, **bold**, *italic*, `code` and links. Everything is escaped;
// the page has no script and uses the site's strict CSP (whitepaper.css
// from public/). Links into DOCS.md / README.md go to GitHub.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const REPO = 'https://github.com/t0ma5/cha7/blob/main/';

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** GitHub's heading anchors: lower case, punctuation dropped, spaces to dashes. */
export const slug = (s) =>
  s
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .trim()
    .replace(/ /g, '-');

function href(u) {
  if (/^https?:\/\//.test(u) || u.startsWith('#') || u.startsWith('/')) return u;
  if (u.startsWith('WHITEPAPER.md')) return u.slice('WHITEPAPER.md'.length) || '#';
  return REPO + u; // DOCS.md#x, README.md, cli/README.md…
}

function inline(text) {
  // Code spans and links are set aside first, so nothing inside them is formatted twice.
  const held = [];
  const hold = (html) => `\u0000${held.push(html) - 1}\u0000`;
  const anchor = (u, label) => {
    const h = href(u);
    const ext = /^https?:/.test(h) && !h.startsWith('https://cha7.pages.dev');
    return `<a href="${esc(h)}"${ext ? ' rel="noopener noreferrer"' : ''}>${label}</a>`;
  };
  let s = text.replace(/`([^`]+)`/g, (_, c) => hold(`<code>${esc(c)}</code>`));
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => hold(anchor(u, esc(t))));
  s = s.replace(/https?:\/\/[^\s<>]*[^\s<>.,;:)]/g, (u) => hold(anchor(u, esc(u))));
  s = esc(s);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=[\s.,;:!?)]|$)/g, '$1<em>$2</em>');
  // Held parts may sit inside bold: restored last, twice for a code span inside a link label.
  for (let k = 0; k < 2; k++) s = s.replace(/\u0000(\d+)\u0000/g, (_, n) => held[Number(n)]);
  return s;
}

const indentOf = (l) => l.match(/^ */)[0].length;
const isItem = (l) => /^\s*(?:[-*]|\d+\.) /.test(l);
const isTable = (l) => /^\s*\|/.test(l);

function blocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    if (/^```/.test(line.trim())) {
      const body = [];
      for (i++; i < lines.length && !/^```/.test(lines[i].trim()); i++) body.push(lines[i]);
      i++;
      out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    const h = /^(#{1,4}) (.*)$/.exec(line);
    if (h) {
      const level = h[1].length;
      const text = inline(h[2]);
      out.push(`<h${level} id="${slug(h[2])}">${text}</h${level}>`);
      i++;
      continue;
    }
    const img = /^\s*!\[([^\]]*)\]\(docs\/diagrams\/([a-z0-9-]+\.svg)\)\s*$/.exec(line);
    if (img) {
      out.push(`<figure><img src="/diagrams/${img[2]}" alt="${esc(img[1])}" loading="lazy"></figure>`);
      i++;
      continue;
    }
    if (/^-{3,}$/.test(line.trim())) {
      out.push('<hr>');
      i++;
      continue;
    }
    if (isTable(line)) {
      const rows = [];
      for (; i < lines.length && isTable(lines[i]); i++) rows.push(lines[i].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
      const [head, , ...body] = rows;
      out.push(
        `<div class="table"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${body
          .map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`)
          .join('')}</tbody></table></div>`,
      );
      continue;
    }
    if (isItem(line)) {
      const base = indentOf(line);
      const ordered = /^\s*\d+\. /.test(line);
      const items = [];
      while (i < lines.length && isItem(lines[i]) && indentOf(lines[i]) === base) {
        const first = lines[i].replace(/^\s*(?:[-*]|\d+\.) /, '');
        const body = [first];
        i++;
        // The item's own lines: indented deeper, or blank lines followed by such.
        while (i < lines.length) {
          const l = lines[i];
          if (l.trim() && indentOf(l) > base) body.push(l.slice(Math.min(indentOf(l), base + (ordered ? 3 : 2))));
          else if (!l.trim() && i + 1 < lines.length && lines[i + 1].trim() && indentOf(lines[i + 1]) > base) body.push('');
          else break;
          i++;
        }
        const inner = blocks(body);
        // A one-paragraph item has no <p>.
        items.push(inner.length === 1 && inner[0].startsWith('<p>') ? inner[0].slice(3, -4) : inner.join('\n'));
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${items.map((x) => `<li>${x}</li>`).join('\n')}</${tag}>`);
      continue;
    }
    const para = [];
    for (; i < lines.length && lines[i].trim() && !isItem(lines[i]) && !isTable(lines[i]) && !/^(#{1,4} |```|-{3,}$)/.test(lines[i].trim()); i++)
      para.push(lines[i].trim());
    out.push(`<p>${inline(para.join(' '))}</p>`);
  }
  return out;
}

const md = readFileSync(join(root, 'WHITEPAPER.md'), 'utf8').replace(/\r\n/g, '\n');
const body = blocks(md.split('\n')).join('\n');
const pdf = existsSync(join(here, '..', 'public', 'whitepaper.pdf'));
const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#0b0d12">
<meta name="description" content="cha7's security design: threat model, what the server and Cloudflare can and cannot see, the cryptography, honest limits, and a comparison with Signal, WhatsApp and Telegram.">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/whitepaper.css">
<title>cha7 white paper</title>
</head>
<body>
<nav class="top"><a class="home" href="/"><img src="/icon.svg" alt="" width="28" height="28"> cha7</a>${
  pdf ? '<a class="pdf" href="/whitepaper.pdf" download>Download PDF</a>' : ''
}<a href="https://github.com/t0ma5/cha7/blob/main/WHITEPAPER.md" rel="noopener noreferrer">On GitHub</a></nav>
<main>
${body}
</main>
</body>
</html>
`;
const dist = join(here, '..', 'dist');
if (!existsSync(dist)) throw new Error('Build the app first (dist/ is missing).');
// The diagrams (docs/diagrams/*.svg, also shown by GitHub in the Markdown files) are served at /diagrams/.
const diagrams = join(root, 'docs', 'diagrams');
mkdirSync(join(dist, 'diagrams'), { recursive: true });
for (const f of readdirSync(diagrams).filter((f) => f.endsWith('.svg'))) copyFileSync(join(diagrams, f), join(dist, 'diagrams', f));
writeFileSync(join(dist, 'whitepaper.html'), html);
console.log(`White paper: dist/whitepaper.html (${Math.round(html.length / 1024)} KB)${pdf ? ', with PDF' : ', no PDF yet (web/whitepaper/pdf.mjs)'}.`);
