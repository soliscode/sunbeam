import assert from 'node:assert/strict';
import path from 'node:path';
import { chatItems, reviewFinding, type ChatContext } from '../../src/chat/chatPresentation';
import {
  FINDING_FORMAT_INTRO,
  fallbackReviewPrompt,
  isReviewPrompt,
  reviewPrompt,
} from '../../src/chat/reviewCommands';
import { fixPrompt, parseReview, type ReviewFinding } from '../../src/chat/reviewFindings';
import { parseWebviewMessage } from '../../src/chat/webviewMessages';
import { SessionStore } from '../../src/model/SessionStore';
import { MemoryLogger } from '../support/fakes';

const CODEX = ['review', 'review-branch', 'review-commit', 'plan'].map((name) => ({ name }));
const CLAUDE = ['code-review', 'security-review', 'compact'].map((name) => ({ name }));
const ANTIGRAVITY = ['plan', 'logout', 'usage'].map((name) => ({ name }));
const SHA = '4bcc8f6a1b2c3d4e5f60718293a4b5c6d7e8f901';

suite('Review commands (#82)', () => {
  test('Codex uses its own review commands', () => {
    assert.equal(reviewPrompt({ kind: 'uncommitted' }, CODEX), '/review');
    assert.equal(
      reviewPrompt({ kind: 'branch', mergeBase: SHA, base: 'develop', branch: 'feature' }, CODEX),
      '/review-branch develop',
    );
    assert.equal(reviewPrompt({ kind: 'commit', sha: SHA }, CODEX), `/review-commit ${SHA}`);
  });

  test('Codex branch review without a base branch falls back to the prompt', () => {
    const text = reviewPrompt({ kind: 'branch', mergeBase: SHA }, CODEX);
    assert.ok(text.includes('git diff 4bcc8f6a1b2c'), text);
  });

  test('Claude uses /code-review for uncommitted changes only', () => {
    assert.equal(reviewPrompt({ kind: 'uncommitted' }, CLAUDE), '/code-review');
    const branch = reviewPrompt(
      { kind: 'branch', mergeBase: SHA, base: 'develop', branch: 'f' },
      CLAUDE,
    );
    assert.ok(
      branch.startsWith('Review all changes on branch `f` since it diverged from `develop`'),
    );
    assert.ok(
      reviewPrompt({ kind: 'commit', sha: SHA }, CLAUDE).startsWith('Review commit `4bcc8f6a1b2c`'),
    );
  });

  test('Antigravity and a lone /review get the fallback prompt', () => {
    for (const commands of [ANTIGRAVITY, [{ name: 'review' }]]) {
      const text = reviewPrompt({ kind: 'uncommitted' }, commands);
      assert.ok(text.startsWith('Review the uncommitted changes'), text);
      assert.ok(text.includes(FINDING_FORMAT_INTRO));
    }
  });

  test('review prompts are recognized, other prompts are not', () => {
    for (const t of [
      '/review',
      '/review-branch main',
      '/code-review low',
      '/security-review',
      ' /review-commit x',
    ])
      assert.ok(isReviewPrompt(t), t);
    assert.ok(isReviewPrompt(fallbackReviewPrompt({ kind: 'commit', sha: SHA, subject: 's' })));
    for (const t of ['/reviewer', 'please review this', '/compact', 'review the code'])
      assert.ok(!isReviewPrompt(t), t);
  });
});

