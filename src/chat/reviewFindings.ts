/**
 * Review findings in an agent's answer (#82). No harness sends structured findings over ACP (verified
 * 2026-12-09), so the known text formats are recognized line by line:
 * - Codex `/review` and Sunbeam's fallback prompt: `- [P1] <title> — <path>:<line>[-<end>]`, the explanation
 *   indented on the following lines.
 * - Claude `/code-review`: `<path>:<line> — <important|pre_existing|nit> — <text>`, one paragraph.
 * Everything else stays Markdown around the findings.
 */

type SeverityLevel = 'high' | 'medium' | 'low';

export interface ReviewFinding {
  /** As shown on the badge: `P1`, `Important`, `Nit`. */
  severity: string;
  level: SeverityLevel;
  title: string;
  body: string;
  /** As written by the agent: absolute, or relative to the working directory. */
  path: string;
  line: number;
  endLine?: number | undefined;
}

export type ReviewSegment =
  { kind: 'text'; text: string } | { kind: 'finding'; finding: ReviewFinding };

const DASH = '\\s+[—–-]{1,2}\\s+';
const LOCATION = '`?([^\\s`]+?):(\\d+)(?:-(\\d+))?`?';
const PRIORITY_LINE = new RegExp(
  `^\\s*(?:[-*]|\\d+\\.)\\s+\\[(P[0-3])\\]\\s+(.+?)${DASH}${LOCATION}\\s*$`,
);
const CLAUDE_LINE = new RegExp(
  `^\\s*(?:[-*]\\s+)?${LOCATION}${DASH}(important|pre[_-]existing|nit)${DASH}(.+)$`,
  'i',
);

const PRIORITY_LEVELS: Record<string, SeverityLevel> = {
  P0: 'high',
  P1: 'high',
  P2: 'medium',
  P3: 'low',
};
const CLAUDE_SEVERITIES: Record<string, { label: string; level: SeverityLevel }> = {
  important: { label: 'Important', level: 'high' },
  pre_existing: { label: 'Pre-existing', level: 'medium' },
  nit: { label: 'Nit', level: 'low' },
};

/** Splits Claude's one-paragraph finding into a title (first sentence) and the rest. */
function splitSentence(text: string): { title: string; body: string } {
  const match = /^(.+?[.!?])\s+(\S[\s\S]*)$/.exec(text);
  return match?.[1] && match[2] ? { title: match[1], body: match[2] } : { title: text, body: '' };
}

function lineNumber(s: string | undefined): number | undefined {
  const n = s === undefined ? NaN : Number(s);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

interface Start {
  finding: ReviewFinding;
  /** Claude's format: the paragraph continues on unindented lines too. */
  paragraph: boolean;
}

function findingStart(line: string): Start | undefined {
  const p = PRIORITY_LINE.exec(line);
  if (p?.[1] && p[2] && p[3]) {
    const start = lineNumber(p[4]);
    if (start === undefined) return undefined;
    const end = lineNumber(p[5]);
    return {
      paragraph: false,
      finding: {
        severity: p[1],
        level: PRIORITY_LEVELS[p[1]] ?? 'medium',
        title: p[2].trim(),
        body: '',
        path: p[3],
        line: start,
        ...(end !== undefined && end !== start ? { endLine: end } : {}),
      },
    };
  }
  const c = CLAUDE_LINE.exec(line);
  if (c?.[1] && c[4] && c[5]) {
    const start = lineNumber(c[2]);
    if (start === undefined) return undefined;
    const end = lineNumber(c[3]);
    const severity = CLAUDE_SEVERITIES[c[4].toLowerCase().replace('-', '_')] ?? {
      label: c[4],
      level: 'medium' as const,
    };
    const { title, body } = splitSentence(c[5].trim());
    return {
      paragraph: true,
      finding: {
        severity: severity.label,
        level: severity.level,
        title,
        body,
        path: c[1],
        line: start,
        ...(end !== undefined && end !== start ? { endLine: end } : {}),
      },
    };
  }
  return undefined;
}

/**
 * The answer split into Markdown and findings, in order; undefined when it has no findings (render it as
 * plain Markdown). Fenced code blocks are never searched for findings.
 */
export function parseReview(text: string): ReviewSegment[] | undefined {
  const lines = text.split('\n');
  const segments: ReviewSegment[] = [];
  let prose: string[] = [];
  let current: { start: Start; body: string[] } | undefined;
  let fenced = false;
  let found = false;

  const flushProse = () => {
    const t = prose.join('\n');
    if (t.trim()) segments.push({ kind: 'text', text: t });
    prose = [];
  };
  const flushFinding = () => {
    if (!current) return;
    const { finding } = current.start;
    const extra = current.body.join('\n').trim();
    const body = [finding.body, extra].filter(Boolean).join(current.start.paragraph ? ' ' : '\n');
    segments.push({ kind: 'finding', finding: { ...finding, body } });
    current = undefined;
  };

  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const start = fenced ? undefined : findingStart(line);
    if (start) {
      flushFinding();
      flushProse();
      current = { start, body: [] };
      found = true;
      continue;
    }
    if (current && !fenced) {
      const continues = current.start.paragraph
        ? line.trim() !== ''
        : /^\s{2,}\S/.test(line) || (line.trim() === '' && current.body.length === 0);
      if (continues) {
        if (line.trim())
          current.body.push(current.start.paragraph ? line.trim() : line.replace(/^\s{2,4}/, ''));
        continue;
      }
      flushFinding();
    }
    prose.push(line);
  }
  flushFinding();
  flushProse();
  return found ? segments : undefined;
}

/** The prompt for "Ask agent to fix". */
export function fixPrompt(f: ReviewFinding): string {
  const where = `${f.path}:${f.line}${f.endLine ? `-${f.endLine}` : ''}`;
  return [`Fix this review finding:`, '', `[${f.severity}] ${f.title} — ${where}`, f.body]
    .filter((l, i) => i < 3 || l.trim())
    .join('\n');
}
