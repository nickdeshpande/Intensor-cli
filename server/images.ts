import { safeFetch } from './ssrf.ts';
import type { ChatProviderId, ProviderCredentials } from './modelCatalog.ts';
import { streamChatCompletion } from './chatStream.ts';

export type ImageProviderId = 'huggingface' | 'cloudflare' | 'together' | 'pollinations';

export interface ImageCredentials {
  hfApiKey?: string;
  hfModel?: string;
  cfAccountId?: string;
  cfApiToken?: string;
  togetherApiKey?: string;
}

export interface GenerateImageInput {
  provider: ImageProviderId;
  prompt: string;
  width?: number;
  height?: number;
  hfModel?: string;
  seed?: number;
}

export interface GeneratedImageResult {
  provider: ImageProviderId;
  model: string;
  dataUrl: string;
  mimeType: string;
  prompt: string;
  watermarkFree: boolean;
}

function formatQuotaOrProviderError(providerLabel: string, status: number, bodyText: string): Error {
  const snippet = bodyText.replace(/\s+/g, ' ').trim().slice(0, 220);
  if (status === 401 || status === 403) {
    return new Error(`${providerLabel} authentication failed (HTTP ${status}). Verify your API key in Settings & Vault.`);
  }
  if (status === 402) {
    return new Error(`${providerLabel} quota/credits exhausted (HTTP 402). Top up your billing account or switch to Pollinations/Hugging Face.`);
  }
  if (status === 410 || status === 404) {
    return new Error(`${providerLabel} model endpoint was deprecated or retired (HTTP ${status}). Switch to Cloudflare Workers AI (watermark-free) or pick an active model.`);
  }
  if (status === 429) {
    return new Error(`${providerLabel} rate limit or quota reached (HTTP 429). Wait a moment or switch image providers. ${snippet}`);
  }
  if (status === 503) {
    return new Error(`${providerLabel} model is currently loading or busy (HTTP 503). Retry in a few seconds.`);
  }
  return new Error(`${providerLabel} returned HTTP ${status}${snippet ? `: ${snippet}` : ''}`);
}

export function buildImageCredentialsFromSecrets(secrets: {
  hfApiKey?: string;
  hfModel?: string;
  cfAccountId?: string;
  cfApiToken?: string;
  togetherApiKey?: string;
}): ImageCredentials {
  return {
    hfApiKey: secrets.hfApiKey?.trim() || process.env.HF_TOKEN?.trim() || process.env.HF_API_KEY?.trim() || process.env.HUGGINGFACE_API_KEY?.trim() || undefined,
    hfModel: secrets.hfModel?.trim() || process.env.HF_IMAGE_MODEL?.trim() || 'black-forest-labs/FLUX.1-schnell',
    cfAccountId: secrets.cfAccountId?.trim() || process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || undefined,
    cfApiToken: secrets.cfApiToken?.trim() || process.env.CLOUDFLARE_API_TOKEN?.trim() || undefined,
    togetherApiKey: secrets.togetherApiKey?.trim() || process.env.TOGETHER_API_KEY?.trim() || undefined,
  };
}

/**
 * Watermark-Free Image Studio backend:
 * 1) Hugging Face router (X-Use-Cache: false)
 * 2) Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell)
 * 3) Together AI
 * 4) Pollinations (nologo=true&private=true)
 */
