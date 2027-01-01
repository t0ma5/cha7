// The app's icons, drawn for cha7. 24 x 24, only lines, square corners where
// the thing is a box. Icon.svelte draws them; how thick the lines are and how
// their corners meet is the theme's choice (app.css, minimal.css).
//
// A new icon: a path of lines that stays inside 3 to 21, with the same weight
// as its neighbours (look at it at 22 px and at 14 px).

const LENS = 'M10.5 4a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13M15.2 15.2L20.5 20.5';
const MIC = 'M9 6.5a3 3 0 0 1 6 0v4a3 3 0 0 1-6 0zM5.5 10.5a6.5 6.5 0 0 0 13 0M12 17v3.5M8.5 20.5h7';
const PHONE = 'M5 4h4l2 5l-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2';
const VIDEO = 'M3.5 6.5h12v11h-12zM15.5 11l5-3.5v9l-5-3.5';
const BELL = 'M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15zM10 20.5h4M12 5V3.5';
const EYE = 'M2.5 12C5 7.5 8.5 5.5 12 5.5s7 2 9.5 6.5c-2.5 4.5-6 6.5-9.5 6.5S5 16.5 2.5 12M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6';
const STAR = 'M12 4l2.4 5.1l5.6.7l-4.1 3.8l1.1 5.5l-5-2.8l-5 2.8l1.1-5.5L4 9.8l5.6-.7z';
const BOX = 'M4.5 4.5h15v15h-15z';
const RING = 'M12 4a8 8 0 1 0 0 16a8 8 0 1 0 0-16';
const PERSON = 'M9.5 4a3.75 3.75 0 1 0 0 7.5a3.75 3.75 0 1 0 0-7.5M3 20.5v-1A4.5 4.5 0 0 1 7.5 15h4a4.5 4.5 0 0 1 4.5 4.5v1';
const SLASH = 'M4 3.5l16.5 17';
const PLUS = 'M12 5v14M5 12h14';

