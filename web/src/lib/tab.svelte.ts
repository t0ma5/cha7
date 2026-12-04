// One tab (or window) of the app at a time. Two of them on one device (the
// installed app's window and a browser tab, say) would both hold the inbox's
// socket under the same device id: each message is stored by whichever tab is
// first and dropped as a duplicate by the other, which then never shows it,
// and what a tab keeps in memory (unread counts, last lines) is written back
// over the other's newer rows.
//
// So the app runs in the tab that holds a Web Lock. Any other tab shows "cha7
// is open in another tab" with "Use here", which takes the lock away from the
// first one: that tab then stops (socket closed, call ended) and shows the
// same notice. A tab that shows the notice looks again each time it comes to
// the front: if the other one was closed meanwhile, it is the app. (It does
// not queue for the lock: reloading the app's tab would then hand the app to
// a tab in the background.) No Web Locks (the demo, where they are removed):
// this tab is the app, as before.

const NAME = 'cha7-tab';
/** How long after a first "no" at start the lock is asked for once more. */
const AGAIN_MS = 300;

/** `mine`: this tab is the app. null: not known yet (asked, no answer so far). */
export const tab = $state<{ mine: boolean | null }>({ mine: null });

const locks = (): LockManager | undefined => (typeof navigator === 'undefined' ? undefined : navigator.locks);

/** The lock is kept for as long as this never ends: until the tab closes, or another tab takes it. */
const forever = () => new Promise<void>(() => {});

let asked = false;
/** Counts every time this tab got the lock: losing an older hold (taken from myself) changes nothing. */
let turn = 0;
/** A question is out: one at a time. */
let asking = false;

/**
 * Asks for the lock. `steal`: take it from the tab that has it ("Use here");
 * otherwise only if no tab has it. The answer comes in `tab.mine`.
 * `again`: a "no" is asked once more a moment later before it counts (see
 * `claimTab`); until then the answer stays open.
 */
function ask(steal: boolean, again = false): void {
  const l = locks();
  if (!l) return void (tab.mine = true);
  if (asking && !steal) return;
  asking = true;
  /** This hold's number, once the lock is mine. */
  let t = 0;
  let answered = false;
  l.request(NAME, steal ? { steal: true } : { ifAvailable: true }, (lock) => {
    answered = true;
    asking = false;
    if (!lock && again) return void setTimeout(() => ask(false), AGAIN_MS);
    if (!lock) return void (tab.mine = false); // another tab has it
    tab.mine = true;
    t = ++turn;
    return forever();
  })
    .catch(() => {}) // taken away by another tab's "Use here"
    .then(() => {
      asking = false;
      // The lock of this hold is gone: this tab stops being the app.
      if (t) {
        if (t === turn) tab.mine = false;
        return;
      }
      // The browser refused the question itself (storage blocked): as without Web Locks.
      if (!answered) tab.mine = true;
    });
}

/** Called once there is an account: is this tab the app? */
export function claimTab(): void {
  if (asked) return;
  asked = true;
  // Right after a reload the page that was here before may not have let go of
  // the lock yet: a "no" now is asked once more before the notice shows.
  ask(false, true);
  // Showing the notice and back in front: the other tab may be closed by now.
  const look = () => {
    if (tab.mine === false && !document.hidden) ask(false);
  };
  document.addEventListener('visibilitychange', look);
  window.addEventListener('focus', look);
}

/** "Use here": takes the lock from the tab that has it. That tab sees it go and shows the notice. */
export function takeTab(): void {
  ask(true);
}
