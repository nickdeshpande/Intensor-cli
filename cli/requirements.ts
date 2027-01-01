// Checks that what the user asked for is really in the project, and says what was not checked.
import fs from 'node:fs';
import path from 'node:path';

const LIBRARIES = [
  { name: 'GSAP', asked: /\bgsap\b/i, used: /["'](@gsap\/react|gsap(\/[^"']*)?)["']|<script[^>]+gsap/i },
  { name: 'Framer Motion', asked: /\bframer[\s-]?motion\b/i, used: /["'](framer-motion|motion\/react|motion)["']|<script[^>]+(framer-)?motion/i },
  { name: 'Three.js', asked: /\bthree\.?js\b/i, used: /["']three(\/[^"']*)?["']|<script[^>]+three/i },
  { name: 'Lenis', asked: /\blenis\b/i, used: /["'](lenis(\/[^"']*)?|@studio-freight\/lenis)["']|<script[^>]+lenis/i },
  { name: 'Lottie', asked: /\blottie\b/i, used: /["'](lottie-web|lottie-react|@lottiefiles\/[^"']+)["']|<script[^>]+lottie/i },
  { name: 'Anime.js', asked: /\banime\.?js\b/i, used: /["']animejs(\/[^"']*)?["']|<script[^>]+anime/i },
];

const NEGATED = /\b(no|not|without|don'?t|do not|never|avoid|remove)\s+(\w+\s+){0,2}$/i;

/** Libraries the request names (ignoring ones it says not to use). */
export function requestedLibraries(query: string): string[] {
  return LIBRARIES.filter((lib) => {
    const hit = lib.asked.exec(query);
    return hit !== null && !NEGATED.test(query.slice(0, hit.index));
  }).map((lib) => lib.name);
}

const SKIP = new Set(['node_modules', 'dist', 'build', 'out', 'vendor', 'coverage']);
const SOURCE = /\.(html?|[cm]?[jt]sx?|vue|svelte|astro|php|css|scss)$/i;
const WEB = /\.(html?|[jt]sx|vue|svelte|astro|css|scss)$/i;

function sourceFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string, depth: number) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (files.length >= 500 || e.name.startsWith('.') || SKIP.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 6) walk(full, depth + 1);
      } else if (SOURCE.test(e.name) && !/\.min\./.test(e.name) && fs.statSync(full).size < 500_000) {
        files.push(full);
      }
    }
  };
  walk(root, 0);
  return files;
}

/** Warnings to show after a turn that edited files. */
export function checkTurn(root: string, query: string, edited: string[]): string[] {
  if (edited.length === 0) return [];
  const libs = requestedLibraries(query);
  const web = edited.some((f) => WEB.test(f));
  if (libs.length === 0 && !web) return [];
  const files = sourceFiles(root).map((file) => ({ file, text: fs.readFileSync(file, 'utf8') }));
  const warnings: string[] = [];
  for (const lib of LIBRARIES.filter((l) => libs.includes(l.name))) {
    if (!files.some((f) => lib.used.test(f.text))) warnings.push(`You asked for ${lib.name}, but no file imports it.`);
  }
  if (web) {
    for (const { file } of files) {
      const name = path.basename(file);
      // Sass partials (_name.scss) are imported without the underscore and extension.
      if (!/\.(css|scss)$/i.test(name) || name.startsWith('_')) continue;
      if (!files.some((f) => f.file !== file && f.text.includes(name))) {
        warnings.push(`${path.relative(root, file)} does not appear to be imported by any file, so its styles may not apply.`);
      }
    }
    warnings.push('Not verified: Intensor has not viewed the page. Layout, styling, animation and mobile view are unchecked, even if marked done above.');
  }
  return warnings;
}
