interface RedactionRule {
  pattern: RegExp;
  replacement: string;
}

const DEFAULT_REDACTION_RULES: readonly RedactionRule[] = [
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    pattern:
      /\b([A-Z0-9_]*(?:API_KEY|_TOKEN(?![A-Z])|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|PASSWORD|SECRET)[A-Z0-9_]*|TOKEN)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'`]+)/g,
    replacement: '$1=[REDACTED]',
  },
  {
    pattern: /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/g,
    replacement: '$1[REDACTED]@',
  },
  {
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED]',
  },
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: '$1[REDACTED]',
  },
  {
    pattern: /\bsk-ant-[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED]',
  },
  {
    pattern: /\bsk-(?:proj-|or-v1-)?[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED]',
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    replacement: '[REDACTED]',
  },
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}\b/g,
    replacement: '[REDACTED]',
  },
  {
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: '[REDACTED]',
  },
  {
    pattern: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g,
    replacement: '[REDACTED]',
  },
];

/**
 * Redacts API keys, bearer tokens, Telegram bot tokens, and secret environment
 * assignments before persisting tool traces or returning tool outputs.
 */
export class SecretRedactor {
  private readonly rules: readonly RedactionRule[];

  constructor(extraRules: readonly RedactionRule[] = []) {
    this.rules = [...DEFAULT_REDACTION_RULES, ...extraRules];
  }

  redact(input: string): string {
    let output = input;
    for (const rule of this.rules) {
      output = output.replace(rule.pattern, rule.replacement);
    }
    return output;
  }

  redactValue<T>(value: T): T {
    if (typeof value === 'string') {
      return this.redact(value) as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.redactValue(item)) as T;
    }
    if (value !== null && typeof value === 'object') {
      const redactedObj: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        redactedObj[key] = this.redactValue(entry);
      }
      return redactedObj as T;
    }
    return value;
  }
}

const defaultRedactor = new SecretRedactor();

/** Redacts secret patterns in a text string using the default SecretRedactor rules. */
export function redactSecrets(input: string): string {
  return defaultRedactor.redact(input);
}
