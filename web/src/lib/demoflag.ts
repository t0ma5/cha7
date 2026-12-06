// Is this the demo at /demo? demo/main.ts marks the page before the app
// mounts. There WebRTC is switched off on purpose (demo/lockdown.ts), so
// calls and P2P chats only look the part: their buttons and screens are
// there, nothing connects.

export const inDemo = (): boolean => typeof document !== 'undefined' && !!document.documentElement.dataset.demo;
