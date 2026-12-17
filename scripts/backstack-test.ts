// Unit test for web/src/lib/backstack.ts (the phone's back gesture over a chat)
// with a made-up browser history: entries, and popstate fired a moment later,
// as browsers do. Home's part (one step for the chat) is played here too.
// Run: node scripts/backstack-test.ts

let failures = 0;
const check = (name: string, ok: boolean, got = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !got ? '' : `  (${got})`}`);
  if (!ok) failures++;
};

// ---- the made-up history ----
const entries: string[] = ['list'];
let at = 0;
let onPop: () => void = () => {};
const queue: number[] = [];
const fakeHistory = {
  pushState(state: { cha7: string }) {
    entries.length = at + 1;
    entries.push(state.cha7);
    at++;
  },
  back() {
    this.go(-1);
  },
  go(n: number) {
    queue.push(n);
  },
  get state() {
    return entries[at];
  },
};
(globalThis as unknown as { history: unknown }).history = fakeHistory;
/** The browser runs the queued moves, one popstate each. */
function settle() {
  while (queue.length) {
    const n = queue.shift()!;
    at = Math.max(0, at + n);
    onPop();
  }
}

const { openLayer, popLayer, dropLayers, leaveLayers } = await import('../web/src/lib/backstack.ts');

// ---- Home, as in Home.svelte ----
let view: 'list' | 'chat' | 'me' = 'list';
let inHistory = false;
let ownBack = false;
let layersToo = 0;
function homeEffect() {
  const inner = view !== 'list';
  if (inner && !inHistory) {
    fakeHistory.pushState({ cha7: 'inner' });
    inHistory = true;
  } else if (!inner && inHistory) {
    inHistory = false;
    ownBack = true;
    const steps = 1 + layersToo;
    layersToo = 0;
    fakeHistory.go(-steps);
  }
}
function homeBack() {
  layersToo += dropLayers();
  view = 'list';
  homeEffect();
}
function homeShow(v: 'list' | 'chat' | 'me') {
  const n = dropLayers();
  if (v === 'list') layersToo += n;
  else leaveLayers(n);
  view = v;
  homeEffect();
}
onPop = () => {
  if (popLayer()) return;
  if (ownBack) {
    ownBack = false;
    if (view !== 'list') {
      fakeHistory.pushState({ cha7: 'inner' });
      inHistory = true;
    }
    return;
  }
  if (!inHistory) return;
  inHistory = false;
  if (view !== 'list') homeBack();
};

// ---- a page over the chat, as ChatView does it ----
let photo = false;
let release: (() => void) | null = null;
function openPhoto() {
  photo = true;
  release = openLayer(() => closePhoto());
}
function closePhoto() {
  photo = false;
  const r = release;
  release = null;
  r?.();
}

function openChat() {
  view = 'chat';
  homeEffect();
}
const where = () => `${view}${photo ? '+photo' : ''} @${entries[at]} (${at})`;

// 1. back closes the photo, the chat stays; the next back leaves the chat.
openChat();
openPhoto();
settle();
check('a photo over the chat is one more step', entries[at] === 'layer' && at === 2, where());
at--;
onPop(); // the phone's back
settle();
check('back closes the photo, the chat stays open', !photo && view === 'chat' && entries[at] === 'inner', where());
at--;
onPop();
settle();
check('the next back leaves the chat', view === 'list' && at === 0, where());

// 2. the photo's own X takes its step back; then back leaves the chat.
openChat();
openPhoto();
settle();
closePhoto();
settle();
check('closing the photo with its X takes its step back, chat open', view === 'chat' && entries[at] === 'inner' && at === 1, where());
at--;
onPop();
settle();
check('then back leaves the chat at once', view === 'list' && at === 0, where());

// 3. the chat's own back button while a photo is open: one move back to the list, nothing left above it.
openChat();
openPhoto();
settle();
homeBack();
closePhoto(); // the chat view goes away: its release finds nothing to do
settle();
check('the app\'s back button with a photo open: straight to the list, no step left', view === 'list' && at === 0 && !photo, where());

// 4. Settings opens over a chat with a photo open: the photo's step goes, Settings keeps the chat's.
openChat();
openPhoto();
settle();
homeShow('me');
closePhoto();
settle();
check('another screen over the chat: the photo step goes, one step stays', view === 'me' && entries[at] === 'inner' && at === 1, where());
at--;
onPop();
settle();
check('back from it: the list', view === 'list' && at === 0, where());

// 5. two pages (gallery, then a photo from it): back closes them one by one.
openChat();
let galleryOpen = true;
let gRelease: (() => void) | null = openLayer(() => {
  galleryOpen = false;
  const r = gRelease;
  gRelease = null;
  r?.();
});
openPhoto();
settle();
at--;
onPop();
settle();
check('first back closes the photo, the gallery stays', !photo && galleryOpen && view === 'chat', where());
at--;
onPop();
settle();
check('second back closes the gallery, the chat stays', !galleryOpen && view === 'chat' && entries[at] === 'inner', where());

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll back gesture checks passed.');
process.exit(failures ? 1 : 0);
