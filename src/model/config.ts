import { toText } from '../util/text';
import { type ConfigCategory, type ConfigOption, type SessionNode } from './types';

/** Synthetic option ID used when legacy session modes stand in for a `mode` config option. */
export const LEGACY_MODE_OPTION_ID = '__legacy_mode';

export interface ConfigView {
  option: ConfigOption;
  currentLabel: string;
  /** True when the option is backed by legacy `modes` (`session/set_mode`). */
  legacyMode: boolean;
}

/** Display label of an option's current value: select choice name (flat or grouped), On/Off for booleans. */
export function currentLabel(option: ConfigOption): string {
  if (option.type === 'boolean') return option.currentValue === true ? 'On' : 'Off';
  const value = option.currentValue;
  const choice = option.choices.find((c) => c.value === toText(value));
  if (choice)
    return choice.groupName && option.grouped
      ? `${choice.name} (${choice.groupName})`
      : choice.name;
  return value === undefined || value === null ? '—' : toText(value);
}

function legacyModeOption(node: SessionNode): ConfigOption | undefined {
  if (!node.modes) return undefined;
  return {
    id: LEGACY_MODE_OPTION_ID,
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: node.modes.current,
    choices: node.modes.available.map((m) => ({
      value: m.id,
      name: m.name,
      description: m.description,
    })),
    grouped: false,
  };
}

/**
 * The option shown in the row for a category (`mode`, `model`, `model_config`, `speed`, `thought_level`).
 * Legacy modes populate "Mode" when the agent has no `mode` config option. Undefined = not exposed.
 */
export function getConfig(
  node: SessionNode,
  category: Exclude<ConfigCategory, 'other'>,
): ConfigView | undefined {
  const option = node.configOptions.find((o) => o.category === category);
  if (option) return { option, currentLabel: currentLabel(option), legacyMode: false };
  if (category === 'mode') {
    const legacy = legacyModeOption(node);
    if (legacy) return { option: legacy, currentLabel: currentLabel(legacy), legacyMode: true };
  }
  return undefined;
}

/** Every `other`-category option (incl. unknown categories, #10) for the "Other settings" node. */
export function getOtherConfig(node: SessionNode): ConfigView[] {
  return node.configOptions
    .filter((o) => o.category === 'other')
    .map((option) => ({ option, currentLabel: currentLabel(option), legacyMode: false }));
}

/** Model display (overview §3.6): current value of the `model`-category option. */
export function modelLabel(node: SessionNode): string | undefined {
  return getConfig(node, 'model')?.currentLabel;
}
