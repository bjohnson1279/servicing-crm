export interface RedactionReport {
  redactedText: string;
  redactionCount: number;
  matchedCategories: string[];
}

interface RedactionRule {
  category: string;
  pattern: RegExp;
  replacement: string;
}

const REDACTION_RULES: readonly RedactionRule[] = [
  {
    category: 'GITHUB_TOKEN',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,255}\b/g,
    replacement: '[REDACTED:GITHUB_TOKEN]',
  },
  {
    category: 'GITHUB_FINE_GRAINED_PAT',
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g,
    replacement: '[REDACTED:GITHUB_PAT]',
  },
  {
    category: 'STRIPE_SECRET_KEY',
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,128}\b/g,
    replacement: '[REDACTED:STRIPE_KEY]',
  },
  {
    category: 'AWS_ACCESS_KEY',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED:AWS_ACCESS_KEY]',
  },
  {
    category: 'PRIVATE_KEY_BLOCK',
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED:PRIVATE_KEY_BLOCK]',
  },
  {
    category: 'JWT_TOKEN',
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED:JWT]',
  },
  {
    category: 'CONNECTION_URI_CREDENTIALS',
    pattern:
      /\b((?:postgres(?:ql)?(?:\+asyncpg)?|redis|rediss|mongodb(?:\+srv)?|mysql|amqp|https?):\/\/)([^:\s/@'"`]+):([^@\s'"`]+)@/gi,
    replacement: '$1[REDACTED:USER]:[REDACTED:PASSWORD]@',
  },
  {
    category: 'LARAVEL_APP_KEY',
    pattern: /\bbase64:[A-Za-z0-9+/]{32,}={0,2}\b/g,
    replacement: '[REDACTED:LARAVEL_APP_KEY]',
  },
  {
    category: 'BEARER_AUTH_HEADER',
    pattern: /(\bAuthorization\s*[:=]\s*Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi,
    replacement: '$1[REDACTED:BEARER_TOKEN]',
  },
  {
    category: 'ENV_SECRET_ASSIGNMENT',
    pattern:
      /\b((?:JWT_SECRET|REDIS_PASSWORD|POSTGRES_PASSWORD|LARAVEL_APP_KEY|APP_KEY|DB_PASSWORD|STRIPE_SECRET_KEY|TWILIO_AUTH_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GITHUB_TOKEN|GITHUB_READONLY_TOKEN|API_KEY|SECRET_KEY)\s*[:=]\s*)(["']?)([^\s"'`,;]{6,})\2/gi,
    replacement: '$1$2[REDACTED:SECRET]$2',
  },
];

export function redactSecrets(input: string): RedactionReport {
  let redactedText = input;
  let redactionCount = 0;
  const matchedCategories = new Set<string>();

  for (const rule of REDACTION_RULES) {
    redactedText = redactedText.replace(rule.pattern, (...args) => {
      redactionCount += 1;
      matchedCategories.add(rule.category);

      // Preserve capture groups ($1, $2) when replacement uses them
      let out = rule.replacement;
      const captures = args.slice(1, -2);
      captures.forEach((cap, idx) => {
        out = out.replaceAll(`$${idx + 1}`, typeof cap === 'string' ? cap : '');
      });
      return out;
    });
  }

  return {
    redactedText,
    redactionCount,
    matchedCategories: Array.from(matchedCategories),
  };
}
