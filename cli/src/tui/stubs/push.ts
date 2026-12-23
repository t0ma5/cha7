// Stands in for web/src/lib/push.ts in the terminal client: a terminal has no
// push service, and never asks the server to push to it.

export interface PushSub {
  endpoint: string;
  p256dh: string;
  auth: string;
}
export const pushSupported = (): boolean => false;
export const pushWanted = async (): Promise<boolean> => false;
export const setPushWanted = async (_on: boolean): Promise<void> => {};
export async function subscribePush(_vapid: string): Promise<PushSub> {
  throw new Error('No push in a terminal.');
}
export async function unsubscribePush(): Promise<void> {}
