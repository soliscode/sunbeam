/*
 * Copyright 2027 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { type InteractionBroker } from '@soliscode/sunbeam-core/acp/InteractionBroker';
import { type ElicitationResult, type PermissionOutcome } from '@soliscode/sunbeam-core/acp/types';
import { PendingInteractions } from '@soliscode/sunbeam-core/model/PendingInteractions';
import { SessionStore } from '@soliscode/sunbeam-core/model/SessionStore';
import { InteractionPrompts } from '../../src/acp/InteractionPrompts';
import { MemoryLogger, ScriptedBroker } from '../../../../test/support/fakes';

/** Pickers the test answers by hand; `closed` counts those closed by their signal. */
class FakePickers implements InteractionBroker {
  readonly shown: string[] = [];
  closed = 0;
  private answers: ((answer: unknown) => void)[] = [];

  requestPermission(request: { title: string }, signal: AbortSignal): Promise<PermissionOutcome> {
    return this.show(request.title, signal, { outcome: 'cancelled' });
  }

  elicit(request: { message: string }, signal: AbortSignal): Promise<ElicitationResult> {
    return this.show(request.message, signal, { action: 'cancel' });
  }

  /** Answers the oldest open picker. */
  answer(value: PermissionOutcome | ElicitationResult): void {
    this.answers.shift()?.(value);
  }

  private show<T>(title: string, signal: AbortSignal, dismissed: T): Promise<T> {
    this.shown.push(title);
    return new Promise<T>((resolve) => {
      this.answers.push(resolve as (answer: unknown) => void);
      signal.addEventListener('abort', () => {
        this.closed++;
        resolve(dismissed);
      });
    });
  }
}

function setup(pickers: InteractionBroker = new FakePickers()) {
  const logger = new MemoryLogger();
  const store = new SessionStore({ logger, debounceMs: 1 });
  store.addSession(
    {
      id: 's',
      harnessId: 'claude',
      title: 'T',
      cwd: '/w',
      additionalDirectories: [],
      archived: false,
      createdAt: '2027-01-01T00:00:00Z',
      lastSeenAt: '2027-01-01T00:00:00Z',
    },
    { connected: true },
  );
  const interactions = new PendingInteractions(store);
  const prompts = new InteractionPrompts(interactions, pickers, logger);
  return { logger, store, interactions, prompts };
}

