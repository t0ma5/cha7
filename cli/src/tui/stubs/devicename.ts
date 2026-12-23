// Stands in for shared/src/devicename.ts in the terminal client: everything
// of the original, but the name this device gives itself is "cha7 TUI on
// Linux" (from Node's process.platform; never the host name, the user name
// or a path), not a browser's.

export * from '../../../../shared/src/devicename.ts';
import { cleanDeviceName } from '../../../../shared/src/devices.ts';

export function tuiDeviceName(platform: unknown): string {
  const os = platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'Mac' : platform === 'linux' ? 'Linux' : platform === 'android' ? 'Android' : '';
  return cleanDeviceName(os ? `cha7 TUI on ${os}` : 'cha7 TUI');
}
export function autoDeviceName(_hints?: unknown): string {
  return tuiDeviceName(process.platform);
}
