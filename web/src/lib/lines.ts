// Line icons for the Minimal theme (Settings › General › Theme): drawn for
// cha7, as Font Awesome Free has no outline of most of these. 24 x 24, only
// lines, 1.5 wide, square corners where the thing is a box. Icon.svelte puts
// one beside the Font Awesome icon of the same name; minimal.css shows it in
// icon buttons (elsewhere, inside text and menus, the small solid ones stay).
// A name that is not here keeps its solid icon everywhere.

import type { IconName } from './fa.ts';

const LENS = 'M10.5 4a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13M15.2 15.2L20.5 20.5';
const MIC = 'M9 6.5a3 3 0 0 1 6 0v4a3 3 0 0 1-6 0zM5.5 10.5a6.5 6.5 0 0 0 13 0M12 17v3.5M8.5 20.5h7';
const PHONE = 'M5 4h4l2 5l-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2';
const VIDEO = 'M3.5 6.5h12v11h-12zM15.5 11l5-3.5v9l-5-3.5';
const SLASH = 'M4 3.5l16.5 17';
const PLUS = 'M12 5v14M5 12h14';

export const LINES: Partial<Record<IconName, string>> = {
  // Pages and bars
  back: 'M19 12H5M11 6l-6 6l6 6',
  close: 'M6 6l12 12M18 6L6 18',
  more: 'M12 5h.01M12 12h.01M12 19h.01',
  search: LENS,
  image: 'M3.5 4.5h17v15h-17zM3.5 16l5-5l4.5 4.5l2.5-2.5l5 5M15.5 8.5h.01',
  p2p: 'M4 8.5h16l-4-4M20 15.5H4l4 4',
  phone: PHONE,
  calendar: 'M4 5.5h16v15H4zM4 10.5h16M8.5 3v4.5M15.5 3v4.5',
  lock: 'M5.5 10.5h13v10h-13zM8.5 10.5v-3a3.5 3.5 0 0 1 7 0v3',
  'add-user': 'M9.5 4a3.75 3.75 0 1 0 0 7.5a3.75 3.75 0 1 0 0-7.5M3 20.5v-1A4.5 4.5 0 0 1 7.5 15h4a4.5 4.5 0 0 1 4.5 4.5v1M19 8v6M16 11h6',
  gear: 'M4 7.5h9M17 7.5h3M15 5.5v4M4 16.5h3M11 16.5h9M9 14.5v4',
  chats: 'M3.5 4h12v9.5H9l-3 3v-3H3.5zM18 8.5h2.5V18H18v3l-3-3h-4.5',
  cards: 'M4 4.5h16v6H4zM4 13.5h16v6H4z',
  archive: 'M3.5 4.5h17v4h-17zM5 8.5v11h14v-11M9.5 12.5h5',
  bell: 'M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15zM10 20.5h4M12 5V3.5',
  // Writing and messages
  attach: PLUS,
  plus: PLUS,
  send: 'M20.5 3.5l-17 7l7 3l3 7zM10.5 13.5l10-10',
  mic: MIC,
  'mic-off': `${MIC}${SLASH}`,
  photos: 'M7.5 3.5h13v13h-13zM16.5 16.5v4h-13v-13h4M7.5 13.5l4-4l7 7',
  eye: 'M2.5 12C5 7.5 8.5 5.5 12 5.5s7 2 9.5 6.5c-2.5 4.5-6 6.5-9.5 6.5S5 16.5 2.5 12M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6',
  check: 'M5 12.5l4.5 4.5L19 7',
  edit: 'M5 19l.8-3.6L16 5.2L18.8 8L8.6 18.2zM14 7.2l2.8 2.8',
  copy: 'M8.5 8.5h12v12h-12zM5.5 15.5h-2v-12h12v2',
  forward: 'M14.5 5.5L20.5 11.5l-6 6M20.5 11.5H11a7 7 0 0 0-7 7',
  pin: 'M8 4h8l-1.5 6l3 4h-11l3-4zM12 14v6',
  trash: 'M5 7h14M9.5 7V4.5h5V7M7 7l.8 12.5h8.4L17 7M10.5 10.5V16M13.5 10.5V16',
  undo: 'M5 9.5h9a5 5 0 0 1 0 10H8M8.5 6L5 9.5L8.5 13',
  up: 'M12 19V5M6 11l6-6l6 6',
  down: 'M12 5v14M6 13l6 6l6-6',
  // Playing and looking
  play: 'M8 5.5l10.5 6.5L8 18.5z',
  pause: 'M8.5 6v12M15.5 6v12',
  stop: 'M6.5 6.5h11v11h-11z',
  left: 'M14.5 5.5L8 12l6.5 6.5',
  right: 'M9.5 5.5L16 12l-6.5 6.5',
  'zoom-in': `${LENS}M7.5 10.5h6M10.5 7.5v6`,
  'zoom-out': `${LENS}M7.5 10.5h6`,
  expand: 'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5',
  compress: 'M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5',
  download: 'M12 4v11M7 10.5l5 5l5-5M4.5 19.5h15',
  // Calls
  'phone-off': `${PHONE}M20.5 3.5L3.5 20.5`,
  video: VIDEO,
  'video-off': `${VIDEO}${SLASH}`,
  speaker: 'M4 9.5h4L13 5v14l-5-4.5H4zM16 9a4.5 4.5 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11',
  screen: 'M3.5 4.5h17V16h-17zM12 16v4M8 20h8',
  light: 'M9.5 17.5c0-2.5-3.5-4-3.5-7.5a6 6 0 0 1 12 0c0 3.5-3.5 5-3.5 7.5zM10 20.5h4',
  sliders: 'M8 4v5M8 13v7M6 11h4M16 4v9M16 17v3M14 15h4',
  retry: 'M19.5 12a7.5 7.5 0 1 1-2.2-5.3L19.5 9M19.5 4v5h-5',
  // The note's format bar
  bold: 'M7 4.5h5.5a3.75 3.75 0 0 1 0 7.5H7zM7 12h6.5a3.75 3.75 0 0 1 0 7.5H7z',
  italic: 'M10 4.5h7M7 19.5h7M14 4.5l-4 15',
  strike: 'M4 12h16M16.5 8c-.4-2.2-2.2-3.5-4.5-3.5S7.5 5.8 7.5 8c0 1.7 1.2 2.8 3 4M7.5 16c.4 2.2 2.2 3.5 4.5 3.5s4.5-1.3 4.5-3.5c0-1.7-.8-2.9-2-4',
  code: 'M8.5 6.5L3 12l5.5 5.5M15.5 6.5L21 12l-5.5 5.5',
  heading: 'M6 4.5v15M18 4.5v15M6 12h12',
  bullets: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  tag: 'M9.5 4l-2 16M16.5 4l-2 16M4.5 9H20M4 15h15.5',
  tasks: 'M4 4.5h5v5H4zM4 14.5h5v5H4zM12.5 7h8M12.5 17h8',
};