export const ICONS = {
  // Pages and bars
  back: 'M19 12H5M11 6l-6 6l6 6',
  close: 'M6 6l12 12M18 6L6 18',
  more: 'M12 5h.01M12 12h.01M12 19h.01',
  search: LENS,
  info: `${RING}M12 11.5v4.5M12 8.25h.01`,
  image: 'M3.5 4.5h17v15h-17zM3.5 16l5-5l4.5 4.5l2.5-2.5l5 5M15.5 8.5h.01',
  p2p: 'M4 8.5h16l-4-4M20 15.5H4l4 4',
  phone: PHONE,
  calendar: 'M4 5.5h16v15H4zM4 10.5h16M8.5 3v4.5M15.5 3v4.5',
  lock: 'M5.5 10.5h13v10h-13zM8.5 10.5v-3a3.5 3.5 0 0 1 7 0v3',
  'add-user': `${PERSON}M19 8v6M16 11h6`,
  gear: 'M4 7.5h9M17 7.5h3M15 5.5v4M4 16.5h3M11 16.5h9M9 14.5v4',
  chats: 'M3.5 4h12v9.5H9l-3 3v-3H3.5zM18 8.5h2.5V18H18v3l-3-3h-4.5',
  cards: 'M4 4.5h16v6H4zM4 13.5h16v6H4z',
  archive: 'M3.5 4.5h17v4h-17zM5 8.5v11h14v-11M9.5 12.5h5',
  bell: BELL,
  // Writing and messages
  attach: PLUS,
  plus: PLUS,
  send: 'M20.5 3.5l-17 7l7 3l3 7zM10.5 13.5l10-10',
  mic: MIC,
  'mic-off': `${MIC}${SLASH}`,
  photos: 'M7.5 3.5h13v13h-13zM16.5 16.5v4h-13v-13h4M7.5 13.5l4-4l7 7',
  eye: EYE,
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
  // People and chats
  user: 'M12 4a4 4 0 1 0 0 8a4 4 0 1 0 0-8M4.5 20.5v-1A4.5 4.5 0 0 1 9 15h6a4.5 4.5 0 0 1 4.5 4.5v1',
  'user-xmark': `${PERSON}M17 9l4 4M21 9l-4 4`,
  group: 'M9 4.5a3.5 3.5 0 1 0 0 7a3.5 3.5 0 1 0 0-7M2.5 19.5v-1A4.5 4.5 0 0 1 7 14h4a4.5 4.5 0 0 1 4.5 4.5v1M15.5 4.7a3.5 3.5 0 0 1 0 6.6M18 14.3a4.5 4.5 0 0 1 3.5 4.2v1',
  contact: 'M3.5 5.5h17v13h-17zM9 8.5a2 2 0 1 0 0 4a2 2 0 1 0 0-4M6 15.8a3 3 0 0 1 6 0M14.5 10H18M14.5 13.5H18',
  incognito: 'M3 11.5h18M6.5 11.5L8 4.5L12 6l4-1.5l1.5 7M7 14.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5M17 14.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5M9.5 17a2.5 2.5 0 0 1 5 0',
  verified: `${RING}M8 12.3l2.8 2.8L16 9.5`,
  crown: 'M4 18.5L3 7.5l5 4L12 5l4 6.5l5-4l-1 11z',
  at: 'M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8M16 8v5a2.5 2.5 0 0 0 5 0v-1a9 9 0 1 0-4 7.5',
  mute: `${BELL}${SLASH}`,
  ban: `${RING}M6.3 6.3l11.4 11.4`,
  leave: 'M13.5 4.5h-9v15h9M10 12h10.5M16.5 8l4 4l-4 4',
  unread: 'M3.5 5.5h17v13h-17zM3.5 6.5l8.5 7l8.5-7',
  read: 'M3.5 9.5L12 4l8.5 5.5v10h-17zM3.5 10l8.5 6l8.5-6',
  // On a message
  'check-double': 'M2.5 12.5l4 4L15 7.5M11.5 16l.5.5L21 7.5',
  clock: `${RING}M12 7.5V12l3 2`,
  timer: 'M12 6a7.5 7.5 0 1 0 0 15a7.5 7.5 0 1 0 0-15M12 9.5v4M9.5 3h5M12 3v3',
  warn: 'M12 4L3 19.5h18zM12 10v4.5M12 17h.01',
  reply: 'M9.5 5.5l-6 6l6 6M3.5 11.5H13a7 7 0 0 1 7 7',
  star: STAR,
  'star-off': STAR,
  'eye-slash': `${EYE}${SLASH}`,
  location: 'M12 21c4-4.5 6.5-7.5 6.5-11a6.5 6.5 0 0 0-13 0c0 3.5 2.5 6.5 6.5 11M12 7.75a2.25 2.25 0 1 0 0 4.5a2.25 2.25 0 1 0 0-4.5',
  // Files and notes
  file: 'M6 3.5h8L18.5 8v12.5H6zM14 3.5V8h4.5',
  import: 'M6 10V3.5h8L18.5 8v12.5H6V18M14 3.5V8h4.5M2.5 14h9M8.5 11l3 3l-3 3',
  export: 'M18.5 9.5V8L14 3.5H6v17h12.5V18M14 3.5V8h4.5M11 14h10.5M18.5 11l3 3l-3 3',
  folder: 'M3.5 5h6l2 2.5h9V19h-17z',
  music: 'M9 17.5V5l10-2v12.5M6.5 15a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5M16.5 13a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5',
  note: 'M4.5 4.5h15v10l-5 5h-10zM14.5 19.5v-5h5',
  'box-open': BOX,
  'box-done': `${BOX}M8 12.3l2.8 2.8L16 9`,
  broom: 'M20 4l-7.2 7.2M9.5 9.5l5 5L12 20.5L3.5 12zM6.5 15l2-2M9.3 17.8l2-2',
  crop: 'M7.5 3.5v13h13M3.5 7.5h13v13',
  'hide-box': BOX,
  pixelate: 'M4 4h16v16H4zM4 9.3h16M4 14.7h16M9.3 4v16M14.7 4v16',
  // Settings and the start page
  key: 'M8 11.5a4 4 0 1 0 0 8a4 4 0 1 0 0-8M10.8 12.7L20 3.5M16 7.5l3 3',
  fingerprint: 'M7 4.8a9.5 9.5 0 0 1 10 0M5.5 16.5V12A6.5 6.5 0 0 1 17 7.8M18.5 11.5V15M8.5 18.5V12a3.5 3.5 0 0 1 7 0v3.5M12 12v5.5M15.3 18.5L15 20',
  shield: 'M12 3.5L19.5 6v5.5c0 4.5-3 7.5-7.5 9c-4.5-1.5-7.5-4.5-7.5-9V6zM12 3.5v17',
  device: 'M7 3.5h10v17H7zM11 17.5h2',
  link: 'M9 15l6-6M11 6l.5-.5a5 5 0 0 1 7 7L18 13M13 18l-.5.5a5 5 0 0 1-7-7L6 11',
  qr: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h3v3h-3zM20 14v3M17 20h3M14 20h.01',
  storage: 'M5.5 5.5h13l2 8v5h-17v-5zM3.5 13.5h17M17 16h.01M14 16h.01',
  'text-size': 'M3.5 7V5h10v2M8.5 5v14M6.5 19h4M19 5v14M16.5 7.5L19 5l2.5 2.5M16.5 16.5L19 19l2.5-2.5',
  theme: 'M12 3.5a8.5 8.5 0 1 0 0 17c1.5 0 2-1 1.5-2.2c-.6-1.6.3-2.8 2-2.8h2a3 3 0 0 0 3-3c0-5-3.8-9-8.5-9M7.5 11.5h.01M10 7.5h.01M14.5 7.5h.01',
  server: 'M4 4.5h16v6H4zM4 13.5h16v6H4zM7.5 7.5h.01M7.5 16.5h.01',
  'circle-nodes': 'M12 3.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5M5.5 15a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5M18.5 15a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5M10.8 8.2l-4.1 7.1M13.2 8.2l4.1 7.1M8 17.5h8',
  terminal: 'M4.5 6l6 6l-6 6M12 18.5h8',
  /** GitHub's own mark (filled, its shape is theirs). */
  github: 'M8,0C3.58,0 0,3.58 0,8c0,3.54 2.29,6.53 5.47,7.59 0.4,0.07 0.55,-0.17 0.55,-0.38 0,-0.19 -0.01,-0.82 -0.01,-1.49 -2.01,0.37 -2.53,-0.49 -2.69,-0.94 -0.09,-0.23 -0.48,-0.94 -0.82,-1.13 -0.28,-0.15 -0.68,-0.52 -0.01,-0.53 0.63,-0.01 1.08,0.58 1.23,0.82 0.72,1.21 1.87,0.87 2.33,0.66 0.07,-0.52 0.28,-0.87 0.51,-1.07 -1.78,-0.2 -3.64,-0.89 -3.64,-3.95 0,-0.87 0.31,-1.59 0.82,-2.15 -0.08,-0.2 -0.36,-1.02 0.08,-2.12 0,0 0.67,-0.21 2.2,0.82 0.64,-0.18 1.32,-0.27 2,-0.27 0.68,0 1.36,0.09 2,0.27 1.53,-1.04 2.2,-0.82 2.2,-0.82 0.44,1.1 0.16,1.92 0.08,2.12 0.51,0.56 0.82,1.27 0.82,2.15 0,3.07 -1.87,3.75 -3.65,3.95 0.29,0.25 0.54,0.73 0.54,1.48 0,1.07 -0.01,1.93 -0.01,2.2 0,0.21 0.15,0.46 0.55,0.38A8.013,8.013 0,0 0,16 8c0,-4.42 -3.58,-8 -8,-8z',
} satisfies Record<string, string>;

export type IconName = keyof typeof ICONS;

/** Filled as well: a star that is on, the black box of the photo editor, a brand's mark, and Play (the Minimal theme draws it empty). */
export const FILLED: ReadonlySet<IconName> = new Set<IconName>(['star', 'hide-box', 'github', 'play']);