export async function generateWatermarkFreeImage(
  input: GenerateImageInput,
  creds: ImageCredentials
): Promise<GeneratedImageResult> {
  const prompt = input.prompt.trim();
  if (!prompt) throw new Error('Enter an image prompt first.');

  const width = Math.min(1536, Math.max(256, Math.round((input.width ?? 1024) / 8) * 8));
  const height = Math.min(1536, Math.max(256, Math.round((input.height ?? 1024) / 8) * 8));

  if (input.provider === 'huggingface') {
    if (!creds.hfApiKey) {
      throw new Error('Hugging Face API key is not configured. Add it in Settings & Vault or switch to Pollinations.');
    }
    const hfModel = (input.hfModel || creds.hfModel || 'black-forest-labs/FLUX.1-schnell').trim();
    if (!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(hfModel)) {
      throw new Error('Invalid Hugging Face model ID format (expected owner/model).');
    }
    const endpoint = `https://router.huggingface.co/hf-inference/models/${hfModel}`;
    const res = await safeFetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${creds.hfApiKey}`,
        'Content-Type': 'application/json',
        'X-Use-Cache': 'false',
      },
      body: JSON.stringify({ inputs: prompt, parameters: { width, height } }),
      timeoutMs: 60000,
    });
    if (!res.ok) {
      throw formatQuotaOrProviderError('Hugging Face', res.status, await res.text());
    }
    const mimeType = res.headers.get('content-type')?.split(';')[0] || 'image/png';
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      provider: 'huggingface',
      model: hfModel,
      mimeType,
      dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
      prompt,
      watermarkFree: true,
    };
  }

  if (input.provider === 'cloudflare') {
    if (!creds.cfAccountId || !creds.cfApiToken) {
      throw new Error('Cloudflare Account ID and API Token are required. Configure them in Settings & Vault.');
    }
    const accountId = creds.cfAccountId.trim();
    if (!/^[a-zA-Z0-9_-]{8,64}$/.test(accountId)) {
      throw new Error('Invalid Cloudflare Account ID.');
    }
    const allowedCfModels = new Set([
      '@cf/black-forest-labs/flux-1-schnell',
      '@cf/stabilityai/stable-diffusion-xl-base-1.0',
      '@cf/bytedance/stable-diffusion-xl-lightning',
      '@cf/lykon/dreamshaper-8-lcm',
    ]);
    const requestedCf = (input.hfModel || '').trim();
    const cfModel = allowedCfModels.has(requestedCf) ? requestedCf : '@cf/black-forest-labs/flux-1-schnell';
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${cfModel}`;
    const cfBody = cfModel.includes('flux-1-schnell')
      ? { prompt, steps: 4 }
      : { prompt, width, height };
    const res = await safeFetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${creds.cfApiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(cfBody),
      timeoutMs: 60000,
    });
    if (!res.ok) {
      throw formatQuotaOrProviderError('Cloudflare Workers AI', res.status, await res.text());
    }
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      const json = (await res.json()) as { result?: { image?: string }; errors?: Array<{ message?: string }> };
      const b64 = json.result?.image;
      if (!b64) {
        const msg = json.errors?.map((e) => e.message).filter(Boolean).join('; ') || 'No image payload returned';
        throw new Error(`Cloudflare Workers AI error: ${msg}`);
      }
      return {
        provider: 'cloudflare',
        model: cfModel,
        mimeType: 'image/jpeg',
        dataUrl: `data:image/jpeg;base64,${b64}`,
        prompt,
        watermarkFree: true,
      };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const mimeType = ct.split(';')[0] || 'image/png';
    return {
      provider: 'cloudflare',
      model: cfModel,
      mimeType,
      dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
      prompt,
      watermarkFree: true,
    };
  }

  if (input.provider === 'together') {
    if (!creds.togetherApiKey) {
      throw new Error('Together AI API key is not configured. Add it in Settings & Vault.');
    }
    const model = 'black-forest-labs/FLUX.1-schnell-Free';
    const res = await safeFetch('https://api.together.xyz/v1/images/generations', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${creds.togetherApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        prompt,
        width,
        height,
        steps: 4,
        n: 1,
        response_format: 'b64_json',
      }),
      timeoutMs: 60000,
    });
    if (!res.ok) {
      throw formatQuotaOrProviderError('Together AI', res.status, await res.text());
    }
    const json = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
    const item = json.data?.[0];
    if (item?.b64_json) {
      return {
        provider: 'together',
        model,
        mimeType: 'image/png',
        dataUrl: `data:image/png;base64,${item.b64_json}`,
        prompt,
        watermarkFree: true,
      };
    }
    if (item?.url) {
      const imgRes = await safeFetch(item.url, { timeoutMs: 25000 });
      if (!imgRes.ok) throw new Error(`Failed to retrieve generated image (HTTP ${imgRes.status}).`);
      const buf = Buffer.from(await imgRes.arrayBuffer());
      const mimeType = imgRes.headers.get('content-type')?.split(';')[0] || 'image/png';
      return {
        provider: 'together',
        model,
        mimeType,
        dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
        prompt,
        watermarkFree: true,
      };
    }
    throw new Error('Together AI returned no image data.');
  }

  // Pollinations (watermark-free via nologo=true&private=true)
  const seed = Number.isFinite(input.seed) ? Math.floor(Math.abs(input.seed!)) : Math.floor(Math.random() * 1_000_000);
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=${width}&height=${height}&nologo=true&private=true&seed=${seed}`;
  const res = await safeFetch(url, { timeoutMs: 60000 });
  if (!res.ok) {
    throw formatQuotaOrProviderError('Pollinations', res.status, await res.text());
  }
  const mimeType = res.headers.get('content-type')?.split(';')[0] || 'image/jpeg';
  const buf = Buffer.from(await res.arrayBuffer());
  return {
    provider: 'pollinations',
    model: 'pollinations-flux',
    mimeType,
    dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
    prompt,
    watermarkFree: false,
  };
}

export async function enhanceImagePrompt(input: {
  prompt: string;
  provider: ChatProviderId;
  model: string;
  creds: ProviderCredentials;
}): Promise<string> {
  if (!input.model.trim()) {
    throw new Error('Select a synced chat model first to use Prompt Enhancer.');
  }
  let output = '';
  const controller = new AbortController();
  await streamChatCompletion({
    provider: input.provider,
    model: input.model,
    systemPrompt:
      'You are an expert image prompt engineer. Rewrite the user prompt into a crisp, vivid, detailed visual generation prompt (lighting, lens, composition, materials, color palette). Output ONLY the improved prompt text with no preamble, quotes, or commentary.',
    messages: [{ role: 'user', content: input.prompt.trim() }],
    creds: input.creds,
    effort: 'low',
    temperature: 0.7,
    signal: controller.signal,
    onEvent: (ev) => {
      if (ev.type === 'done') output = ev.content;
    },
  });
  return output.trim() || input.prompt.trim();
}