const permission = (sessionId: string) => ({
  sessionId,
  title: 'Run tests?',
  options: [
    { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
    { optionId: 'no', name: 'Reject', kind: 'reject_once' },
  ],
  raw: {},
});
const question = { mode: 'form', message: 'Name?', raw: {} };
const live = () => new AbortController().signal;
/** Lets a queued picker open. */
const soon = () => new Promise((r) => setImmediate(r));

suite('Requests answered with pickers (#410)', () => {
  test('a request of no known session is asked at once; the answer reaches the agent', async () => {
    const pickers = new FakePickers();
    const { interactions } = setup(pickers);
    const allowed = interactions.requestPermission(permission('other'), live());
    const asked = interactions.elicit(question, live());
    await soon();
    assert.deepEqual(
      pickers.shown,
      ['Run tests?'],
      'one picker at a time: a second would close it',
    );
    assert.deepEqual(
      interactions.pending.map((p) => p.sessionId),
      [undefined, undefined],
    );
    pickers.answer({ outcome: 'selected', optionId: 'no' });
    await soon();
    assert.deepEqual(pickers.shown, ['Run tests?', 'Name?']);
    pickers.answer({ action: 'decline' });
    assert.deepEqual(await allowed, { outcome: 'selected', optionId: 'no' });
    assert.deepEqual(await asked, { action: 'decline' });
    assert.deepEqual(interactions.pending, []);
  });

  test('without a card, a dismissed or failing picker cancels the request, never approves it', async () => {
    const pickers = new FakePickers();
    const { interactions } = setup(pickers);
    const dismissed = interactions.requestPermission(permission('other'), live());
    const asked = interactions.elicit(question, live());
    await soon();
    pickers.answer({ outcome: 'cancelled' });
    await soon();
    pickers.answer({ action: 'cancel' });
    assert.deepEqual(await dismissed, { outcome: 'cancelled' });
    assert.deepEqual(await asked, { action: 'cancel' });

    const broken = setup({
      requestPermission: () => Promise.reject(new Error('no window')),
      elicit: () => Promise.reject(new Error('no window')),
    });
    assert.deepEqual(await broken.interactions.requestPermission(permission('other'), live()), {
      outcome: 'cancelled',
    });
    assert.equal(broken.logger.lines.filter((l) => l.includes('no window')).length, 1);
  });

  test('a request with a card opens no picker by itself; respond() answers it, dismissing keeps it', async () => {
    const pickers = new FakePickers();
    const { interactions, prompts, store } = setup(pickers);
    const answer = interactions.requestPermission(permission('s'), live());
    const [pending] = interactions.pending;
    assert.ok(pending);
    assert.equal(pending.sessionId, 's');
    assert.deepEqual(pickers.shown, []);

    const first = prompts.respond(pending.key);
    await soon();
    pickers.answer({ outcome: 'cancelled' });
    assert.equal(await first, false);
    assert.equal(interactions.pending.length, 1, 'still pending');

    const second = prompts.respond(pending.key);
    await soon();
    pickers.answer({ outcome: 'selected', optionId: 'yes' });
    assert.equal(await second, true);
    assert.deepEqual(await answer, { outcome: 'selected', optionId: 'yes' });
    assert.equal(store.interaction(pending.key)?.outcome, 'Allow');
    assert.equal(await prompts.respond(pending.key), false, 'answered once');
  });

  test('a picker closes when the card answers first or the turn is cancelled; a queued one never opens', async () => {
    const pickers = new FakePickers();
    const { interactions, prompts } = setup(pickers);
    const abort = new AbortController();
    const first = interactions.requestPermission(permission('s'), live());
    const second = interactions.elicit({ ...question, sessionId: 's' }, abort.signal);
    const [a, b] = interactions.pending;
    assert.ok(a && b);
    const responding = [prompts.respond(a.key), prompts.respond(b.key)];
    const third = interactions.elicit({ ...question, message: 'Queued?' }, abort.signal);
    await soon();
    interactions.answerPermission(a.key, 'no');
    await soon();
    abort.abort();
    assert.deepEqual(await first, { outcome: 'selected', optionId: 'no' });
    assert.deepEqual(await second, { action: 'cancel' });
    assert.deepEqual(await third, { action: 'cancel' });
    assert.deepEqual(await Promise.all(responding), [false, false]);
    await soon();
    assert.deepEqual(pickers.shown, ['Run tests?', 'Name?']);
    assert.equal(pickers.closed, 2);
  });

  test('dispose closes the open picker, opens no queued one and answers nothing', async () => {
    const pickers = new FakePickers();
    const { interactions, prompts } = setup(pickers);
    void interactions.requestPermission(permission('other'), live());
    void interactions.elicit(question, live());
    await soon();
    prompts.dispose();
    await soon();
    assert.deepEqual(pickers.shown, ['Run tests?']);
    assert.equal(pickers.closed, 1);
    assert.equal(interactions.pending.length, 2, 'left to their connections');
  });

  test('the test hook answers instead: no picker opens; after dispose none does either', async () => {
    const pickers = new FakePickers();
    const { interactions, prompts } = setup(pickers);
    interactions.setInner(new ScriptedBroker());
    await interactions.requestPermission(permission('other'), live());
    interactions.setInner(undefined);
    prompts.dispose();
    void interactions.requestPermission(permission('other'), live());
    await soon();
    assert.deepEqual(pickers.shown, []);
    assert.equal(interactions.pending.length, 1, 'waits for a client, not answered by itself');
    assert.equal(interactions.cancel('unknown'), false);
  });
});

suite('Pending interactions: cancellation and order (#410 review)', () => {
  test('a request cancelled before it starts is never announced; its card says Cancelled', async () => {
    const { interactions, store } = setup();
    const announced: string[] = [];
    interactions.onDidRequest((p) => {
      announced.push(p.key);
      interactions.answerPermission(p.key, 'yes');
    });
    const answer = await interactions.requestPermission(permission('s'), AbortSignal.abort());
    assert.deepEqual(answer, { outcome: 'cancelled' });
    assert.deepEqual(announced, []);
    const cards = [...(store.get('s')?.interactions.values() ?? [])];
    assert.deepEqual(
      cards.map((c) => c.outcome),
      ['Cancelled'],
    );
    assert.equal(store.get('s')?.pendingRequests.length, 0);
  });

  test('an answer right after the cancellation is refused', async () => {
    const { interactions } = setup();
    const abort = new AbortController();
    const answer = interactions.requestPermission(permission('s'), abort.signal);
    const [pending] = interactions.pending;
    assert.ok(pending);
    abort.abort();
    assert.equal(interactions.answerPermission(pending.key, 'yes'), false);
    assert.deepEqual(await answer, { outcome: 'cancelled' });
  });

  test('when a request settles, its card already shows the outcome', async () => {
    const { interactions, store } = setup();
    const seen: unknown[] = [];
    interactions.onDidSettle((key) =>
      seen.push(store.interaction(key)?.outcome, store.get('s')?.pendingRequests.length),
    );
    const answer = interactions.requestPermission(permission('s'), live());
    interactions.answerPermission(interactions.pending[0]!.key, 'yes');
    await answer;
    assert.deepEqual(seen, ['Allow', 0]);
  });

  test('a test broker that throws cancels the request and leaves nothing pending', async () => {
    const { interactions } = setup();
    const fail = () => {
      throw new Error('broken');
    };
    interactions.setInner({ requestPermission: fail, elicit: fail });
    assert.deepEqual(await interactions.requestPermission(permission('s'), live()), {
      outcome: 'cancelled',
    });
    assert.deepEqual(interactions.pending, []);
  });

  test('announced and listed requests are plain data', () => {
    const { interactions } = setup();
    const announced: unknown[] = [];
    interactions.onDidRequest((p) => announced.push(p));
    void interactions.requestPermission(permission('s'), live());
    assert.deepEqual(structuredClone(announced), interactions.pending);
  });
});
