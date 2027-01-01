export interface PiiScrubResult {
  text: string;
  redactions: number;
  categories: string[];
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum > 0 && sum % 10 === 0;
}

/**
 * Pure client/server PII scrubber before sending prompts to external models.
 */
export function scrubPii(input: string): PiiScrubResult {
  let text = input || '';
  let redactions = 0;
  const cats = new Set<string>();

  const replaceCount = (pattern: RegExp, replacement: string, category: string) => {
    text = text.replace(pattern, () => {
      redactions++;
      cats.add(category);
      return replacement;
    });
  };

  // API keys / secrets
  replaceCount(/\b(sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,})\b/g, '[API_KEY]', 'api_key');
  replaceCount(/\b(AIza[0-9A-Za-z_-]{20,})\b/g, '[API_KEY]', 'api_key');
  replaceCount(/\b(nvapi-[A-Za-z0-9_-]{20,})\b/g, '[API_KEY]', 'api_key');
  replaceCount(/\b(ghp_[A-Za-z0-9]{20,})\b/g, '[API_KEY]', 'api_key');

  // Emails
  replaceCount(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[EMAIL]', 'email');

  // SSNs
  replaceCount(/\b\d{3}-\d{2}-\d{4}\b/g, '[SSN]', 'ssn');

  // Credit cards (Luhn-checked)
  text = text.replace(/\b(?:\d[ -]*?){13,19}\b/g, (match) => {
    const digits = match.replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) {
      redactions++;
      cats.add('card');
      return '[CARD]';
    }
    return match;
  });

  // Phone numbers
  replaceCount(/(?<!\w)(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]\d{3}[-.\s]\d{4}\b/g, '[PHONE]', 'phone');

  return {
    text,
    redactions,
    categories: Array.from(cats),
  };
}
