import { useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import { api } from '../lib/api.ts';
import { Check, Code2, Copy, Download, Eye, FolderArchive, GitCompare, RotateCw, X } from 'lucide-react';

export interface ArtifactSandboxProps {
  artifact: { code: string; language: string; title?: string; previousCode?: string };
  onClose: () => void;
}

interface DiffLine {
  type: 'same' | 'add' | 'del';
  text: string;
}

function computeLineDiff(before: string, after: string): DiffLine[] {
  const a = before.replace(/\r\n/g, '\n').split('\n');
  const b = after.replace(/\r\n/g, '\n').split('\n');
  const lines: DiffLine[] = [];
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i++) {
    const la = a[i];
    const lb = b[i];
    if (la === lb) {
      if (la !== undefined) lines.push({ type: 'same', text: la });
    } else {
      if (la !== undefined) lines.push({ type: 'del', text: la });
      if (lb !== undefined) lines.push({ type: 'add', text: lb });
    }
  }
  return lines;
}

function guessExtension(language: string): string {
  const lang = language.toLowerCase();
  if (lang.includes('tsx') || lang === 'typescriptreact') return 'tsx';
  if (lang.includes('jsx')) return 'jsx';
  if (lang === 'ts' || lang === 'typescript') return 'ts';
  if (lang === 'js' || lang === 'javascript') return 'js';
  if (lang === 'svg') return 'svg';
  if (lang === 'css') return 'css';
  if (lang === 'json') return 'json';
  return 'html';
}

function escapeForScriptTag(str: string): string {
  return str.replace(/<\/script/gi, '<\\/script');
}

