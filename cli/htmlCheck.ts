// Offline checks after an HTML edit: missing local images and undefined Tailwind colour names.
import fs from 'node:fs';
import path from 'node:path';

const PALETTE = new Set(
  'slate gray zinc neutral stone red orange amber yellow lime green emerald teal cyan sky blue indigo violet purple fuchsia pink rose taupe mauve mist olive'.split(' ')
);

function problems(root: string, file: string, html: string): Set<string> {
  const found = new Set<string>();
  const dir = path.dirname(path.resolve(root, file));
  for (const [, , src] of html.matchAll(/<img\b[^>]*?\ssrc\s*=\s*(["'])(.*?)\1/gi)) {
    if (!src || /^([a-z][a-z0-9+.-]*:|\/\/|#)|[{}$]/i.test(src)) continue;
    let rel = src.split(/[?#]/)[0];
    try {
      rel = decodeURIComponent(rel);
    } catch {
      // keep the raw value
    }
    const target = rel.startsWith('/') ? path.join(root, rel) : path.resolve(dir, rel);
    if (!fs.existsSync(target)) found.add(`Missing image file: ${src}`);
  }
  // Only for Tailwind loaded in the page itself; otherwise colours may be defined in a config file elsewhere.
  if (/cdn\.tailwindcss\.com|@tailwindcss\/browser/.test(html)) {
    const uses = /(?<![\w-])(?:bg|text|border|ring|from|via|to|fill|stroke)-([a-z]+)-(?:50|950|[1-9]00)(?![\w-])/g;
    for (const [, name] of html.matchAll(uses)) {
      const defined = new RegExp(`(?<![\\w-])["']?${name}["']?\\s*:\\s*[{"'\\[]|--color-${name}\\b`).test(html);
      if (!PALETTE.has(name) && !defined) found.add(`Undefined Tailwind colour: ${name}-*`);
    }
  }
  return found;
}

/** Problems this edit introduced (ones already in the file are not reported). */
export function checkHtmlEdit(root: string, file: string, before: string, after: string): string[] {
  if (!/\.html?$/i.test(file)) return [];
  const old = problems(root, file, before);
  return [...problems(root, file, after)].filter((p) => !old.has(p));
}
