// The one running voice recording of the chats (not the P2P chat's, which has
// its own). It lives here, not in the chat's view, so it goes on when its chat
// is left: the microphone stays open until the recording is sent, deleted,
// stopped, or ended by something else (the time or size limit, the browser
// taking the microphone away, a call starting, the chat or the account going
// away). `voiceRec` tells every screen that it runs and for which chat, so the
// open microphone is never hidden. While it runs, an automatic update reload
// waits (lib/update.svelte.ts).

import { VoiceRecorder, waveOf } from './recorder.ts';
import { holdReload } from './update.svelte.ts';
import { keepVoiceDraft } from './voicedraft.ts';

export interface VoiceOut {
  data: Blob;
  mime: string;
  dur: number;
}

/** Why a recording ended by itself: the time or size limit, the microphone taken away, a call that needs the microphone. */
export type VoiceEnd = 'auto' | 'interrupted' | 'call';

/**
 * `pub`: the chat the recording belongs to (set from the moment the browser is
 * asked for the microphone). `live`: it is recording, the microphone is open.
 */
export const voiceRec = $state<{ pub: string | null; live: boolean; seconds: number }>({ pub: null, live: false, seconds: 0 });

let rec: VoiceRecorder | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let release: (() => void) | null = null;
/** The open view of a chat: it decides what happens to its recording when that ends by itself. */
let watcher: { pub: string; onEnd: (why: VoiceEnd, out: Promise<VoiceOut | null>) => void } | null = null;

function clear(): void {
  rec = null;
  if (timer) clearInterval(timer);
  timer = null;
  voiceRec.pub = null;
  voiceRec.live = false;
  voiceRec.seconds = 0;
  release?.();
  release = null;
}

/**
 * Starts recording for the chat `pub`. false: nothing started (one runs
 * already, or it was cancelled while the browser was still asking). Throws
 * with a reason the user can read (no microphone, blocked).
 */
export async function startVoiceRec(pub: string, maxBytes: number): Promise<boolean> {
  // One at a time, in all chats.
  if (rec) return false;
  const r = new VoiceRecorder(maxBytes);
  rec = r;
  voiceRec.pub = pub;
  release = holdReload('recording');
  r.onAutoStop = () => {
    if (rec === r) void end('auto');
  };
  r.onInterrupted = () => {
    if (rec === r) void end('interrupted');
  };
  try {
    if (!(await r.start())) {
      if (rec === r) clear();
      return false;
    }
  } catch (e) {
    if (rec === r) clear();
    throw e;
  }
  if (rec !== r) {
    r.cancel(); // let go of while the browser was asking: the microphone must not stay open
    return false;
  }
  voiceRec.live = true;
  timer = setInterval(() => (voiceRec.seconds = r.seconds), 250);
  return true;
}

/** Stops the recording and hands it over (null: nothing was recorded). The microphone goes off. */
export function takeVoiceRec(): Promise<VoiceOut | null> {
  const r = rec;
  if (!r) return Promise.resolve(null);
  const live = voiceRec.live;
  clear();
  r.onAutoStop = r.onInterrupted = null;
  if (!live) {
    r.cancel(); // still waiting for the microphone
    return Promise.resolve(null);
  }
  return r.stop();
}

/** Throws the recording away. The microphone goes off. */
export function cancelVoiceRec(): void {
  const r = rec;
  if (!r) return;
  clear();
  r.cancel();
}

/**
 * The recording ended by itself. Its chat is open: that view decides (send it,
 * or show it in the player). Else nothing is sent: it becomes that chat's
 * voice draft (lib/voicedraft.ts), in the player when the chat is opened.
 * Resolves when the recorder has stopped.
 */
function end(why: VoiceEnd): Promise<void> {
  const pub = voiceRec.pub;
  if (!rec || !pub) return Promise.resolve();
  const out = takeVoiceRec();
  const w = watcher;
  if (w && w.pub === pub) w.onEnd(why, out);
  else {
    keepVoiceDraft(
      pub,
      out.then(async (o) => {
        if (!o || o.dur < 1) return null;
        const wave = await waveOf(o.data);
        return { ...o, ...(wave ? { wave } : {}) };
      }),
    );
  }
  return out.then(
    () => {},
    () => {},
  );
}

/** How long a call waits for the recorder to let go of the microphone. */
const PARK_WAIT_MS = 1000;

/**
 * A call needs the microphone: a running recording stops and is kept (in the
 * player of its chat, nothing is sent). Resolves when the microphone is free,
 * or after a moment at the latest.
 */
export function parkVoiceRec(): Promise<void> {
  if (!rec) return Promise.resolve();
  return Promise.race([end('call'), new Promise<void>((resolve) => setTimeout(resolve, PARK_WAIT_MS))]);
}

/**
 * The view of the chat `pub` is open: it is told when that chat's recording
 * ends by itself. Returns the function that ends this (the view closed).
 */
export function watchVoiceRec(pub: string, onEnd: (why: VoiceEnd, out: Promise<VoiceOut | null>) => void): () => void {
  const w = { pub, onEnd };
  watcher = w;
  return () => {
    if (watcher === w) watcher = null;
  };
}
