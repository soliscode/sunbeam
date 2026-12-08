import {
  BACK,
  type Back,
  type Prompter,
  type StepInputOptions,
  type StepOptions,
} from '../../src/views/Prompter';
import { type PickItem } from '../../src/views/sessionPresentation';

/** The active item of a step: the `picked` one, else the first that is not a separator. */
export function activeItem(items: PickItem[]): PickItem | undefined {
  return items.find((i) => i.picked && !i.separator) ?? items.find((i) => !i.separator);
}

/** A recorded multi-step prompt. */
export interface StepRecord {
  title: string;
  step: number;
  totalSteps: number;
  items?: PickItem[] | undefined;
  input?: StepInputOptions | undefined;
}

/**
 * Answers prompts from a script and records what it was shown. Multi-step prompts accept the defaults
 * (the active item, the proposed value) unless `stepPickWith` / `stepInputWith` say otherwise.
 */
export class ScriptedPrompter implements Prompter {
  readonly picks: PickItem[][] = [];
  readonly steps: StepRecord[] = [];
  readonly choices: { message: string; detail: string; actions: string[] }[] = [];
  readonly confirms: { message: string; detail: string }[] = [];
  pickWith: (items: PickItem[]) => PickItem | undefined = () => undefined;
  inputValue: string | undefined;
  confirmAnswer = true;
  chooseWith: (message: string, actions: string[]) => string | undefined = (_m, actions) =>
    actions[0];
  pickManyWith: (items: PickItem[]) => PickItem[] | undefined = (items) =>
    items.filter((i) => i.picked && !i.separator);
  stepPickWith: (items: PickItem[], options: StepOptions) => PickItem | Back | undefined = (
    items,
  ) => activeItem(items);
  stepInputWith: (options: StepInputOptions) => string | Back | undefined = (options) =>
    options.value ?? '';
  browseValue: string | undefined;

  reset(): void {
    this.picks.length = 0;
    this.steps.length = 0;
    this.choices.length = 0;
    this.confirms.length = 0;
    this.pickWith = () => undefined;
    this.chooseWith = (_m, actions) => actions[0];
    this.pickManyWith = (items) => items.filter((i) => i.picked && !i.separator);
    this.stepPickWith = (items) => activeItem(items);
    this.stepInputWith = (options) => options.value ?? '';
    this.confirmAnswer = true;
    this.inputValue = undefined;
    this.browseValue = undefined;
  }

  pick(items: PickItem[]): Promise<PickItem | undefined> {
    this.picks.push(items);
    return Promise.resolve(this.pickWith(items));
  }
  input(): Promise<string | undefined> {
    return Promise.resolve(this.inputValue);
  }
  confirm(message: string, detail: string): Promise<boolean> {
    this.confirms.push({ message, detail });
    return Promise.resolve(this.confirmAnswer);
  }
  choose(message: string, detail: string, actions: string[]): Promise<string | undefined> {
    this.choices.push({ message, detail, actions });
    return Promise.resolve(this.chooseWith(message, actions));
  }
  pickMany(items: PickItem[]): Promise<PickItem[] | undefined> {
    this.picks.push(items);
    return Promise.resolve(this.pickManyWith(items));
  }
  stepPick(items: PickItem[], options: StepOptions): Promise<PickItem | Back | undefined> {
    this.steps.push({ ...options, items });
    const answer = this.stepPickWith(items, options);
    return Promise.resolve(answer === BACK && options.step === 1 ? undefined : answer);
  }
  stepInput(options: StepInputOptions): Promise<string | Back | undefined> {
    this.steps.push({ ...options, input: options });
    return Promise.resolve(this.stepInputWith(options));
  }
  browseFolder(): Promise<string | undefined> {
    return Promise.resolve(this.browseValue);
  }
}
