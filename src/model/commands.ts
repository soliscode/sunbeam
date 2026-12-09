import { toText } from '../util/text';
import { getConfig, resolvedLabel } from './config';
import { type ConfigCategory, type SessionLive } from './types';

const CLEAR_COMMAND = /^\/clear(?:\s|$)/;

/** Whether a prompt is the agent's `/clear` command, which drops the conversation before it (#38, #41). */
export function isClearCommand(text: string): boolean {
  return CLEAR_COMMAND.test(text.trim());
}

/** Slash commands that change a setting the agent also exposes as a config option (#56). */
const SETTINGS_COMMANDS: Readonly<Record<string, Exclude<ConfigCategory, 'other'>>> = {
  model: 'model',
  effort: 'thought_level',
  mode: 'mode',
  fast: 'speed',
};

export interface SettingsCommand {
  /** Config option to set (may be the legacy-mode stand-in). */
  optionId: string;
  value: string | boolean;
  /** For the notice: option name and the chosen value's name. */
  optionName: string;
  valueName: string;
}

/**
 * A slash command that only changes a setting, as a config change (#56). Only `/<command> <value>` where the agent
 * advertises the command, exposes a config option of the matching category, and `<value>` names one of its
 * choices (by value or name, any case); a boolean option takes on/off/true/false. Anything else is undefined, so it
 * goes to the agent as a prompt.
 */
export function settingsCommand(session: SessionLive, text: string): SettingsCommand | undefined {
  const match = /^\/(\S+)\s+(.+)$/.exec(text.trim());
  if (!match) return undefined;
  const [, name = '', arg = ''] = match;
  const category = SETTINGS_COMMANDS[name.toLowerCase()];
  if (!category || !session.commands.some((c) => c.name.toLowerCase() === name.toLowerCase()))
    return undefined;
  const view = getConfig(session, category);
  if (!view) return undefined;
  const { option } = view;
  const wanted = arg.trim().toLowerCase();
  if (option.type === 'boolean') {
    const on = ['on', 'true'].includes(wanted);
    if (!on && !['off', 'false'].includes(wanted)) return undefined;
    return {
      optionId: option.id,
      value: on,
      optionName: option.name,
      valueName: on ? 'On' : 'Off',
    };
  }
  if (option.type !== 'select') return undefined;
  const choice =
    option.choices.find((c) => c.value.toLowerCase() === wanted) ??
    option.choices.find((c) => c.name.toLowerCase() === wanted);
  if (!choice) return undefined;
  return {
    optionId: option.id,
    value: choice.value,
    optionName: option.name,
    valueName: choice.name,
  };
}

/** A value a settings command takes, for argument completion in the composer (#80). */
interface SettingsChoice {
  /** What to type after the command; `settingsCommand` accepts it. */
  value: string;
  name: string;
  description?: string | undefined;
  current: boolean;
}

export interface SettingsCommandArgument {
  optionName: string;
  /** The value in use, as the Sessions panel shows it. */
  currentLabel: string;
  choices: SettingsChoice[];
}

/**
 * The values `/<name>` accepts when it is a settings command `settingsCommand` would apply (#56, #80): the select
 * choices of the matching config option, or on/off for a boolean one. Undefined for any other command.
 */
export function settingsCommandArgument(
  session: SessionLive,
  name: string,
): SettingsCommandArgument | undefined {
  const category = SETTINGS_COMMANDS[name.toLowerCase()];
  if (!category || !session.commands.some((c) => c.name.toLowerCase() === name.toLowerCase()))
    return undefined;
  const view = getConfig(session, category);
  if (!view) return undefined;
  const { option } = view;
  let choices: SettingsChoice[];
  if (option.type === 'boolean')
    choices = [
      { value: 'on', name: 'On', current: option.currentValue === true },
      { value: 'off', name: 'Off', current: option.currentValue !== true },
    ];
  else if (option.type === 'select') {
    const current = toText(option.currentValue);
    choices = option.choices.map((c) => ({
      value: c.value,
      name: c.groupName && option.grouped ? `${c.name} (${c.groupName})` : c.name,
      description: c.description,
      current: c.value === current,
    }));
  } else return undefined;
  return { optionName: option.name, currentLabel: resolvedLabel(view), choices };
}