suite('Review findings (#82)', () => {
  test('Codex output, as captured from codex-acp 2.13.0', () => {
    const text = [
      'The new loop reads past the end of the array, causing ordinary calls to `avg` to return `NaN`.',
      '',
      'Review comment:',
      '',
      '- [P1] Stop the average loop before the end of the array — /tmp/repo/math.ts:3-3',
      '  For a non-empty array such as `[2, 4]`, the `<=` condition lets the loop reach `xs.length`.',
      '  Stop the loop at `i < xs.length`.',
      '- [P3] Name the accumulator — /tmp/repo/math.ts:2-4',
      '  `s` is terse.',
    ].join('\n');
    const segments = parseReview(text);
    assert.ok(segments);
    assert.deepEqual(
      segments.map((s) => s.kind),
      ['text', 'finding', 'finding'],
    );
    const findings = segments.flatMap((s) => (s.kind === 'finding' ? [s.finding] : []));
    assert.deepEqual(findings[0], {
      severity: 'P1',
      level: 'high',
      title: 'Stop the average loop before the end of the array',
      body:
        'For a non-empty array such as `[2, 4]`, the `<=` condition lets the loop reach `xs.length`.\n' +
        'Stop the loop at `i < xs.length`.',
      path: '/tmp/repo/math.ts',
      line: 3,
    });
    assert.deepEqual(
      findings.map((f) => [f.level, f.endLine]),
      [
        ['high', undefined],
        ['low', 4],
      ],
    );
  });

  test('Claude /code-review output, as captured from claude-agent-acp 0.116.0', () => {
    const text =
      'math.ts:3 — important — The loop condition `i <= xs.length` is off by one. On the last pass it reads ' +
      '`xs[xs.length]`, so `avg` returns `NaN`. Fix: change the condition to `i < xs.length`.\n\n' +
      'src/a.ts:10 — nit — Unused import.';
    const segments = parseReview(text);
    assert.ok(segments);
    const findings = segments.flatMap((s) => (s.kind === 'finding' ? [s.finding] : []));
    assert.deepEqual(
      findings.map((f) => [f.severity, f.level, f.title, f.path]),
      [
        ['Important', 'high', 'The loop condition `i <= xs.length` is off by one.', 'math.ts'],
        ['Nit', 'low', 'Unused import.', 'src/a.ts'],
      ],
    );
    assert.ok(findings.at(0)?.body.startsWith('On the last pass'));
  });

  test('text after a finding stays Markdown', () => {
    const segments = parseReview(
      '- [P2] Risky cast — a.ts:1\n  Explain.\n\nOverall: looks fine otherwise.',
    );
    assert.deepEqual(
      segments?.map((s) => (s.kind === 'text' ? s.text.trim() : s.finding.title)),
      ['Risky cast', 'Overall: looks fine otherwise.'],
    );
  });

  test('no findings, or findings only inside a code fence → undefined', () => {
    assert.equal(parseReview('No issues found.'), undefined);
    assert.equal(parseReview('```\n- [P1] Example — a.ts:1\n```'), undefined);
    assert.equal(parseReview('See a.ts:3 — this line — is fine'), undefined);
  });

  test('fix prompt names the finding', () => {
    const f: ReviewFinding = {
      severity: 'P1',
      level: 'high',
      title: 'Off by one',
      body: 'Use <.',
      path: 'math.ts',
      line: 3,
      endLine: 4,
    };
    assert.equal(fixPrompt(f), 'Fix this review finding:\n\n[P1] Off by one — math.ts:3-4\nUse <.');
    assert.equal(
      fixPrompt({ ...f, body: '', endLine: undefined }),
      'Fix this review finding:\n\n[P1] Off by one — math.ts:3',
    );
  });
});

suite('Review findings in the chat (#82)', () => {
  const ROOT = path.resolve('/repo');
  const FINDING = '- [P1] Off by one — math.ts:3\n  Use <.';

  test('only the answer to a review prompt becomes cards; the host resolves a finding by item and index', () => {
    const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
    store.addSession(
      {
        id: 's',
        harnessId: 'mock',
        cwd: ROOT,
        additionalDirectories: [],
        pinned: false,
        archived: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        lastSeenAt: '2026-01-01T00:00:00.000Z',
      },
      { connected: true },
    );
    store.apply('s', [
      { type: 'MessageUpsert', role: 'user', messageId: 'u1', text: 'explain this' },
      { type: 'MessageChunk', role: 'agent', messageId: 'a1', text: FINDING },
      { type: 'MessageUpsert', role: 'user', messageId: 'u2', text: '/review' },
      { type: 'MessageChunk', role: 'agent', messageId: 'a2', text: `Summary.\n\n${FINDING}` },
    ]);
    const existing = path.join(ROOT, 'math.ts');
    const ctx: ChatContext = {
      store,
      harnessDisplayName: () => 'Mock',
      fileExists: (p) => p === existing,
    };
    const agents = chatItems(ctx, store.get('s')!).filter((i) => i.kind === 'agent');
    assert.equal(agents.length, 2);
    const [plain, review] = agents;
    assert.ok(plain?.kind === 'agent' && review?.kind === 'agent');
    assert.equal(plain.review, undefined, 'not a review turn');
    assert.deepEqual(review.review, [
      { kind: 'text', text: 'Summary.\n' },
      {
        kind: 'finding',
        index: 0,
        severity: 'P1',
        level: 'high',
        title: 'Off by one',
        body: 'Use <.',
        location: 'math.ts:3',
        link: true,
        fixable: true,
      },
    ]);
    assert.deepEqual(reviewFinding(ctx, store.get('s')!, review.id, 0)?.path, existing);
    assert.equal(reviewFinding(ctx, store.get('s')!, plain.id, 0), undefined, 'not a review turn');
    assert.equal(reviewFinding(ctx, store.get('s')!, review.id, 1), undefined, 'no such finding');
  });

  test('openFinding / fixFinding / review messages are checked', () => {
    assert.deepEqual(parseWebviewMessage({ type: 'fixFinding', itemId: 'i1', index: 0 }), {
      type: 'fixFinding',
      itemId: 'i1',
      index: 0,
    });
    assert.equal(parseWebviewMessage({ type: 'openFinding', itemId: 'i1', index: 0.5 }), undefined);
    assert.equal(parseWebviewMessage({ type: 'openFinding', index: 0 }), undefined);
    assert.deepEqual(parseWebviewMessage({ type: 'review' }), { type: 'review' });
  });
});
