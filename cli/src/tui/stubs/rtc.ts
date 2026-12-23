// Stands in for web/src/lib/rtc.ts in the terminal client: everything of the
// original, but calls and direct connections are "not supported here", also
// on a Node that one day has WebRTC. The app's call code then leaves an
// incoming call alone: it does not ring, answer, decline or say "busy", so
// the person's other devices ring as if this one were not there.

export * from '../../../../web/src/lib/rtc.ts';
export const rtcSupported = (): boolean => false;