function buildSandboxedSrcDoc(code: string, language: string, nonce: string, precompiledJs?: string | null): string {
  const lang = (language || 'html').toLowerCase();
  const isMarkup = lang === 'html' || lang === 'htm' || lang === 'svg' || lang === 'xml';
  const isCssOnly = lang === 'css';

  const utilityStyles = `
    *, *::before, *::after { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; min-height: 100%; background: #0B0C10; color: #F4F5F7; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; line-height: 1.5; }
    body { padding: 20px; }
    a { color: #b8e27f; text-decoration: none; }
    a:hover { text-decoration: underline; }
    button, input, select, textarea { font-family: inherit; }
    button { cursor: pointer; }
    h1 { font-size: 1.75rem; font-weight: 700; margin: 0 0 0.5rem; }
    h2 { font-size: 1.35rem; font-weight: 600; margin: 0 0 0.5rem; }
    h3 { font-size: 1.1rem; font-weight: 600; margin: 0 0 0.4rem; }
    p { margin: 0 0 0.75rem; }
    .min-h-screen { min-height: calc(100vh - 40px); }
    .block { display: block; } .inline-block { display: inline-block; } .hidden { display: none; }
    .flex { display: flex; } .inline-flex { display: inline-flex; } .grid { display: grid; }
    .flex-col { flex-direction: column; } .flex-row { flex-direction: row; } .flex-wrap { flex-wrap: wrap; } .flex-1 { flex: 1 1 0%; }
    .items-center { align-items: center; } .items-start { align-items: flex-start; } .items-end { align-items: flex-end; }
    .justify-between { justify-content: space-between; } .justify-center { justify-content: center; } .justify-end { justify-content: flex-end; }
    .grid-cols-1 { grid-template-columns: repeat(1, minmax(0, 1fr)); }
    .grid-cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .grid-cols-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .gap-1 { gap: 4px; } .gap-2 { gap: 8px; } .gap-3 { gap: 12px; } .gap-4 { gap: 16px; } .gap-6 { gap: 24px; } .gap-8 { gap: 32px; }
    .space-y-2 > * + * { margin-top: 8px; } .space-y-3 > * + * { margin-top: 12px; } .space-y-4 > * + * { margin-top: 16px; } .space-y-6 > * + * { margin-top: 24px; }
    .p-1 { padding: 4px; } .p-2 { padding: 8px; } .p-3 { padding: 12px; } .p-4 { padding: 16px; } .p-5 { padding: 20px; } .p-6 { padding: 24px; } .p-8 { padding: 32px; }
    .px-2 { padding-left: 8px; padding-right: 8px; } .px-3 { padding-left: 12px; padding-right: 12px; } .px-4 { padding-left: 16px; padding-right: 16px; } .px-6 { padding-left: 24px; padding-right: 24px; }
    .py-1 { padding-top: 4px; padding-bottom: 4px; } .py-1\\.5 { padding-top: 6px; padding-bottom: 6px; } .py-2 { padding-top: 8px; padding-bottom: 8px; } .py-3 { padding-top: 12px; padding-bottom: 12px; } .py-6 { padding-top: 24px; padding-bottom: 24px; } .py-12 { padding-top: 48px; padding-bottom: 48px; }
    .m-0 { margin: 0; } .mt-1 { margin-top: 4px; } .mt-2 { margin-top: 8px; } .mt-4 { margin-top: 16px; } .mt-6 { margin-top: 24px; }
    .mb-1 { margin-bottom: 4px; } .mb-2 { margin-bottom: 8px; } .mb-4 { margin-bottom: 16px; } .mb-6 { margin-bottom: 24px; }
    .mx-auto { margin-left: auto; margin-right: auto; }
    .w-full { width: 100%; } .max-w-sm { max-width: 24rem; } .max-w-md { max-width: 28rem; } .max-w-lg { max-width: 32rem; } .max-w-xl { max-width: 36rem; } .max-w-2xl { max-width: 42rem; } .max-w-4xl { max-width: 56rem; }
    .rounded { border-radius: 6px; } .rounded-md { border-radius: 8px; } .rounded-lg { border-radius: 10px; } .rounded-xl { border-radius: 14px; } .rounded-2xl { border-radius: 18px; } .rounded-full { border-radius: 9999px; }
    .border { border: 1px solid #262A36; } .border-b { border-bottom: 1px solid #262A36; } .border-t { border-top: 1px solid #262A36; }
    .bg-white { background: #ffffff; color: #050507; } .bg-black { background: #050507; color: #f4f5f7; }
    .bg-slate-950, .bg-zinc-950, .bg-neutral-950, .bg-gray-950 { background: #050507; }
    .bg-slate-900, .bg-zinc-900, .bg-neutral-900, .bg-gray-900 { background: #12141A; }
    .bg-slate-800, .bg-zinc-800, .bg-neutral-800, .bg-gray-800 { background: #1E2530; }
    .bg-slate-100, .bg-gray-100 { background: #F1F5F9; color: #0F172A; }
    .bg-blue-600, .bg-indigo-600 { background: #4F46E5; color: #ffffff; }
    .bg-emerald-500, .bg-green-600, .bg-lime-400 { background: #b8e27f; color: #050507; }
    .bg-red-600, .bg-rose-600 { background: #DC2626; color: #ffffff; }
    .text-white { color: #ffffff; } .text-black { color: #050507; }
    .text-slate-400, .text-gray-400, .text-zinc-400, .text-gray-500 { color: #9DA3B0; }
    .text-slate-200, .text-gray-200, .text-zinc-200 { color: #E2E8F0; }
    .text-lime-400, .text-emerald-400, .text-green-400 { color: #b8e27f; }
    .text-blue-400, .text-indigo-400 { color: #818CF8; }
    .text-xs { font-size: 12px; } .text-sm { font-size: 14px; } .text-base { font-size: 15.5px; } .text-lg { font-size: 18px; } .text-xl { font-size: 20px; } .text-2xl { font-size: 24px; } .text-3xl { font-size: 30px; } .text-4xl { font-size: 36px; }
    .font-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .font-medium { font-weight: 500; } .font-semibold { font-weight: 600; } .font-bold { font-weight: 700; }
    .tracking-tight { letter-spacing: -0.025em; }
    .text-center { text-align: center; } .text-left { text-align: left; } .text-right { text-align: right; }
    .shadow, .shadow-md, .shadow-lg, .shadow-xl { box-shadow: 0 10px 28px rgba(0,0,0,0.32); }
    .overflow-hidden { overflow: hidden; } .overflow-auto { overflow: auto; }
    .transition, .transition-colors { transition: all 0.15s ease; }
  `;

  if (isMarkup) {
    const trimmed = code.trim();
    const isFullDoc = /^<!doctype|^<html/i.test(trimmed);
    const hasExplicitBg = /background(-color)?\s*:/i.test(trimmed) || /bg-(dark|black|slate-9|zinc-9|neutral-9)/i.test(trimmed);
    const lightGuard = isFullDoc && !hasExplicitBg ? '<style>html,body{background:#ffffff;color:#111827;}</style>' : '';
    const bodyContent = isFullDoc ? (trimmed.includes('</head>') ? trimmed.replace('</head>', `${lightGuard}</head>`) : `${lightGuard}${trimmed}`) : `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <style>${utilityStyles}</style>
</head>
<body>
${trimmed}
</body>
</html>`;
    const bridgeScript = `<script>
(function() {
  var NONCE = ${JSON.stringify(nonce)};
  try { parent.postMessage({ type: 'intensor-sandbox-ready', nonce: NONCE, height: document.body ? document.body.scrollHeight : 400 }, '*'); } catch (e) {}
  window.addEventListener('error', function(err) {
    try { parent.postMessage({ type: 'intensor-sandbox-error', nonce: NONCE, message: String(err.message || err) }, '*'); } catch (e) {}
  });
})();
</script>`;
    return bodyContent.includes('</body>')
      ? bodyContent.replace('</body>', `${bridgeScript}</body>`)
      : `${bodyContent}${bridgeScript}`;
  }

  if (isCssOnly) {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <style>${utilityStyles}\n${code}</style>
</head>
<body>
  <div class="p-6 rounded-xl border bg-slate-900 space-y-3">
    <h2>CSS Preview Canvas</h2>
    <p class="text-slate-400">Your stylesheet is loaded live on this document.</p>
    <button class="px-4 py-2 rounded-lg bg-lime-400 font-semibold">Sample Button</button>
  </div>
  <script>try { parent.postMessage({ type: 'intensor-sandbox-ready', nonce: ${JSON.stringify(nonce)} }, '*'); } catch(e){}</script>
</body>
</html>`;
  }

  return String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <style>${utilityStyles}
    .intensor-shim-bar { font-size: 11px; color: #9DA3B0; border-bottom: 1px solid #1F222C; padding-bottom: 8px; margin-bottom: 16px; display: flex; justify-content: space-between; align-items: center; }
    .intensor-shim-pill { font-family: ui-monospace, monospace; font-size: 10px; color: #b8e27f; border: 1px solid rgba(184,226,127,0.35); background: rgba(184,226,127,0.1); padding: 2px 7px; border-radius: 9999px; }
    .intensor-err { background: #2D1115; border: 1px solid #7F1D1D; color: #FECACA; padding: 12px; border-radius: 10px; font-family: ui-monospace, monospace; font-size: 12px; white-space: pre-wrap; margin-top: 10px; }
    .intensor-code-preview { background: #050507; border: 1px solid #1F222C; padding: 12px; border-radius: 10px; font-family: ui-monospace, monospace; font-size: 12px; white-space: pre-wrap; overflow-x: auto; color: #E2E8F0; }
  </style>
</head>
<body>
  <div class="intensor-shim-bar">
    <span>Interactive Offline Sandbox · React Hooks &amp; Tailwind Utilities</span>
    <span class="intensor-shim-pill" id="sandbox-mode-pill">LIVE</span>
  </div>
  <div id="sandbox-root"></div>
  <script>
  (function() {
    var NONCE = ${JSON.stringify(nonce)};
    var RAW_CODE = ${JSON.stringify(escapeForScriptTag(code))};
    var PRECOMPILED = ${JSON.stringify(precompiledJs ? escapeForScriptTag(precompiledJs) : null)};
    var rootEl = document.getElementById('sandbox-root');
    var pillEl = document.getElementById('sandbox-mode-pill');

    function report(type, payload) {
      try { parent.postMessage(Object.assign({ type: type, nonce: NONCE }, payload || {}), '*'); } catch (e) {}
    }

    var hooks = [];
    var hookIdx = 0;
    var rootComponent = null;
    var pendingEffects = [];
    var Fragment = Symbol('Fragment');

    function h(type, props) {
      var children = [];
      for (var i = 2; i < arguments.length; i++) {
        var c = arguments[i];
        if (Array.isArray(c)) {
          for (var j = 0; j < c.length; j++) children.push(c[j]);
        } else {
          children.push(c);
        }
      }
      return { type: type, props: props || {}, children: children };
    }

    function useState(initial) {
      var idx = hookIdx++;
      if (hooks.length <= idx) {
        hooks[idx] = typeof initial === 'function' ? initial() : initial;
      }
      function setState(next) {
        hooks[idx] = typeof next === 'function' ? next(hooks[idx]) : next;
        rerender();
      }
      return [hooks[idx], setState];
    }

    function useReducer(reducer, init) {
      var pair = useState(init);
      return [pair[0], function(action) { pair[1](function(prev) { return reducer(prev, action); }); }];
    }

    function useRef(initial) {
      var idx = hookIdx++;
      if (hooks.length <= idx) hooks[idx] = { current: initial };
      return hooks[idx];
    }

    function useMemo(fn, deps) {
      var idx = hookIdx++;
      var prev = hooks[idx];
      var changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some(function(d, i) { return d !== prev.deps[i]; });
      if (changed) {
        hooks[idx] = { val: fn(), deps: deps };
      }
      return hooks[idx].val;
    }

    function useCallback(fn, deps) { return useMemo(function() { return fn; }, deps); }

    function useEffect(fn, deps) {
      var idx = hookIdx++;
      var prev = hooks[idx];
      var changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some(function(d, i) { return d !== prev.deps[i]; });
      if (changed) {
        pendingEffects.push({ idx: idx, fn: fn, deps: deps, cleanup: prev && prev.cleanup });
      }
    }

    function mountNode(vnode) {
      if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return document.createTextNode('');
      if (typeof vnode === 'string' || typeof vnode === 'number') return document.createTextNode(String(vnode));
      if (Array.isArray(vnode)) {
        var frag = document.createDocumentFragment();
        vnode.forEach(function(item) { frag.appendChild(mountNode(item)); });
        return frag;
      }
      if (vnode.type === Fragment) {
        var f = document.createDocumentFragment();
        (vnode.children || []).forEach(function(c) { f.appendChild(mountNode(c)); });
        return f;
      }
      if (typeof vnode.type === 'function') {
        var p = Object.assign({}, vnode.props, { children: vnode.children.length === 1 ? vnode.children[0] : vnode.children });
        return mountNode(vnode.type(p));
      }
      var el = document.createElement(String(vnode.type));
      var props = vnode.props || {};
      Object.keys(props).forEach(function(k) {
        var val = props[k];
        if (k === 'key' || k === 'children' || val === undefined || val === null) return;
        if (k === 'className') { el.setAttribute('class', String(val)); return; }
        if (k === 'htmlFor') { el.setAttribute('for', String(val)); return; }
        if (k === 'style' && typeof val === 'object') {
          Object.keys(val).forEach(function(sk) { el.style[sk] = typeof val[sk] === 'number' && !/opacity|zIndex|fontWeight|lineHeight|flex/.test(sk) ? val[sk] + 'px' : val[sk]; });
          return;
        }
        if (k.startsWith('on') && typeof val === 'function') {
          var evName = k.slice(2).toLowerCase();
          if (evName === 'change' && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
            el.addEventListener('input', val);
          } else {
            el.addEventListener(evName, val);
          }
          return;
        }
        if (k === 'value' && ('value' in el)) { el.value = val; return; }
        if (k === 'checked' && ('checked' in el)) { el.checked = Boolean(val); return; }
        if (k === 'disabled' && ('disabled' in el)) { el.disabled = Boolean(val); return; }
        if (typeof val === 'boolean') { if (val) el.setAttribute(k, ''); return; }
        el.setAttribute(k, String(val));
      });
      (vnode.children || []).forEach(function(c) { el.appendChild(mountNode(c)); });
      return el;
    }

    function rerender() {
      if (!rootComponent) return;
      hookIdx = 0;
      pendingEffects = [];
      var tree = rootComponent({});
      rootEl.innerHTML = '';
      rootEl.appendChild(mountNode(tree));
      pendingEffects.forEach(function(eff) {
        if (typeof eff.cleanup === 'function') { try { eff.cleanup(); } catch (e) {} }
        var ret = eff.fn();
        hooks[eff.idx] = { deps: eff.deps, cleanup: typeof ret === 'function' ? ret : undefined };
      });
    }

    var React = { createElement: h, Fragment: Fragment, useState: useState, useEffect: useEffect, useMemo: useMemo, useRef: useRef, useCallback: useCallback, useReducer: useReducer };
    var motion = new Proxy({}, {
      get: function(_t, tag) {
        return function(props) { return h(String(tag), props, props && props.children); };
      }
    });
    var Link = function(props) { return h('a', Object.assign({ href: (props && props.href) || '#' }, props), props && props.children); };
    var Image = function(props) { return h('img', props); };
    var IconProxy = new Proxy({}, {
      get: function(_t, name) {
        return function(props) {
          return h('span', {
            className: (props && props.className) || '',
            style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: '1px 5px', border: '1px solid #303442', borderRadius: '4px', fontSize: '10px', color: '#b8e27f', fontFamily: 'monospace' },
            title: String(name)
          }, String(name));
        };
      }
    });

    function stripTsAndImports(src) {
      return src
        .replace(/^\s*['"]use (client|server)['"];?\s*/gm, '')
        .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
        .replace(/^\s*import\s+['"][^'"]+['"];?\s*$/gm, '')
        .replace(/^\s*export\s+type\s+[\s\S]*?;\s*$/gm, '')
        .replace(/^\s*(?:export\s+)?interface\s+\w+[\s\S]*?\n\}\s*$/gm, '')
        .replace(/useState<[^>]+>\(/g, 'useState(')
        .replace(/useRef<[^>]+>\(/g, 'useRef(')
        .replace(/:\s*(?:React\.)?(?:FC|ReactNode|ReactElement|FormEvent|ChangeEvent|MouseEvent|KeyboardEvent)(?:<[^>]+>)?/g, '')
        .replace(/\bexport\s+default\s+function\s+(\w+)/g, 'function $1')
        .replace(/\bexport\s+default\s+/g, 'const __DefaultExport__ = ')
        .replace(/\bexport\s+(?=(?:const|let|var|function)\s)/g, '');
    }

    function transformJsx(code) {
      var out = '';
      var i = 0;
      var len = code.length;

      function readExpr(stopChars) {
        var res = '';
        var depth = 0;
        var inStr = null;
        while (i < len) {
          var ch = code[i];
          if (inStr) {
            res += ch;
            if (ch === '\\' && i + 1 < len) { i++; res += code[i]; }
            else if (ch === inStr) inStr = null;
            i++;
            continue;
          }
          if (ch === '"' || ch === "'" || ch === String.fromCharCode(96)) { inStr = ch; res += ch; i++; continue; }
          if (ch === '{' || ch === '(' || ch === '[') { depth++; res += ch; i++; continue; }
          if (ch === '}' || ch === ')' || ch === ']') {
            if (depth === 0 && stopChars.indexOf(ch) >= 0) break;
            depth--; res += ch; i++; continue;
          }
          if (depth === 0 && stopChars.indexOf(ch) >= 0) break;
          if (ch === '<' && isJsxStart(i)) {
            res += parseElement();
            continue;
          }
          res += ch;
          i++;
        }
        return res;
      }

      function isJsxStart(pos) {
        if (code[pos] !== '<') return false;
        var rest = code.slice(pos + 1);
        if (/^>/.test(rest)) return true;
        if (!/^[A-Za-z][A-Za-z0-9_.]*/.test(rest)) return false;
        var prevNonSpace = pos - 1;
        while (prevNonSpace >= 0 && /\s/.test(code[prevNonSpace])) prevNonSpace--;
        var prevCh = prevNonSpace >= 0 ? code[prevNonSpace] : '';
        if (/[A-Za-z0-9_$)\]]/.test(prevCh)) {
          var prevWord = code.slice(Math.max(0, prevNonSpace - 8), prevNonSpace + 1);
          if (!/\b(return|=>|case|else)\s*$/.test(prevWord)) return false;
        }
        return true;
      }

      function parseElement() {
        i++;
        if (code[i] === '>') {
          i++;
          var fragKids = parseChildren('');
          return 'h(Fragment, null' + (fragKids.length ? ', ' + fragKids.join(', ') : '') + ')';
        }
        var tagStart = i;
        while (i < len && /[A-Za-z0-9_.-]/.test(code[i])) i++;
        var tag = code.slice(tagStart, i);
        var tagExpr = /^[a-z]/.test(tag) ? JSON.stringify(tag) : tag;
        var propParts = [];
        var selfClosing = false;

        while (i < len) {
          while (i < len && /\s/.test(code[i])) i++;
          if (code[i] === '/' && code[i + 1] === '>') { selfClosing = true; i += 2; break; }
          if (code[i] === '>') { i++; break; }
          if (code[i] === '{' && code.slice(i, i + 4) === '{...') {
            i += 4;
            var spread = readExpr('}');
            if (code[i] === '}') i++;
            propParts.push('...' + spread);
            continue;
          }
          var pStart = i;
          while (i < len && /[A-Za-z0-9_-]/.test(code[i])) i++;
          var pName = code.slice(pStart, i);
          if (!pName) { i++; continue; }
          while (i < len && /\s/.test(code[i])) i++;
          if (code[i] !== '=') {
            propParts.push(JSON.stringify(pName) + ': true');
            continue;
          }
          i++;
          while (i < len && /\s/.test(code[i])) i++;
          if (code[i] === '"' || code[i] === "'") {
            var q = code[i++];
            var val = '';
            while (i < len && code[i] !== q) {
              if (code[i] === '\\' && i + 1 < len) { val += code[i] + code[i + 1]; i += 2; }
              else { val += code[i++]; }
            }
            if (code[i] === q) i++;
            propParts.push(JSON.stringify(pName) + ': ' + JSON.stringify(val));
          } else if (code[i] === '{') {
            i++;
            var expr = readExpr('}');
            if (code[i] === '}') i++;
            propParts.push(JSON.stringify(pName) + ': (' + expr + ')');
          }
        }

        var propsExpr = propParts.length ? '{' + propParts.join(', ') + '}' : 'null';
        if (selfClosing) return 'h(' + tagExpr + ', ' + propsExpr + ')';
        var kids = parseChildren(tag);
        return 'h(' + tagExpr + ', ' + propsExpr + (kids.length ? ', ' + kids.join(', ') : '') + ')';
      }

      function parseChildren(parentTag) {
        var kids = [];
        while (i < len) {
          if (code[i] === '<' && code[i + 1] === '/') {
            i += 2;
            while (i < len && code[i] !== '>') i++;
            if (code[i] === '>') i++;
            break;
          }
          if (code[i] === '<' && isJsxStart(i)) {
            kids.push(parseElement());
            continue;
          }
          if (code[i] === '{') {
            i++;
            var expr = readExpr('}').trim();
            if (code[i] === '}') i++;
            if (expr && !/^\/\*[\s\S]*\*\/$/.test(expr)) kids.push('(' + expr + ')');
            continue;
          }
          var txtStart = i;
          while (i < len && code[i] !== '<' && code[i] !== '{') i++;
          var txt = code.slice(txtStart, i).replace(/\s+/g, ' ');
          if (txt.trim()) kids.push(JSON.stringify(txt));
        }
        return kids;
      }

      var inStr = null;
      while (i < len) {
        var ch = code[i];
        if (inStr) {
          out += ch;
          if (ch === '\\' && i + 1 < len) { i++; out += code[i]; }
          else if (ch === inStr) inStr = null;
          i++;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === String.fromCharCode(96)) { inStr = ch; out += ch; i++; continue; }
        if (ch === '/' && code[i + 1] === '/') {
          while (i < len && code[i] !== '\n') { out += code[i++]; }
          continue;
        }
        if (ch === '<' && isJsxStart(i)) {
          out += parseElement();
          continue;
        }
        out += ch;
        i++;
      }
      return out;
    }

    function fallbackStaticRender(src) {
      pillEl.textContent = 'STATIC';
      var candidate = src;
      var parenReturn = src.match(/return\s*\(\s*([\s\S]*?)\s*\)\s*;?/);
      var inlineReturn = !parenReturn ? src.match(/return\s+(<[\s\S]*?>[\s\S]*?<\/[A-Za-z0-9_.-]+>|<[A-Za-z0-9_.-]+[^>]*\/>)\s*;?/) : null;
      if (parenReturn) candidate = parenReturn[1];
      else if (inlineReturn) candidate = inlineReturn[1];
      candidate = candidate
        .replace(/<>/g, '<div>').replace(/<\/>/g, '</div>')
        .replace(/className=/g, 'class=')
        .replace(/<motion\.([a-z0-9]+)/gi, '<$1').replace(/<\/motion\.([a-z0-9]+)>/gi, '</$1>')
        .replace(/<Link\b/g, '<a').replace(/<\/Link>/g, '</a>')
        .replace(/<script[\s\S]*?<\/script>/gi, '');
      if (/<[a-z]/i.test(candidate)) {
        rootEl.innerHTML = candidate;
      } else {
        var pre = document.createElement('pre');
        pre.className = 'intensor-code-preview';
        pre.textContent = src;
        rootEl.appendChild(pre);
      }
      report('intensor-sandbox-ready', { height: document.body.scrollHeight });
    }

    try {
      var factoryBody;
      if (PRECOMPILED) {
        pillEl.textContent = 'LIVE · ESBUILD';
        factoryBody = PRECOMPILED;
      } else {
        var cleaned = stripTsAndImports(RAW_CODE);
        var fnNames = [];
        var m;
        var reFn = /(?:function|const)\s+([A-Z][A-Za-z0-9_]*)\b/g;
        while ((m = reFn.exec(cleaned)) !== null) fnNames.push(m[1]);
        var compiled = transformJsx(cleaned);
        var exportProbe = fnNames.length > 0
          ? 'return typeof __DefaultExport__ === "function" ? __DefaultExport__ : (' + fnNames.map(function(n) { return 'typeof ' + n + ' === "function" ? ' + n + ' : null'; }).join(' || ') + ');'
          : 'return typeof __DefaultExport__ === "function" ? __DefaultExport__ : null;';
        factoryBody = compiled + '\n' + exportProbe;
      }

      var factory = new Function(
        'React', 'h', 'Fragment', 'useState', 'useEffect', 'useMemo', 'useRef', 'useCallback', 'useReducer', 'motion', 'Link', 'Image', 'Icons',
        factoryBody
      );
      var Comp = factory(React, h, Fragment, useState, useEffect, useMemo, useRef, useCallback, useReducer, motion, Link, Image, IconProxy);
      if (typeof Comp === 'function') {
        rootComponent = Comp;
        rerender();
        report('intensor-sandbox-ready', { height: document.body.scrollHeight });
      } else {
        fallbackStaticRender(RAW_CODE);
      }
    } catch (err) {
      fallbackStaticRender(RAW_CODE);
    }
  })();
  </script>
</body>
</html>`;
}

export function ArtifactSandbox({ artifact, onClose }: ArtifactSandboxProps) {
  const [view, setView] = useState<'preview' | 'code' | 'diff'>('preview');
  const [sandboxError, setSandboxError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [copied, setCopied] = useState(false);
  const [precompiledJs, setPrecompiledJs] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const lang = (artifact.language || '').toLowerCase();
    const needsCompile = ['tsx', 'jsx', 'ts', 'typescript', 'js', 'javascript', 'react'].includes(lang);
    if (!needsCompile) {
      setPrecompiledJs(null);
      return;
    }
    let active = true;
    api
      .transpileSandbox(artifact.code, lang)
      .then((res) => {
        if (active) setPrecompiledJs(res.code);
      })
      .catch(() => {
        if (active) setPrecompiledJs(null);
      });
    return () => {
      active = false;
    };
  }, [artifact.code, artifact.language, reloadNonce]);

  const nonce = useMemo(() => {
    const arr = new Uint8Array(12);
    crypto.getRandomValues(arr);
    return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
  }, [artifact.code, artifact.language, reloadNonce, precompiledJs]);

  const srcDoc = useMemo(
    () => buildSandboxedSrcDoc(artifact.code, artifact.language, nonce, precompiledJs),
    [artifact.code, artifact.language, nonce, precompiledJs]
  );

  const ext = guessExtension(artifact.language);
  const fileBase = (artifact.title || 'intensor-artifact')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'intensor-artifact';
  const filename = `${fileBase}.${ext}`;

  const diffLines = useMemo(
    () => computeLineDiff(artifact.previousCode ?? '', artifact.code),
    [artifact.previousCode, artifact.code]
  );

  useEffect(() => {
    setSandboxError(null);
    const handler = (event: MessageEvent) => {
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return;
      if (event.origin !== 'null' && event.origin !== window.location.origin) return;
      const data = event.data as { type?: string; nonce?: string; message?: string } | null;
      if (!data || typeof data !== 'object' || data.nonce !== nonce) return;
      if (data.type === 'intensor-sandbox-error' && typeof data.message === 'string') {
        setSandboxError(data.message);
      } else if (data.type === 'intensor-sandbox-ready') {
        setSandboxError(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('message', handler);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('message', handler);
      window.removeEventListener('keydown', onKey);
    };
  }, [nonce, onClose]);

  async function handleCopyCode() {
    try {
      await navigator.clipboard.writeText(artifact.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore
    }
  }

  function handleDownloadFile() {
    const blob = new Blob([artifact.code], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function handleDownloadZip() {
    const zip = new JSZip();
    zip.file(filename, artifact.code);
    zip.file(
      'README.md',
      `# ${artifact.title || 'Intensor Artifact'}\n\nExported from Intensor v4.0.0 Code/TSX Live Sandbox.\nLanguage: \`${artifact.language}\`\n`
    );
    const blob = await zip.generateAsync({ type: 'blob' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${fileBase}.zip`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <aside
      aria-label="Code and TSX Live Sandbox"
      className="fixed inset-y-0 right-0 z-40 flex w-full max-w-2xl flex-col border-l border-[var(--border)] bg-[var(--surface)] shadow-2xl lg:static lg:z-auto lg:w-[46%] lg:max-w-[580px] lg:shrink-0 lg:shadow-none"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="font-display text-sm font-semibold text-[var(--text)] truncate">
              {artifact.title || 'Code / TSX Live Sandbox'}
            </span>
            <span className="font-mono text-[10px] uppercase text-[var(--accent)] border border-[var(--accent)]/40 rounded px-1.5 py-0.5">
              {ext}
            </span>
          </div>
          <p className="text-[11px] text-[var(--text-muted)]">
            Interactive isolated iframe · offline React hooks · zero CDN
          </p>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setReloadNonce((n) => n + 1)}
            aria-label="Reload preview"
            title="Reload preview"
            className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] p-1.5 text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer"
          >
            <RotateCw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void handleCopyCode()}
            aria-label="Copy artifact code"
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1.5 text-xs text-[var(--text)] hover:border-[var(--accent)] cursor-pointer"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-[var(--accent)]" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? 'Copied' : 'Copy'}
          </button>
          <button
            type="button"
            onClick={handleDownloadFile}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1.5 text-xs text-[var(--text)] hover:border-[var(--accent)] cursor-pointer"
          >
            <Download className="h-3.5 w-3.5" /> File
          </button>
          <button
            type="button"
            onClick={() => void handleDownloadZip()}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2 py-1.5 text-xs text-[var(--text)] hover:border-[var(--accent)] cursor-pointer"
          >
            <FolderArchive className="h-3.5 w-3.5" /> ZIP
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close sandbox (Esc)"
            className="rounded-lg border border-[var(--border)] bg-[var(--input-bg)] p-1.5 text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div
        role="tablist"
        aria-label="Sandbox view mode"
        className="flex items-center gap-1 border-b border-[var(--border)] bg-[var(--canvas)] px-4 py-2"
      >
        {(
          [
            { id: 'preview', label: 'Live Preview', icon: Eye },
            { id: 'code', label: 'Source', icon: Code2 },
            { id: 'diff', label: 'Code Diff', icon: GitCompare },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const active = view === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setView(tab.id)}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                active
                  ? 'bg-[var(--accent)] text-[var(--accent-ink)]'
                  : 'text-[var(--text-muted)] hover:bg-[var(--surface)] hover:text-[var(--text)]'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {sandboxError && view === 'preview' && (
        <div role="alert" className="border-b border-red-500/40 bg-[var(--danger-soft)] px-4 py-2 font-mono text-xs text-[var(--danger)]">
          {sandboxError}
        </div>
      )}

      <div className="flex-1 overflow-auto">
        {view === 'preview' && (
          <iframe
            key={nonce}
            ref={iframeRef}
            title="Intensor Artifact Preview"
            sandbox="allow-scripts"
            srcDoc={srcDoc}
            className="h-full w-full border-0 bg-white"
          />
        )}

        {view === 'code' && (
          <pre className="p-4 font-mono text-xs leading-relaxed text-[var(--text)] whitespace-pre-wrap break-words">
            {artifact.code}
          </pre>
        )}

        {view === 'diff' && (
          <div className="p-3 font-mono text-xs">
            {!artifact.previousCode && (
              <p className="mb-3 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-[var(--text-muted)]">
                First revision captured. Open a second artifact from this chat to compare before/after lines.
              </p>
            )}
            <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
              {diffLines.map((line, i) => (
                <div
                  key={i}
                  className={`px-3 py-0.5 whitespace-pre ${
                    line.type === 'add'
                      ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                      : line.type === 'del'
                        ? 'bg-[var(--danger-soft)] text-[var(--danger)]'
                        : 'text-[var(--text-muted)]'
                  }`}
                >
                  <span className="mr-3 inline-block w-3 select-none opacity-60">
                    {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
                  </span>
                  {line.text || ' '}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
