import { execFile } from 'node:child_process';
import { errorMessage, type Logger } from '../util/logger';

/**
 * Voice dictation for the composer and the prompt editor (#89, #128). Webviews get no microphone (VS Code's
 * permissions policy) and VS Code's speech engine is not exposed to extensions, so the operating system's own
 * dictation does the work: it types into the focused text field, here the draft's input, which the webview focuses
 * before it asks for this. The mic button only starts it: macOS Dictation (Edit → Start Dictation, through System
 * Events, which needs VS Code to be allowed under Accessibility) or Windows voice typing (Win+H). Sunbeam never sees
 * audio. Linux has no built-in dictation.
 */

/** Why the OS dictation could not be started. */
export type DictationFailure =
  /** macOS: VS Code may not control System Events or use accessibility features. */
  | 'permission'
  /** macOS: no Start Dictation menu item (Dictation off, or a macOS language other than English). */
  | 'noMenuItem'
  /** Linux and others: no built-in dictation. */
  | 'unsupported'
  | 'failed';

/** Starts the OS dictation; resolves with the failure, if any (replaced in tests). */
export type DictationStarter = () => Promise<DictationFailure | undefined>;

/**
 * Clicks the frontmost app's Start Dictation menu item (AppKit adds it to the Edit menu), whatever the shortcut the
 * user has set. The macOS item is named in the system language; only English is matched.
 */
const MAC_SCRIPT = `
tell application "System Events"
  tell (first application process whose frontmost is true)
    repeat with m in menu bar items of menu bar 1
      try
        set found to (menu items of menu 1 of m whose name starts with "Start Dictation")
        if (count of found) > 0 then
          click item 1 of found
          return "started"
        end if
      end try
    end repeat
  end tell
end tell
return "noMenuItem"
`;

/** Presses Win+H (voice typing) for the focused window; PowerShell runs without a window of its own. */
const WINDOWS_SCRIPT = `
$sig = '[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);'
$k = Add-Type -MemberDefinition $sig -Name Keys -Namespace SunbeamDictation -PassThru
$k::keybd_event(0x5B, 0, 0, [UIntPtr]::Zero)
$k::keybd_event(0x48, 0, 0, [UIntPtr]::Zero)
$k::keybd_event(0x48, 0, 2, [UIntPtr]::Zero)
$k::keybd_event(0x5B, 0, 2, [UIntPtr]::Zero)
`;

function run(command: string, args: string[]): Promise<{ stdout: string; error?: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 15_000, windowsHide: true }, (err, stdout, stderr) => {
      resolve(err ? { stdout, error: `${errorMessage(err)} ${stderr}`.trim() } : { stdout });
    });
  });
}

/** macOS errors for "not allowed": assistive access (-1719, -25211) and Apple Events to System Events (-1743). */
export function macFailure(result: {
  stdout: string;
  error?: string;
}): DictationFailure | undefined {
  if (result.error)
    return /-1719|-25211|-1743|assistive access|not allowed|not authorized/i.test(result.error)
      ? 'permission'
      : 'failed';
  return result.stdout.trim() === 'started' ? undefined : 'noMenuItem';
}

/** The real starter for this machine's operating system. */
export function osStarter(log: Logger): DictationStarter {
  return async () => {
    if (process.platform === 'darwin') {
      const result = await run('osascript', ['-e', MAC_SCRIPT]);
      if (result.error) log.warn(`Start Dictation failed: ${result.error}`);
      return macFailure(result);
    }
    if (process.platform === 'win32') {
      const result = await run('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        WINDOWS_SCRIPT,
      ]);
      if (!result.error) return undefined;
      log.warn(`Starting voice typing failed: ${result.error}`);
      return 'failed';
    }
    return 'unsupported';
  };
}

const MAC_ACCESSIBILITY =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
const MAC_KEYBOARD = 'x-apple.systempreferences:com.apple.Keyboard-Settings.extension';

/** What to tell the user when the dictation could not be started, and the button that helps. */
export function failureMessage(
  failure: DictationFailure,
  platform: NodeJS.Platform = process.platform,
): { text: string; action?: { label: string; url: string } } {
  const manual =
    'Meanwhile, click into the prompt and press your Dictation shortcut (by default, press Fn or 🌐 twice), ' +
    'or use Edit → Start Dictation.';
  switch (failure) {
    case 'permission':
      return {
        text:
          'To start dictation from the mic button, allow Visual Studio Code under System Settings → Privacy & ' +
          `Security → Accessibility (and Automation → System Events if asked). ${manual}`,
        action: { label: 'Open Accessibility Settings', url: MAC_ACCESSIBILITY },
      };
    case 'noMenuItem':
      return {
        text:
          'Could not find Start Dictation. Turn on Dictation in System Settings → Keyboard; then press its ' +
          'shortcut in the prompt (on a macOS language other than English the mic button cannot start it).',
        action: { label: 'Open Keyboard Settings', url: MAC_KEYBOARD },
      };
    case 'unsupported':
      return {
        text:
          'Your operating system has no built-in dictation. A dictation tool that types into the focused field ' +
          'works in the prompt.',
      };
    case 'failed':
      return platform === 'win32'
        ? { text: 'Could not start voice typing. Click into the prompt and press Win+H.' }
        : { text: `Could not start dictation. ${manual}` };
  }
}
