import { useRef, useState } from 'react';
import { Player, type PlayerRef } from '@remotion/player';
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion';
import { Download, Film, FileCode2, Loader2, SlidersHorizontal } from 'lucide-react';
import type { ThemeMode } from '../lib/types.ts';

interface BrandMotionProps extends Record<string, unknown> {
  title: string;
  tagline: string;
  badge: string;
  accentColor: string;
  dark: boolean;
}

const DEFAULT_PROPS: BrandMotionProps = {
  title: 'Intensor',
  tagline: 'Command-line intelligence, accelerated.',
  badge: 'Intensor v4.0.0 · Local-first BYOK',
  accentColor: '#b8e27f',
  dark: true,
};

function IntensorMotionComposition(rawProps: Record<string, unknown>) {
  const title = typeof rawProps.title === 'string' ? rawProps.title : DEFAULT_PROPS.title;
  const tagline = typeof rawProps.tagline === 'string' ? rawProps.tagline : DEFAULT_PROPS.tagline;
  const badge = typeof rawProps.badge === 'string' ? rawProps.badge : DEFAULT_PROPS.badge;
  const accentColor = typeof rawProps.accentColor === 'string' ? rawProps.accentColor : DEFAULT_PROPS.accentColor;
  const dark = typeof rawProps.dark === 'boolean' ? rawProps.dark : DEFAULT_PROPS.dark;
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const logoProgress = spring({ frame, fps, config: { damping: 16, stiffness: 110 } });
  const textOpacity = interpolate(frame, [0, 24], [0.92, 1], { extrapolateRight: 'clamp' });
  const textY = interpolate(frame, [0, 24], [10, 0], { extrapolateRight: 'clamp' });
  const subOpacity = interpolate(frame, [0, 32], [0.85, 1], { extrapolateRight: 'clamp' });
  const coreScale = interpolate(Math.sin(frame / 14), [-1, 1], [0.94, 1.07]);
  const bladeShift = interpolate(Math.sin(frame / 22), [-1, 1], [-1.5, 1.5]);

  const bg = dark ? '#050507' : '#F8FAFC';
  const blade = dark ? '#F4F5F7' : '#050507';
  const text = dark ? '#F4F5F7' : '#0F172A';
  const muted = dark ? '#A1A8B8' : '#475569';
  const accent = dark ? accentColor || '#b8e27f' : '#4D7C0F';

  return (
    <AbsoluteFill
      style={{
        backgroundColor: bg,
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 44,
        padding: 64,
        fontFamily: '"Plus Jakarta Sans", system-ui, sans-serif',
      }}
    >
      <svg
        viewBox="0 0 60 68"
        width={148}
        height={168}
        style={{
          transform: `scale(${0.88 + logoProgress * 0.12}) translateY(${(1 - logoProgress) * 10}px)`,
          opacity: 0.9 + logoProgress * 0.1,
        }}
      >
        <path
          d="M6 23L38 4V34L22 25L6 41V23Z"
          fill={blade}
          style={{ transform: `translateY(${bladeShift}px)` }}
        />
        <path
          d="M22 43L38 34L54 18V45L22 64V43Z"
          fill={blade}
          style={{ transform: `translateY(${-bladeShift}px)` }}
        />
        <path
          d="M22 25L38 34L22 43V25Z"
          fill={accentColor || '#b8e27f'}
          style={{ transformOrigin: '28px 34px', transform: `scale(${coreScale})` }}
        />
      </svg>

      <div style={{ maxWidth: 680 }}>
        <div
          style={{
            fontSize: 64,
            fontWeight: 700,
            color: text,
            letterSpacing: '-0.025em',
            lineHeight: 1.08,
            opacity: textOpacity,
            transform: `translateY(${textY}px)`,
            fontFamily: '"Inclusive Sans", "Plus Jakarta Sans", sans-serif',
          }}
        >
          {title}
        </div>
        <div style={{ fontSize: 28, color: muted, marginTop: 14, opacity: subOpacity }}>{tagline}</div>
        <div
          style={{
            marginTop: 28,
            fontSize: 18,
            color: accent,
            opacity: subOpacity,
            fontFamily: '"JetBrains Mono", monospace',
          }}
        >
          {badge}
        </div>
      </div>
    </AbsoluteFill>
  );
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildAnimatedSvg(props: BrandMotionProps): string {
  const bg = props.dark ? '#050507' : '#F8FAFC';
  const blade = props.dark ? '#F4F5F7' : '#050507';
  const text = props.dark ? '#F4F5F7' : '#0F172A';
  const muted = props.dark ? '#A1A8B8' : '#475569';
  const accent = props.accentColor || (props.dark ? '#b8e27f' : '#4D7C0F');
  const labelColor = props.dark ? accent : '#4D7C0F';

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" width="1280" height="720">
  <rect width="1280" height="720" fill="${bg}" />
  <g transform="translate(210, 276) scale(2.4)">
    <path d="M6 23L38 4V34L22 25L6 41V23Z" fill="${blade}">
      <animateTransform attributeName="transform" type="translate" values="0 0; 0 -2; 0 0" dur="3.6s" repeatCount="indefinite" />
    </path>
    <path d="M22 43L38 34L54 18V45L22 64V43Z" fill="${blade}">
      <animateTransform attributeName="transform" type="translate" values="0 0; 0 2; 0 0" dur="3.6s" repeatCount="indefinite" />
    </path>
    <path d="M22 25L38 34L22 43V25Z" fill="${accent}">
      <animate attributeName="opacity" values="0.82;1;0.82" dur="2.4s" repeatCount="indefinite" />
    </path>
  </g>
  <g transform="translate(410, 325)" font-family="system-ui, -apple-system, sans-serif">
    <text x="0" y="0" font-size="68" font-weight="700" fill="${text}">${escapeXml(props.title)}</text>
    <text x="0" y="54" font-size="28" fill="${muted}">${escapeXml(props.tagline)}</text>
    <text x="0" y="106" font-size="18" font-family="monospace" fill="${labelColor}">${escapeXml(props.badge)}</text>
  </g>
</svg>`;
}

interface MotionStudioViewProps {
  theme: ThemeMode;
}

export function MotionStudioView({ theme }: MotionStudioViewProps) {
  const playerRef = useRef<PlayerRef>(null);
  const initial: BrandMotionProps = { ...DEFAULT_PROPS, dark: theme === 'dark' };
  const [props, setProps] = useState<BrandMotionProps>(initial);
  const [jsonText, setJsonText] = useState(JSON.stringify(initial, null, 2));
  const [jsonError, setJsonError] = useState('');
  const [frame, setFrame] = useState(45);
  const [exportingWebm, setExportingWebm] = useState(false);
  const [exportNote, setExportNote] = useState('');

  const totalFrames = 150;
  const fps = 30;

  function applyPropsUpdate(next: BrandMotionProps) {
    setProps(next);
    setJsonText(JSON.stringify(next, null, 2));
    setJsonError('');
  }

  function handleJsonChange(val: string) {
    setJsonText(val);
    try {
      const parsed = JSON.parse(val) as Partial<BrandMotionProps>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setJsonError('Props JSON must be an object.');
        return;
      }
      setProps({
        title: typeof parsed.title === 'string' ? parsed.title : props.title,
        tagline: typeof parsed.tagline === 'string' ? parsed.tagline : props.tagline,
        badge: typeof parsed.badge === 'string' ? parsed.badge : props.badge,
        accentColor: typeof parsed.accentColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(parsed.accentColor)
          ? parsed.accentColor
          : '#b8e27f',
        dark: typeof parsed.dark === 'boolean' ? parsed.dark : props.dark,
      });
      setJsonError('');
    } catch {
      setJsonError('Invalid JSON syntax.');
    }
  }

  function handleScrub(nextFrame: number) {
    setFrame(nextFrame);
    playerRef.current?.seekTo(nextFrame);
  }

  function handleExportSvg() {
    const svg = buildAnimatedSvg(props);
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'intensor-promo-animated.svg';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setExportNote('Exported animated SVG (intensor-promo-animated.svg).');
  }

  async function handleExportWebm() {
    setExportNote('');
    if (typeof MediaRecorder === 'undefined' || !('captureStream' in HTMLCanvasElement.prototype)) {
      setExportNote('Your browser does not support Canvas MediaRecorder (.webm). Use Export Animated .svg instead.');
      return;
    }

    setExportingWebm(true);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D context unavailable.');

      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
        ? 'video/webm;codecs=vp9'
        : 'video/webm';
      const stream = canvas.captureStream(30);
      const recorder = new MediaRecorder(stream, { mimeType: mime });
      const chunks: BlobPart[] = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunks.push(ev.data);
      };

      const bg = props.dark ? '#050507' : '#F8FAFC';
      const blade = props.dark ? '#F4F5F7' : '#050507';
      const fg = props.dark ? '#F4F5F7' : '#0F172A';
      const muted = props.dark ? '#A1A8B8' : '#475569';
      const accent = props.accentColor || '#b8e27f';
      const badgeColor = props.dark ? accent : '#4D7C0F';

      const donePromise = new Promise<Blob>((resolve) => {
        recorder.onstop = () => resolve(new Blob(chunks, { type: mime }));
      });

      recorder.start();
      const renderFrames = 90; // 3s smooth promo loop
      for (let f = 0; f < renderFrames; f++) {
        const shift = Math.sin(f / 14) * 5;
        const pulse = 1 + Math.sin(f / 10) * 0.06;

        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        ctx.save();
        ctx.translate(220, 274);
        ctx.scale(2.4, 2.4);

        // Upper blade
        ctx.save();
        ctx.translate(0, shift * 0.35);
        ctx.fillStyle = blade;
        const upper = new Path2D('M6 23L38 4V34L22 25L6 41V23Z');
        ctx.fill(upper);
        ctx.restore();

        // Lower blade
        ctx.save();
        ctx.translate(0, -shift * 0.35);
        ctx.fillStyle = blade;
        const lower = new Path2D('M22 43L38 34L54 18V45L22 64V43Z');
        ctx.fill(lower);
        ctx.restore();

        // Lime core
        ctx.save();
        ctx.translate(28, 34);
        ctx.scale(pulse, pulse);
        ctx.translate(-28, -34);
        ctx.fillStyle = accent;
        const core = new Path2D('M22 25L38 34L22 43V25Z');
        ctx.fill(core);
        ctx.restore();
        ctx.restore();

        // Text
        ctx.fillStyle = fg;
        ctx.font = '700 66px system-ui, sans-serif';
        ctx.fillText(props.title, 420, 326);

        ctx.fillStyle = muted;
        ctx.font = '400 28px system-ui, sans-serif';
        ctx.fillText(props.tagline, 420, 380);

        ctx.fillStyle = badgeColor;
        ctx.font = '500 19px monospace';
        ctx.fillText(props.badge, 420, 434);

        await new Promise((r) => setTimeout(r, 16));
      }
      recorder.stop();
      const blob = await donePromise;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'intensor-promo-clip.webm';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportNote('Exported WebM video clip (intensor-promo-clip.webm).');
    } catch (err: unknown) {
      setExportNote(err instanceof Error ? err.message : 'WebM export failed.');
    } finally {
      setExportingWebm(false);
    }
  }

  return (
    <div className="flex-1 overflow-y-auto px-6 py-8">
      <div className="mx-auto max-w-6xl space-y-6">
        <div className="flex flex-wrap lg:flex-nowrap items-start lg:items-center justify-between gap-4 border-b border-[var(--border)] pb-5">
          <div className="min-w-0 flex-1">
            <h1 className="font-display text-2xl font-semibold tracking-tight">
              Programmatic Motion &amp; Promo Video Studio
            </h1>
            <p className="mt-1 text-sm text-[var(--text-muted)]">
              Local folded-plane SVG composition powered by <code className="font-mono">@remotion/player</code>. Edit JSON props, scrub frames, and export clean WebM or animated SVG.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleExportSvg}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2 text-xs font-medium text-[var(--text)] hover:border-[var(--accent)] cursor-pointer"
            >
              <FileCode2 className="h-4 w-4" /> Export Animated .svg
            </button>
            <button
              type="button"
              onClick={() => void handleExportWebm()}
              disabled={exportingWebm}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-xs font-semibold text-[#050507] hover:opacity-90 disabled:opacity-60 cursor-pointer"
            >
              {exportingWebm ? <Loader2 className="h-4 w-4 animate-spin" /> : <Film className="h-4 w-4" />}
              {exportingWebm ? 'Rendering .webm...' : 'Export .webm Clip (Canvas)'}
            </button>
          </div>
        </div>

        {exportNote && (
          <div className="flex items-center gap-2 rounded-lg border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-4 py-2 text-xs text-[var(--text)]">
            <Download className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span>{exportNote}</span>
          </div>
        )}

        <div className="grid gap-6 lg:grid-cols-12">
          <div className="space-y-4 lg:col-span-8">
            <div className="overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
              <div className="aspect-video w-full overflow-hidden rounded-lg border border-[var(--border)]">
                <Player
                  ref={playerRef}
                  component={IntensorMotionComposition}
                  inputProps={props}
                  durationInFrames={totalFrames}
                  initialFrame={45}
                  compositionWidth={1280}
                  compositionHeight={720}
                  fps={fps}
                  controls
                  loop
                  acknowledgeRemotionLicense
                  style={{ width: '100%', height: '100%' }}
                />
              </div>
            </div>

            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
              <div className="mb-2 flex items-center justify-between text-xs text-[var(--text-muted)]">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <SlidersHorizontal className="h-3.5 w-3.5" /> Timeline Scrub
                </span>
                <span className="font-mono">
                  Frame {frame} / {totalFrames} ({(frame / fps).toFixed(2)}s)
                </span>
              </div>
              <input
                type="range"
                aria-label="Timeline frame scrub"
                min={0}
                max={totalFrames - 1}
                value={frame}
                onChange={(e) => handleScrub(Number(e.target.value))}
                className="w-full accent-[var(--accent)]"
              />
            </div>
          </div>

          <div className="space-y-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 lg:col-span-4">
            <div className="space-y-3">
              <div>
                <label htmlFor="motion-title" className="mb-1 block text-xs font-medium text-[var(--text-muted)]">
                  Headline
                </label>
                <input
                  id="motion-title"
                  type="text"
                  value={props.title}
                  onChange={(e) => applyPropsUpdate({ ...props, title: e.target.value })}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label htmlFor="motion-tagline" className="mb-1 block text-xs font-medium text-[var(--text-muted)]">
                  Tagline
                </label>
                <input
                  id="motion-tagline"
                  type="text"
                  value={props.tagline}
                  onChange={(e) => applyPropsUpdate({ ...props, tagline: e.target.value })}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-3 py-2 text-sm"
                />
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => applyPropsUpdate({ ...props, dark: true })}
                  className={`flex-1 rounded-lg border px-3 py-1.5 text-xs font-medium cursor-pointer ${
                    props.dark
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text)]'
                      : 'border-[var(--border)] bg-[var(--input-bg)] text-[var(--text-muted)]'
                  }`}
                >
                  Dark frame
                </button>
                <button
                  type="button"
                  onClick={() => applyPropsUpdate({ ...props, dark: false })}
                  className={`flex-1 rounded-lg border px-3 py-1.5 text-xs font-medium cursor-pointer ${
                    !props.dark
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text)]'
                      : 'border-[var(--border)] bg-[var(--input-bg)] text-[var(--text-muted)]'
                  }`}
                >
                  Light frame
                </button>
              </div>
            </div>

            <div>
              <label htmlFor="motion-json" className="mb-1.5 block text-xs font-medium text-[var(--text-muted)]">
                Composition Props (JSON)
              </label>
              <textarea
                id="motion-json"
                rows={9}
                value={jsonText}
                onChange={(e) => handleJsonChange(e.target.value)}
                spellCheck={false}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--input-bg)] p-3 font-mono text-xs leading-relaxed text-[var(--text)] focus:border-[var(--accent)] focus:outline-none"
              />
              {jsonError && <p className="mt-1 text-xs text-red-400">{jsonError}</p>}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
