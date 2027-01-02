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
import { MemoryLogger, ScriptedBroker } from '../support/fakes';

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

suite('Requests answered with pickers (#410)', () => {
  test('a request of no known session is asked at once; the answer reaches the agent', async () => {
    const pickers = new FakePickers();
    const { interactions } = setup(pickers);
    const allowed = interactions.requestPermission(permission('other'), live());
    const asked = interactions.elicit(question, live());
    assert.deepEqual(pickers.shown, ['Run tests?', 'Name?']);
    assert.deepEqual(
      interactions.pending.map((p) => p.sessionId),
      [undefined, undefined],
    );
    pickers.answer({ outcome: 'selected', optionId: 'no' });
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
    pickers.answer({ outcome: 'cancelled' });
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
    pickers.answer({ outcome: 'cancelled' });
    assert.equal(await first, false);
    assert.equal(interactions.pending.length, 1, 'still pending');

    const second = prompts.respond(pending.key);
    pickers.answer({ outcome: 'selected', optionId: 'yes' });
    assert.equal(await second, true);
    assert.deepEqual(await answer, { outcome: 'selected', optionId: 'yes' });
    assert.equal(store.interaction(pending.key)?.outcome, 'Allow');
    assert.equal(await prompts.respond(pending.key), false, 'answered once');
  });

  test('a picker closes when the card answers first or the turn is cancelled', async () => {
    const pickers = new FakePickers();
    const { interactions, prompts } = setup(pickers);
    const abort = new AbortController();
    const first = interactions.requestPermission(permission('s'), live());
    const second = interactions.elicit({ ...question, sessionId: 's' }, abort.signal);
    const third = interactions.elicit(question, abort.signal);
    const [a, b] = interactions.pending;
    assert.ok(a && b);
    const responding = [prompts.respond(a.key), prompts.respond(b.key)];
    interactions.answerPermission(a.key, 'no');
    abort.abort();
    assert.deepEqual(await first, { outcome: 'selected', optionId: 'no' });
    assert.deepEqual(await second, { action: 'cancel' });
    assert.deepEqual(await third, { action: 'cancel' });
    assert.deepEqual(await Promise.all(responding), [false, false]);
    assert.equal(pickers.closed, 3);
  });

  test('the test hook answers instead: no picker opens; after dispose none does either', async () => {
    const pickers = new FakePickers();
    const { interactions, prompts } = setup(pickers);
    interactions.setInner(new ScriptedBroker());
    await interactions.requestPermission(permission('other'), live());
    interactions.setInner(undefined);
    prompts.dispose();
    void interactions.requestPermission(permission('other'), live());
    assert.deepEqual(pickers.shown, []);
    assert.equal(interactions.pending.length, 1, 'waits for a client, not answered by itself');
    assert.equal(interactions.cancel('unknown'), false);
  });
});
