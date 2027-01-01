<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import { openLayer } from '../lib/backstack.ts';
  import {
    EDIT_WINDOW_MS,
    MAX_ALBUM,
    MAX_NOTE_BYTES,
    type CardInfo,
    type LocInfo,
    type Reaction,
  } from '@cha7/shared';
  import { pinnable } from '../lib/batch.ts';
  import { canStar } from '../lib/star.ts';
  import { accText, coordsText, currentPosition, locationSupported, mapsLink, mapsTarget } from '../lib/location.ts';
  import FormattedText from './FormattedText.svelte';
  import { displayName, preview, MAX_FORWARD_CHATS, MAX_FORWARD_MESSAGES, NOTE_IMPORT_BATCH, type Attachment, type Chats, type OnceContent } from '../lib/chats.svelte.ts';
  import { clockNow } from '../lib/clock.ts';
  import { ONCE_HINT, canOpenOnce, onceIcon, onceLabel, onceState, quoteText } from '../lib/once.ts';
  import { TTL_CHOICES, isExpired, ttlLabel } from '../lib/expire.ts';
  import OnceView from './OnceView.svelte';
  import InfoHead from './InfoHead.svelte';
  import { safetyNumber } from '../lib/safety.ts';
  import { safetyQrText } from '../lib/safetyqr.ts';
  import { hasCamera } from '../lib/qrscan.ts';
  import Qr from './Qr.svelte';
  import SafetyScan from './SafetyScan.svelte';
  import type { Message } from '../lib/db.ts';
  import { firstMessageFrom, getMedia, getMessage, kvDel, kvGet, kvSet, kvUpdate, listMessages, searchHit, searchMessages } from '../lib/db.ts';
  import { bigEmoji, cleanLinks, joinLines } from '../lib/text.ts';
  import { longCaption, longText, noteFile } from '../lib/longtext.ts';
  import { parseRemind, whenText } from '../lib/remind.ts';
  import type { Reminder } from '../lib/held.ts';
  import TimeSheet from './TimeSheet.svelte';
  import MuteSheet from './MuteSheet.svelte';
  import { muteText } from '../lib/mute.ts';
  import HeldList from './HeldList.svelte';
  import { MAX_FORMAT_NOTE, todoText, toggleTask } from '../lib/markdown.ts';
  import { NOTE_CUT, isNote, rowOnShelf, shelfCards, sortCards, tagCounts, type NoteFilter, type NotesShelf } from '../lib/notes.ts';
  import { tagQuery } from '../lib/tags.ts';
  import { exportNotes, notesZipName } from '../lib/notesexport.ts';
  import { readNotePick, type NoteDraft, type NoteSource } from '../lib/notesimport.ts';
  import { loadAutoBackup } from '../lib/autobackup-run.ts';
  import { agoText } from '../lib/autobackup.ts';
  import { isIOS, isInstalled } from '../lib/pwa.ts';
  import NotesList from './NotesList.svelte';
  import NotePage from './NotePage.svelte';
  import { groupTickText, tickText } from '../lib/receipts.ts';
  import { htmlToMarkdown } from '../lib/paste.ts';
  import { logRows, runEnd, runStart } from '../lib/group.ts';
  import {
    activeMembers, countedMem, groupStatus, groupTally, insertMention, listedMembers, memberColour, mentionMatches, mentionQuery, mentionsIn, sysText, unreached, waitingFor,
  } from '../lib/groups.ts';
  import type { MemberState } from '../lib/db.ts';
  import { chatToJson, chatToText, exportName } from '../lib/export.ts';
  import { groupCallLine } from '../lib/groupcall.ts';
  import { PhotoError, fileAttachment, fmtDur, isGifFile, isImageFile, normalizeAudioMime, prepareAudio, prepareGif, prepareImage, stripId3, thumbUrl, type PreparedImage } from '../lib/media.ts';
  import type { EditStep } from '../lib/photoedit.ts';
  import PhotoEditor from './PhotoEditor.svelte';
  import { convertVideo, shrinkAudio, wantsShrink } from '../lib/transcode.ts';
  import { VideoError, looksLikeVideo } from '../lib/videoplan.ts';
  import { recordingSupported, waveOf } from '../lib/recorder.ts';
  import { keepVoiceDraft, takeVoiceDraft } from '../lib/voicedraft.ts';
  import { cancelVoiceRec, startVoiceRec, takeVoiceRec, voiceRec, watchVoiceRec, type VoiceEnd, type VoiceOut } from '../lib/voicerec.svelte.ts';
  import { DBL_NO_REPLY, SWIPE_NO_START, dblReply, textAtPoint, swipeAction, swipeArmed, swipeAxis, swipeClamp, type SwipeAction, type SwipeAllowed } from '../lib/swipe.ts';
  import MediaView from './MediaView.svelte';
  import MsgMenu from './MsgMenu.svelte';
  import QuoteBox from './QuoteBox.svelte';
  import Reacts from './Reacts.svelte';
  import Icon from './Icon.svelte';
  import Avatar from './Avatar.svelte';
  import ImageViewer from './ImageViewer.svelte';
  import MediaGallery from './MediaGallery.svelte';
  import DatePicker from './DatePicker.svelte';
  import P2PChat from './P2PChat.svelte';
  import { holdReload, holding } from '../lib/update.svelte.ts';
  import P2PInfo from './P2PInfo.svelte';
  import P2PNear from './P2PNear.svelte';
  import { menuKeys, trapFocus } from '../lib/focus.ts';
  import { typingInMenu, watchMenu } from '../lib/msgmenu.ts';
  import { chatActs, type ChatAct } from '../lib/chatmenu.ts';
  import { imageMime, readExport, sourceName, type ImportSource, type PickedChat } from '../lib/importer.ts';
  import type { Quote } from '@cha7/shared';

  let {
    chats,
    myPub,
    onBack,
    onOpenChat,
    backedUpAt = null,
    onBackup,
  }: {
    chats: Chats;
    myPub: string;
    onBack: () => void;
    /** Go to another chat ("Reply privately" in a group). */
    onOpenChat: (pub: string) => void;
    /** When the last backup file was saved (null: never). In Notes, an old one is pointed out. */
    backedUpAt?: number | null;
    /** Go to Settings › Backup (from that line in Notes). */
    onBackup?: () => void;
  } = $props();

  const c = $derived(chats.activeContact);
  /** My "Notes" chat: nothing is sent, no ticks, no block or safety number. */
  const notes = $derived(chats.isNotes(c?.pub));
  /** Messages of this chat that wait to be sent (the chat list shows the total). */
  const queuedHere = $derived(c ? (chats.queuedBy[c.pub] ?? 0) : 0);

  // ---------- Group chat (lib/groups.ts) ----------
  /** Set when this chat is a group chat. */
  const grp = $derived(c?.group);
  /** I left the group, was removed, or was only invited so far: the chat is read-only and nothing arrives. */
  const gOut = $derived(grp?.out);
  /** Someone added me (back): waits for my Join or Ignore. */
  const gInvite = $derived(grp?.invite);
  /** The members in the group, and everyone on its list (those too who were added and haven't said yes yet). */
  const gMembers = $derived(grp ? activeMembers(grp) : []);
  const gListed = $derived(grp ? listedMembers(grp) : []);
  const gOutText = $derived(
    gOut === 'left' ? 'You left this group.' : gOut === 'removed' ? 'You were removed from this group.' : gOut ? 'You are not in this group.' : '',
  );
  const iOwn = $derived(!!grp && grp.owner === myPub);
  /** Nothing can be sent or changed here: a blocked contact, or a group I am out of. */
  const frozen = $derived(c?.status === 'blocked' || !!gOut);
  const who = (pub: string) => (pub === myPub ? 'You' : chats.memberName(pub, c?.pub));
  /** A line about the group ("Ann added Bo"), with the names as this device knows them. */
  const sysLine = (m: Message) => (m.sys ? sysText(m.sys, (p) => chats.memberName(p, m.peer), myPub) : '');
  const isContact = (pub: string) => chats.contacts.some((x) => x.pub === pub && !x.group && x.status === 'accepted');
  const isBlocked = (pub: string) => chats.contacts.some((x) => x.pub === pub && !x.group && x.status === 'blocked');
  // Group info page
  let gname = $state('');
  /** The group whose name is in the field (set once per opening, so a message coming in doesn't undo typing). */
  let gnameFor: string | null = null;
  /** The chat whose name the Rename field was filled from (a message arriving must not wipe what is being typed). */
  let aliasFor: string | null = null;
  let gBusy = $state(false);
  let gConfirm = $state<{ pub: string; what: 'remove' | 'owner' } | null>(null);
  let gAdd = $state<string[]>([]);
  let confirmLeave = $state(false);
  /** Contacts who could be added, and how many more the admin's "Max group size" allows. */
  const gAddable = $derived(grp ? chats.people.filter((p) => !gListed.includes(p.pub)) : []);
  const gRoom = $derived(Math.max(0, chats.maxGroup - gListed.length));
  async function gDo(fn: () => Promise<unknown>) {
    error = '';
    gBusy = true;
    try {
      await fn();
      gConfirm = null;
    } catch (err) {
      fail(err, 'That did not work.');
    } finally {
      gBusy = false;
    }
  }
  /**
   * The members of a group message of mine who count for its ticks and its
   * "Delivered N/M" as the group is now: not whoever left or was removed
   * since, not someone I blocked (see countedMem).
   */
  /** Are "read" ticks shown in this chat? Where I don't send read receipts (Settings › Privacy), theirs aren't shown either. */
  const showRead = $derived(chats.readOn(!!c?.group));
  const counts = (m: Message) => countedMem(m.mem, c?.group, isBlocked);
  /**
   * A message's status as shown. A group message's is worked out here from
   * its members as the group is now (the stored one is from the last time the
   * row changed: a member who left since would hold the ticks back).
   */
  const statusOf = (m: Message) => (m.out && m.mem && c?.group ? groupStatus(counts(m)) : m.status);
  /** One member's line under "Delivered N/M": how far my message got with them, with the time. */
  function memberLine(s: MemberState): string {
    if (s.st === 'failed') return 'not delivered';
    if (s.st === 'sending') return 'waiting to send';
    // A view-once message they opened (told whatever the read-receipts settings are).
    if (s.o) return `opened ${clock(s.o)}`;
    // My read receipts off: theirs aren't shown either.
    if (s.r && showRead) return `read ${clock(s.r)}`;
    if (s.d || s.r) return `delivered ${clock((s.d ?? s.r)!)}`;
    return 'sent';
  }
  /** Reactions under a bubble: each emoji once, with how many chose it (theirs first, mine last). */
  function reactSummary(m: Message): { e: string; n: number }[] {
    const out: { e: string; n: number }[] = [];
    for (const e of [m.reactThem, ...Object.values(m.reacts ?? {}), m.reactMe]) {
      if (!e) continue;
      const hit = out.find((x) => x.e === e);
      if (hit) hit.n++;
      else out.push({ e, n: 1 });
    }
    return out;
  }

  // @mentions: typing "@" in a group's message box offers its members.
  /** The other members, with the names a mention can be written with (the name they gave themselves first: every member's app knows it). */
  const mentionable = $derived(
    grp && c && !gOut
      ? gMembers
          .filter((p) => p !== myPub)
          .map((p) => {
            const name = chats.memberName(p, c.pub);
            const own = chats.memberOwnName(p, c.pub);
            return { pub: p, name, insert: own || name, names: [own, name].filter(Boolean) };
          })
      : [],
  );
  const namedIn = (text: string) => (grp ? mentionsIn(text, mentionable) : undefined);
  let mq = $state<{ start: number; q: string } | null>(null);
  let mIndex = $state(0);
  const mentionList = $derived(mq ? mentionMatches(mentionable, mq.q).slice(0, 8) : []);
  function trackMention() {
    mq = mentionable.length && box && !editing ? mentionQuery(box.value, box.selectionStart ?? box.value.length) : null;
    mIndex = 0;
  }
  function pickMention(mm: { insert: string }) {
    if (!mq || !box) return;
    const r = insertMention(draft, mq.start, box.selectionStart ?? draft.length, mm.insert);
    draft = r.text;
    mq = null;
    void tick().then(() => {
      box?.focus({ preventScroll: true });
      box?.setSelectionRange(r.caret, r.caret);
    });
  }
  /** The names under which the people a message mentions may stand in its text (for the highlight). */
  function mentionNames(m: Message): string[] {
    const out: string[] = [];
    for (const p of m.mentions ?? []) out.push(chats.memberName(p, m.peer), chats.memberOwnName(p, m.peer));
    return out.filter(Boolean);
  }
  let draft = $state('');
  let error = $state('');
  /** A short "done" line (e.g. after forwarding), cleared after a few seconds. */
  let notice = $state('');
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  function say(text: string, ms = 3500) {
    notice = text;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => (notice = ''), ms);
  }

  // ---------- View once (lib/once.ts) ----------
  /** The toggle next to the send button: the next message sent (text, photo, voice note, file) is view once. */
  // The view-once toggle belongs to the chat it was switched on in: a writable
  // derived, set by the toggle, back to off when another chat opens.
  let onceOn = $derived.by(() => {
    void chats.active;
    return false;
  });
  /** Not in Notes, and not where nothing can be sent. */
  const canOnce = $derived(!!c && !notes && !frozen && chats.status !== 'removed');
  /** The message being opened (its file may still load). */
  let onceBusy = $state<string | null>(null);
  /** The one showing: the content is only here, in memory. */
  let onceShown = $state<{ content: OnceContent; from: string; m: Message } | null>(null);
  /** The view-once messages in the loaded part of the chat: a reply that quotes one shows "View once message", never a snippet. */
  const onceIds = $derived(new Set(chats.messages.filter((x) => x.once).map((x) => x.id)));
  const ONCE_HINT_KEY = 'onceHintShown';

  function toggleOnce() {
    onceOn = !onceOn;
    if (!onceOn) return;
    // The first time: what it does, and what it can't do.
    void kvGet<boolean>(ONCE_HINT_KEY).then((seen) => {
      if (seen) return;
      say(ONCE_HINT, 9000);
      void kvSet(ONCE_HINT_KEY, true);
    });
  }

  /** Takes the toggle's value for the message being sent and switches it off again. */
  function takeOnce(): boolean {
    const on = onceOn && canOnce;
    onceOn = false;
    return on;
  }


  async function openOnce(m: Message) {
    if (onceBusy || selecting) return;
    menuFor = null;
    error = '';
    onceBusy = m.id;
    try {
      const row = $state.snapshot(m) as Message;
      // Still wanted when its content is in hand: this chat is the one on screen (else the message stays closed).
      const content = await chats.openOnce(row, () => !gone && chats.active === row.peer);
      onceShown = { content, from: m.from ? chats.memberName(m.from, m.peer) : c ? displayName(c) : '', m: row };
    } catch (err) {
      fail(err, 'Could not open it.');
    } finally {
      onceBusy = null;
    }
  }

  /**
   * A reply typed in the viewer: sent as view once, quoting the opened
   * message (a quote without content). Then the viewer closes and the chat
   * shows the reply. Throws if it can't be sent (the viewer stays and says why).
   */
  async function replyFromOnce(text: string) {
    const shown = onceShown;
    if (!shown || !text.trim()) return;
    await chats.send(shown.m.peer, text, chats.quoteOf(shown.m), false, namedIn(text), true);
    onceShown = null;
    stick = true;
  }

  // With a mouse, a click on a closed view-once bubble waits a moment before
  // it opens: a double-click replies to it, and must not use up its one view.
  const DBL_MS = 300;
  let onceClick: ReturnType<typeof setTimeout> | undefined;
  function clickOnce(e: MouseEvent, m: Message) {
    clearTimeout(onceClick);
    // Keyboard (detail 0) and touch: open at once.
    if (e.detail === 0 || lastPointer !== 'mouse' || !dblReply('mouse', selecting, dblAllowed(m))) return void openOnce(m);
    onceClick = setTimeout(() => void openOnce(m), DBL_MS);
  }

  /** What Reply in the menu asks too: not a deleted message or a system line, and I can write here. */
  const dblAllowed = (m: Message) => ({ deleted: !!m.deleted || !!m.sys || !!m.rmd, canReply: !!c && !frozen });

  /**
   * Desktop: double-click on a bubble's background, mine or theirs, starts a
   * reply; on the text it selects the word as in any page (lib/swipe.ts).
   * The same on the message's whole row: the empty space left and right of
   * the bubble, across the chat (`rowDblClick`), so a bubble full of text
   * still has somewhere to double-click.
   */
  function dblClick(e: MouseEvent, m: Message) {
    // Handled here: the row this bubble is in doesn't take it a second time.
    e.stopPropagation();
    if (!dblReply(lastPointer, selecting, dblAllowed(m))) return;
    if ((e.target as Element).closest(DBL_NO_REPLY)) return;
    const noSelect = (el: Element) => {
      const s = getComputedStyle(el);
      return (s.userSelect || s.webkitUserSelect) === 'none';
    };
    if (textAtPoint(document, e.clientX, e.clientY, e.currentTarget as Element, noSelect, window.getSelection())) return; // the word stays selected
    clearTimeout(onceClick); // a view-once bubble: reply, don't open
    e.preventDefault();
    window.getSelection()?.removeAllRanges(); // what the double-click selected next to the point
    startReply(m);
  }

  /**
   * A double-click on a message's row, outside its bubble. By the bubble's
   * rules: the mouse only, not while selecting, not on a button, a link or
   * the open menu, and on text (the sender's name, the time) the word is
   * selected instead. An album's bubble has no double-click of its own:
   * inside it nothing happens, as before.
   */
  function rowDblClick(e: MouseEvent, m: Message) {
    const at = e.target as Element;
    if (at.closest('.bubble')) return;
    if (!dblReply(lastPointer, selecting, dblAllowed(m))) return;
    if (at.closest(DBL_NO_REPLY)) return;
    const noSelect = (el: Element) => {
      const s = getComputedStyle(el);
      return (s.userSelect || s.webkitUserSelect) === 'none';
    };
    if (textAtPoint(document, e.clientX, e.clientY, e.currentTarget as Element, noSelect, window.getSelection())) return;
    e.preventDefault();
    window.getSelection()?.removeAllRanges(); // what the double-click selected next to the point
    startReply(m);
  }
  /** A press anywhere on a message's row: which kind of pointer it was (a double-click replies with the mouse only). */
  const rowDown = (e: PointerEvent) => {
    lastPointer = e.pointerType;
  };

  // ---------- Import (WhatsApp / Telegram) ----------
  let waInput: HTMLInputElement | undefined = $state();
  let tgInput: HTMLInputElement | undefined = $state();
  /** A picked export, waiting for "Which one is you?" and Import. */
  let importing = $state<{ picked: PickedChat } | null>(null);
  let importMe = $state('');
  let importBusy = $state(false);
  let importDone = $state(0);

  async function pickImport(source: ImportSource, input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    error = '';
    importBusy = true;
    try {
      if (file.size > 500 * 1024 * 1024) throw new Error('That file is too big to import (over 500 MB).');
      const picked = await readExport(source, file.name, new Uint8Array(await file.arrayBuffer()));
      if (!picked.chat.msgs.length) throw new Error('No messages found in that file.');
      importing = { picked };
      importMe = picked.chat.me ?? picked.chat.senders[0]?.id ?? '';
    } catch (err) {
      fail(err, 'Could not read that file.');
    } finally {
      importBusy = false;
    }
  }

  // An import that went wrong (say the two people swapped): its messages can all go again.
  /** How many messages of this chat were imported (counted when its info page opens). */
  let importedHere = $state(0);
  let confirmUnimport = $state(false);
  $effect(() => {
    if (!menu || !c) return;
    const pub = c.pub;
    confirmUnimport = false;
    void chats.importedCount(pub).then((n) => {
      if (c?.pub === pub) importedHere = n;
    });
  });
  async function unimport() {
    if (!c) return;
    importBusy = true;
    try {
      const n = await chats.removeImported(c.pub);
      importedHere = 0;
      confirmUnimport = false;
      say(`Removed ${n} imported messages.`);
    } catch (err) {
      fail(err, 'Could not remove them.');
    } finally {
      importBusy = false;
    }
  }

  async function runImport() {
    if (!importing || !c) return;
    const pub = c.pub;
    const picked = importing.picked;
    importBusy = true;
    importDone = 0;
    try {
      const r = await holding('import', () => chats.importHistory(pub, picked, importMe, (d) => (importDone = d)));
      importing = null;
      menu = false;
      say(r.skipped ? `Imported ${r.added} messages (${r.skipped} were already here).` : `Imported ${r.added} messages.`);
    } catch (err) {
      fail(err, 'Import failed.');
    } finally {
      importBusy = false;
    }
  }

  // ---------- Forward ----------
  /** The messages being forwarded (one from the message menu, or a selection): the chat picker is open. */
  let forwarding = $state<Message[] | null>(null);
  /** Chats ticked in the picker (at most MAX_FORWARD_CHATS). */
  let fwdTo = $state<string[]>([]);
  let fwdBusy = $state(false);
  const forwardTargets = $derived(
    chats.contacts
      .filter((x) => x.status === 'accepted' && !x.group?.out)
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.lastTs - a.lastTs),
  );

  /** The ticked chats that can still be forwarded to, in the picker's order. */
  const fwdPicked = $derived(forwardTargets.filter((t) => fwdTo.includes(t.pub)));
  const fwdFull = $derived(fwdPicked.length >= MAX_FORWARD_CHATS);

  /** Opens the chat picker for these messages (in the order they stand in the chat). */
  function openForward(ms: Message[]) {
    menuFor = null;
    if (!ms.length) return;
    if (ms.length > MAX_FORWARD_MESSAGES) {
      error = `You can forward at most ${MAX_FORWARD_MESSAGES} messages at once (${ms.length} selected). Unpick some first.`;
      return;
    }
    error = '';
    fwdTo = [];
    // Snapshot: the rows may change or go while the picker is open.
    forwarding = ms.map((m) => $state.snapshot(m) as Message);
  }

  function toggleFwd(pub: string) {
    if (fwdTo.includes(pub)) fwdTo = fwdTo.filter((x) => x !== pub);
    else if (!fwdFull) fwdTo = [...fwdPicked.map((t) => t.pub), pub];
  }

  async function forwardGo() {
    const ms = forwarding;
    const to = fwdPicked;
    if (!ms || !to.length || fwdBusy) return;
    error = '';
    fwdBusy = true;
    try {
      const r = await holding('forward', () => chats.forwardMany(ms, to.map((t) => t.pub)));
      forwarding = null;
      if (selecting) endSelect();
      if (!r.sent) {
        const m = ms[0];
        error =
          ms.length > 1
            ? 'Nothing was forwarded: those messages are deleted, or their photo, video, audio or file is not loaded on this device.'
            : m.media && !m.deleted
              ? `Load the ${m.media.kind === 'file' ? 'file' : m.media.kind === 'video' ? 'video' : 'photo or audio'} first, then forward it.`
              : "That message can't be forwarded.";
        return;
      }
      const what = r.sent === 1 ? 'Forwarded' : `Forwarded ${r.sent} messages`;
      const where = to.length === 1 ? displayName(to[0]) : `${to.length} chats`;
      const left = r.skipped ? ` ${r.skipped} skipped (deleted or not loaded on this device).` : '';
      say(`${what} to ${where}.${left}`);
    } catch (err) {
      forwarding = null;
      fail(err, 'Forward failed.');
    } finally {
      fwdBusy = false;
    }
  }
  /** Hours, minutes and seconds (and the day if not today), for the delivery times in the message menu. */
  function clock(t: number): string {
    const d = new Date(t);
    const hms = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    return d.toDateString() === new Date().toDateString() ? hms : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${hms}`;
  }
  /** App-wide errors, and send errors of this chat only (not another chat's). */
  const chatError = $derived(!chats.errorPeer || chats.errorPeer === chats.active ? chats.error : '');
  /** Chat options (tap the name): gallery, rename, mute/pin, export, clear, delete, block. */
  let menu = $state(false);

  // ---------- P2P chat (direct, not saved; see lib/p2p.svelte.ts) ----------
  const P2P_WARNING = $derived(
    chats.p2p.relayOnly
      ? "Relay only: your IP address stays hidden from them (theirs may not). Nothing is saved. It ends when either of you closes it."
      : "You'll both see each other's IP address. Nothing is saved. It ends when either of you closes it.",
  );
  /** The P2P chat with this contact is open or opening. */
  const p2pHere = $derived(!!c && chats.p2p.session?.peer === c.pub);
  /** This contact is asking for a P2P chat right now. */
  const p2pInvite = $derived(!!c && !!chats.p2p.invites[c.pub]);
  /** How the last P2P chat with this contact ended: a line in this chat, never a stored message. */
  const p2pNote = $derived.by(() => {
    const n = c ? chats.p2p.notes[c.pub] : undefined;
    if (!n || !c) return '';
    if (n === 'failed') return "Couldn't connect the P2P chat. Try again, or keep using the normal chat.";
    if (n === 'declined') return `${displayName(c)} declined the P2P chat.`;
    if (n === 'noanswer') return `${displayName(c)} didn't join the P2P chat.`;
    if (n === 'nosend') return "Couldn't start the P2P chat. Check your connection.";
    if (n === 'norelay') return "Relay only is on, but the relay isn't available right now, so the P2P chat didn't start.";
    if (n === 'nearfailed') return "Couldn't connect the nearby chat. Both devices must be on the same wifi or hotspot.";
    return 'P2P chat ended.';
  });
  // ---------- Voice calls (see lib/call.svelte.ts; the call itself is on screen in CallScreen) ----------
  /** A call with this contact is ringing, being set up or running. */
  const callHere = $derived(!!c && chats.calls.call?.peer === c.pub);
  /** How the last call with this contact ended: a line in this chat, never a stored message. */
  const callNote = $derived.by(() => {
    const n = c ? chats.calls.notes[c.pub] : undefined;
    if (!n) return '';
    // A group chat's line is its own: "Group call, 4 min".
    if (grp) return groupCallLine(n.kind, n.secs);
    if (n.kind === 'missed') return 'Missed call';
    if (n.kind === 'declined') return 'Call declined';
    if (n.kind === 'noanswer') return 'No answer';
    if (n.kind === 'ended') return `Call ended · ${fmtDur(n.secs)}`;
    if (n.kind === 'lost') return `Call lost · ${fmtDur(n.secs)}`;
    if (n.kind === 'failed') return "Couldn't connect the call. Try again.";
    if (n.kind === 'nosend') return "Couldn't start the call. Check your connection.";
    if (n.kind === 'norelay') return "Relay only is on, but the relay isn't available right now, so the call didn't start.";
    return 'No microphone, or it is blocked. Allow it for this site in the browser settings.';
  });
  // ---------- Group voice calls (see lib/groupcall.svelte.ts; on screen in GroupCallScreen) ----------
  /** This group's call is ringing, being set up or running on this device. */
  const gcallHere = $derived(!!c && chats.gcalls.call?.g === c.pub);
  /** A call is on in this group (as far as this device heard) and I am not in it: it can be joined. */
  const gcallLive = $derived(!!c && !!grp && !gOut && !gcallHere && chats.gcalls.isLive(c.pub));
  /** Why this group can't be called ('' : it can), and whether the reason is on screen (the call button was tapped). */
  const gcallBlock = $derived(grp && c ? chats.groupCallBlock(c) : '');
  let gcallWhy = $state(false);
  /** The "P2P Cha7" page (header button): start/join, how it works, relay only. */
  let p2pInfo = $state(false);
  /** The "Nearby" page: a P2P chat set up by QR codes, with no internet (P2PNear). */
  let p2pNear = $state(false);
  /** A nearby chat is being set up: its page shows the codes, and the P2P panel waits until it is connected. */
  const nearSetup = $derived(p2pHere && !!chats.p2p.session?.near && chats.p2p.session.state !== 'connected');
  /** The P2P panel covers the chat; "back" shows the normal chat while it stays connected. */
  let p2pOpen = $state(true);
  $effect(() => {
    // A new P2P chat opens its panel, over any page (the P2P page or chat info would hide under it).
    if (chats.p2p.session?.sid) {
      p2pOpen = true;
      p2pInfo = false;
      menu = false;
    }
  });
  $effect(() => {
    // A request has a minute: don't let the chat info page hide its banner.
    if (p2pInvite) menu = false;
  });
  // From Settings > General > Storage: this chat opens on "Shared in this chat", with Clean up showing.
  // svelte-ignore state_referenced_locally
  const cleanAsked = chats.cleanUpFor !== null && chats.cleanUpFor === chats.active;
  // svelte-ignore state_referenced_locally
  chats.cleanUpFor = null;
  let galleryClean = $state(cleanAsked);
  let gallery = $state(cleanAsked);
  /** Phones: the header's tool list (⋯) is open. */
  let toolsOpen = $state(false);
  /** The header tools, in this order on every screen: Search, Media, P2P Chat, P2P Call, Calendar. */
  const tools = $derived.by(() => {
    const list: { id: string; label: string; icon: 'search' | 'image' | 'p2p' | 'phone' | 'calendar'; on?: boolean; pressed?: boolean; off?: boolean; run: () => void }[] = [
      { id: 'search', label: 'Search', icon: 'search', pressed: searching, run: () => (searching ? closeSearch() : openSearch()) },
      { id: 'media', label: 'Media', icon: 'image', run: () => ((galleryClean = false), (gallery = true), (menu = false)) },
    ];
    // A group chat has no P2P chat (that is between two people). Its call is a voice call for small groups:
    // in a bigger one the button is dimmed, and a tap says why.
    if (c && !notes && !grp) list.push({ id: 'p2p', label: 'P2P Chat', icon: 'p2p', on: p2pHere || p2pInvite, run: () => ((p2pInfo = true), (menu = false)) });
    if (c && !notes && !grp && chats.canCall(c)) list.push({ id: 'call', label: 'P2P Call', icon: 'phone', on: callHere, run: () => ((menu = false), chats.startCall(c.pub)) });
    if (c && grp && chats.canGroupCall(c))
      list.push({
        id: 'gcall',
        label: gcallBlock ? 'Group call (not for this group)' : gcallLive ? 'Join the group call' : 'Group call',
        icon: 'phone',
        on: gcallHere || gcallLive,
        off: !!gcallBlock,
        run: () => ((menu = false), gcallBlock ? (gcallWhy = true) : chats.startGroupCall(c.pub)),
      });
    // (The notes list is ordered by the last edit, not by day: no calendar there.)
    if (!listMode) list.push({ id: 'date', label: 'Calendar', icon: 'calendar', pressed: picker !== null, run: () => pickDate() });
    return list;
  });
  // The tool list closes on a tap anywhere else, and on Esc.
  $effect(() => {
    if (!toolsOpen) return;
    const away = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest('.toolsmore')) toolsOpen = false;
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') toolsOpen = false;
    };
    addEventListener('pointerdown', away, true);
    addEventListener('keydown', esc, true);
    return () => {
      removeEventListener('pointerdown', away, true);
      removeEventListener('keydown', esc, true);
    };
  });
  let alias = $state('');
  let safety = $state('');
  /** The safety number as a QR code (for the other phone's "Scan their code"). */
  const safetyQr = $derived(safetyQrText(safety));
  /** This device has a camera: "Scan their code" is offered. */
  let canScan = $state(false);
  let qrScan = $state(false);
  /** The chat `safety` belongs to. */
  let safetyFor = '';
  let confirmDelete = $state(false);
  let confirmClear = $state(false);
  let log: HTMLOListElement | undefined = $state();
  let box: HTMLTextAreaElement | undefined = $state();
  let fileInput: HTMLInputElement | undefined = $state();
  let photoInput: HTMLInputElement | undefined = $state();
  /** Only follow new messages if the user is already near the bottom. */
  let stick = $state(true);

  // Composer modes
  // Shared into cha7 from another app, and this chat was picked for it (lib/sharein.ts):
  // the files go to the usual preview, the text into the message box (see the drafts below).
  // svelte-ignore state_referenced_locally
  let sharedIn = chats.shareIn?.peer === chats.active ? chats.shareIn : null;
  // svelte-ignore state_referenced_locally
  // (Not while no chat is active: for a chat that was open already, this view is drawn once in between, and would drop the files.)
  // svelte-ignore state_referenced_locally
  if (chats.active) chats.shareIn = null;
  // "Reply privately" in a group brought me here: the quote of that message is waiting.
  // svelte-ignore state_referenced_locally
  const waitingReply = chats.replyDraft?.peer === chats.active ? chats.replyDraft.quote : null;
  // svelte-ignore state_referenced_locally
  chats.replyDraft = null;
  let replyTo = $state<Quote | null>(waitingReply);
  let editing = $state<Message | null>(null);
  let menuFor = $state<string | null>(null);
  let confirmAll = $state<string | null>(null);
  /** The message whose "Delete…" was tapped: its two choices show. */
  let delAsk = $state<string | null>(null);
  /** "12 min" on Edit (the hour counts from when it was sent). */
  // ---------- Todo lists (my notes only) ----------
  // The message box's "Todo list" switch: on send, every line typed becomes a
  // task (`- [ ] line`), so one message is one list. A tap on a box of such a
  // message ticks it: an edit of the text, so it follows to my other devices.
  // Like view once, the switch belongs to the chat and to the next message.
  let todoOn = $derived.by(() => {
    void chats.active;
    return false;
  });
  /** What a tap on the n-th box of this message does (undefined: boxes are only drawn). */
  const taskTap = (m: Message) => (notes && m.out && !frozen && chats.canEdit(m) ? (n: number) => void tickTask(m, n) : undefined);
  async function tickTask(m: Message, n: number) {
    if (selecting) return;
    // (A long note's boxes are counted over the whole note, not only the start the chat draws.)
    const next = toggleTask(m.text, n, notes ? MAX_FORMAT_NOTE : undefined);
    if (next === null) return;
    try {
      await chats.edit($state.snapshot(m) as Message, next);
    } catch (err) {
      fail(err, 'Could not change the list.');
    }
  }

  const editLeft = (m: Message) => `${Math.max(1, Math.ceil((m.ts + EDIT_WINDOW_MS - clockNow()) / 60_000))} min`;

  // Attachment preview
  let pending = $state.raw<{ a: Attachment; url: string } | null>(null);
  /**
   * A photo about to be sent can be edited (PhotoEditor): the file it was made
   * from, and the steps done so far, so a second visit to the editor goes on
   * where the first stopped and the photo is still encoded only once. Not for
   * animated GIFs (an edit would make them a still photo): they have no entry.
   */
  const photoEdit = new WeakMap<Attachment, { src: Blob; steps: EditStep[] }>();
  /** The photo open in the editor: the single one (`k` null), or one of the album. */
  let photoInEdit = $state.raw<{ a: Attachment; k: number | null } | null>(null);
  const canEditPhoto = (a: Attachment) => a.kind === 'image' && photoEdit.has(a);
  function photoEdited(p: PreparedImage, steps: EditStep[]) {
    const e = photoInEdit;
    photoInEdit = null;
    const was = e && photoEdit.get(e.a);
    if (!e || !was) return;
    if (p.data.size > chats.maxFile) {
      error = `Photos can be at most ${Math.round(chats.maxFile / 1048576)} MB here. The edit was not kept.`;
      return;
    }
    const a: Attachment = { kind: 'image', data: p.data, mime: p.mime, w: p.w, h: p.h, thumb: p.thumb };
    photoEdit.set(a, { src: was.src, steps });
    if (e.k === null) {
      if (pending?.a !== e.a) return;
      URL.revokeObjectURL(pending.url);
      pending = { a, url: URL.createObjectURL(a.data) };
    } else if (album && album.photos[e.k] === e.a) {
      const photos = [...album.photos];
      photos[e.k] = a;
      album = { photos, files: album.files };
    }
  }
  /**
   * Several files picked at once, ready to send: the photos (they go as one
   * album) and whatever else was among them (each goes as its own audio or
   * file message). Shown with the small previews made while preparing: the
   * photos themselves are not decoded again for it.
   */
  let album = $state.raw<{ photos: Attachment[]; files: Attachment[] } | null>(null);
  /** While several picked files are prepared, one after another: how far it is. */
  let prepProgress = $state<{ done: number; of: number } | null>(null);
  let captionBox: HTMLInputElement | undefined = $state();

  /** "Photo · 1600 × 1200 · 312 KB" / "Audio · 2:41 · 1.4 MB" / "File · 2.3 MB" under the preview. */
  function previewInfo(a: Attachment): string {
    const size = a.data.size >= 1024 * 1024 ? `${(a.data.size / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(a.data.size / 1024))} KB`;
    if (a.kind === 'image') return ['Photo', a.w && a.h ? `${a.w} × ${a.h}` : '', size].filter(Boolean).join(' · ');
    if (a.kind === 'file') return `File · ${size}`;
    if (a.kind === 'video') return ['Video', a.w && a.h ? `${a.w} × ${a.h}` : '', a.dur ? fmtDur(a.dur) : '', size].filter(Boolean).join(' · ');
    return ['Audio', a.dur ? fmtDur(a.dur) : '', size].filter(Boolean).join(' · ');
  }

  // A picked photo, audio or file: the caption is ready to type (not on touch
  // screens, where the keyboard would cover the preview).
  $effect(() => {
    if ((pending || album) && !touchKeyboard) void tick().then(() => captionBox?.focus({ preventScroll: true }));
  });
  let caption = $state('');
  let preparing = $state(false);
  /** 0–1 while an attached audio file is being compressed, else null. */
  let shrinking = $state<number | null>(null);
  let dragging = $state(false);

  // Voice recording
  // The running recording lives in lib/voicerec.svelte.ts, so it goes on when
  // this chat is left; here is only how it looks while this chat is open.
  /** This chat's recording runs. */
  const recording = $derived(voiceRec.live && !!c && voiceRec.pub === c.pub);
  const recSeconds = $derived(voiceRec.seconds);
  /** A recording runs (or waits for the microphone) for another chat: none can start here. */
  const recElsewhere = $derived(voiceRec.pub !== null && voiceRec.pub !== c?.pub);
  /** This view is closed: what is still being worked out goes to the chat's voice draft, not to the screen. */
  let gone = false;
  /** A recording that was stopped to listen to it first: it waits here for Send or Delete (only in memory). */
  let voice = $state.raw<{ data: Blob; mime: string; dur: number; url: string; wave?: string } | null>(null);
  let voiceEl: HTMLAudioElement | undefined = $state();
  let voicePlaying = $state(false);
  let voicePos = $state(0);

  // ---------- Notes as a collection (my notes chat only; lib/notes.ts) ----------
  // Two views of the same notes: the chat (a timeline) and a list of cards
  // (NotesList), switched in the header and remembered on this device. Above
  // both, a row of the tags used in Notes, most used first: a tap filters
  // (the list), or searches the chat for that tag; "Archived" shows the
  // archived notes instead of the others, "Trash" the deleted ones (they stay
  // there for 30 days). In the list, three more chips filter by what a note
  // holds: a checklist, a photo or file, a link. A note opens on its own page
  // (NotePage): from a card, from "Open note" in the chat, or as a new note.
  const NOTES_VIEW_KEY = 'notesView';
  let notesView = $state<'chat' | 'list'>('chat');
  /** The list of cards is showing instead of the chat. */
  const listMode = $derived(notes && notesView === 'list');
  /** The tag picked in the tag row while the list shows (a key), or null. */
  let noteTag = $state<string | null>(null);
  /** "Archived" is picked: the archived notes show instead of the others (both views). */
  let showArch = $state(false);
  /** "Trash" is picked: the notes in the trash show instead of all others (both views). */
  let showTrash = $state(false);
  const shelf = $derived<NotesShelf>(showTrash ? 'trash' : showArch ? 'arch' : 'notes');
  /** The list view's filter by what a note holds, or null. */
  let noteFilter = $state<NoteFilter | null>(null);
  const NOTE_FILTERS: { id: NoteFilter; label: string; icon: 'tasks' | 'photos' | 'link' }[] = [
    { id: 'tasks', label: 'Checklists', icon: 'tasks' },
    { id: 'media', label: 'Photos & files', icon: 'photos' },
    { id: 'links', label: 'Links', icon: 'link' },
  ];
  /** The note on its own page: its id, or null for a new one. Undefined: no page. */
  let notePage = $state<{ id: string | null } | null>(null);
  let notePageEl: { requestClose: () => void } | undefined = $state();
  $effect(() => {
    if (!notes) return;
    void kvGet<string>(NOTES_VIEW_KEY)
      .then((v) => {
        if (v === 'list') notesView = 'list';
      })
      .catch(() => {});
  });
  // A reminder that arrived shows in the chat view only. So the chat shows (for this visit; the
  // list is back next time) when Notes opens with an unread one, or one comes in while the list is up.
  let rmdShown = '';
  $effect(() => {
    if (!notes || notesView !== 'list') return;
    const last = chats.messages[chats.messages.length - 1];
    const unread = chats.unreadFrom;
    const id = unread && chats.messages.some((m) => m.id === unread && m.rmd) ? unread : last?.rmd && clockNow() - (last.rcv ?? 0) < 10_000 ? last.id : '';
    if (!id || id === rmdShown) return;
    rmdShown = id;
    notesView = 'chat';
  });
  function setNotesView(v: 'chat' | 'list') {
    if (selecting) endSelect();
    notesView = v;
    void kvSet(NOTES_VIEW_KEY, v).catch(() => {});
    // The search bar means something else in each view: it starts empty.
    if (searching) closeSearch(false);
    noteTag = null;
    noteFilter = null;
  }
  /** The notes of the view in use: archived ones only under "Archived", trashed ones only under "Trash". */
  const noteCardsShown = $derived(notes ? shelfCards(chats.noteCards, shelf) : []);
  const tagRow = $derived(tagCounts(noteCardsShown));
  const archCount = $derived(notes ? shelfCards(chats.noteCards, 'arch').length : 0);
  const trashCount = $derived(notes ? shelfCards(chats.noteCards, 'trash').length : 0);
  /** The tag the chat's search is on (`#plans` in the search bar), or null. */
  const searchTag = $derived.by(() => (searching ? tagQuery(query) : null));
  const activeTag = $derived(listMode ? noteTag : searchTag);

  /**
   * A tap on a tag (in a message, or in the tag row): the chat's own search
   * opens with `#tag`, and its hits are the messages that carry the tag. In
   * the notes list it filters the cards instead. The same tag again clears it.
   */
  function tagTap(tag: string, at?: string) {
    if (listMode) {
      noteTag = noteTag === tag ? null : tag;
      notePage = null;
      return;
    }
    if (searchTag === tag && !at) return closeSearch(false);
    if (selecting) endSelect();
    notePage = null;
    // (The chat's search never finds what is in the trash.)
    showTrash = false;
    searching = true;
    query = `#${tag}`;
    hitIndex = 0;
    deep = null;
    // Tapped in a message: that message is the hit the arrows start from, and the chat stays where it is.
    const here = at ? localMatches.indexOf(at) : -1;
    if (here >= 0) hitIndex = here;
    else void tick().then(() => scrollToHit().catch(() => {}));
    searchHistory();
  }

  async function toggleArch() {
    showArch = !showArch || showTrash;
    showTrash = false;
    noteTag = null;
    if (!showArch || listMode || chats.messages.some((x) => x.arch && !x.trash && !x.sys)) return;
    // None in the loaded part of the chat: the newest archived note is brought in.
    const newest = sortCards(chats.noteCards.filter((x) => x.arch && x.trash === undefined))[0];
    if (newest) await reveal(newest.id);
  }
  async function toggleTrash() {
    showTrash = !showTrash;
    showArch = false;
    noteTag = null;
    emptyAsk = false;
    if (selecting) endSelect();
    if (!showTrash || listMode) return;
    if (searching) closeSearch(false);
    if (chats.messages.some((x) => x.trash)) return;
    // None in the loaded part of the chat: the note trashed last is brought in.
    const newest = chats.noteCards.filter((x) => x.trash !== undefined).sort((a, b) => (b.trash ?? 0) - (a.trash ?? 0))[0];
    if (newest) await reveal(newest.id);
  }
  // With nothing archived left, "Archived" is not on screen to be switched off. The same for the trash, and for a tag nothing carries any more.
  $effect(() => {
    if (showArch && chats.notesReady && !archCount) showArch = false;
  });
  $effect(() => {
    if (showTrash && chats.notesReady && !trashCount) showTrash = false;
  });
  $effect(() => {
    if (noteTag && chats.notesReady && !tagRow.some((t) => t.tag === noteTag)) noteTag = null;
  });

  /**
   * In the notes chat: is this row out of the view in use? A note in the trash
   * is drawn only under "Trash" (and nothing else is drawn there). The others:
   * archived or not, as "Archived" says; a search shows every hit of them.
   */
  const outOfView = (m: Message) => {
    if (!notes) return false;
    if (showTrash) return !!m.sys || !m.trash;
    if (m.trash) return true;
    return !searching && (m.sys ? showArch : !!m.arch !== showArch);
  };

  /** A note's text as the chat draws it: of a long one, the start (cut at a line's end); the rest is on its page. */
  function cutText(text: string): string {
    if (text.length <= NOTE_CUT) return text;
    let cut = text.slice(0, NOTE_CUT);
    const nl = cut.lastIndexOf('\n');
    if (nl > NOTE_CUT - 600) cut = cut.slice(0, nl);
    // (Never half of a character that takes two units.)
    else if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
    return `${cut.trimEnd()} …`;
  }
  const shownText = (m: Message) => (notes ? cutText(m.text) : m.text);

  function openNote(id: string | null) {
    menuFor = null;
    if (selecting) endSelect();
    notePage = { id };
  }
  /** The star in a message's menu: on or off. My other devices follow; nobody else learns of it. */
  async function toggleStar(m: Message) {
    menuFor = null;
    error = '';
    try {
      await chats.setStarred(m, !m.starred);
    } catch (err) {
      fail(err, 'Could not change the star.');
    }
  }
  async function archiveNote(m: Message, items?: Message[]) {
    menuFor = null;
    error = '';
    try {
      // An album is archived as one.
      const al = m.al ? (items ?? chats.messages.filter((x) => x.al === m.al && !x.deleted)).map((x) => x.id) : [];
      await chats.setNoteArchived(al.length ? al : [m.id], !m.arch);
      say(m.arch ? 'Back in your notes.' : 'Archived. It is under “Archived” in the tag row.');
    } catch (err) {
      fail(err, 'Could not archive it.');
    }
  }
  /**
   * Delete in my notes: the notes among these rows go to the trash (30 days,
   * then for good); a line like "You pinned a message" is deleted as before.
   */
  async function trashNotes(rowsOf: Message[]) {
    menuFor = null;
    error = '';
    const toTrash = rowsOf.filter((m) => isNote(m) && !m.trash);
    const rest = rowsOf.filter((m) => !isNote(m));
    try {
      if (rest.length) await chats.deleteManyForMe(rest);
      if (toTrash.length) {
        await chats.setNoteTrashed(toTrash.map((m) => m.id), true);
        say(toTrash.length === 1 ? 'Moved to Trash. It stays there for 30 days.' : `${toTrash.length} notes moved to Trash. They stay there for 30 days.`);
      }
    } catch (err) {
      fail(err, 'Delete failed.');
    }
  }
  /** Delete on a note's page. */
  function deleteNote(rowsOf: Message[]) {
    notePage = null;
    void trashNotes(rowsOf);
  }
  /** Trash: these notes come back. */
  async function restoreNotes(ids: string[]) {
    menuFor = null;
    error = '';
    try {
      await chats.setNoteTrashed(ids, false);
      say('Back in your notes.');
    } catch (err) {
      fail(err, 'Could not restore it.');
    }
  }
  /** Trash, "Delete for ever" (asked before): these notes go for good, on all my devices. */
  async function purgeNotes(ids: string[]) {
    menuFor = null;
    notePage = null;
    delAsk = null;
    error = '';
    try {
      await chats.purgeNotes(ids);
    } catch (err) {
      fail(err, 'Delete failed.');
    }
  }
  /** "Empty trash" was confirmed. */
  let emptyAsk = $state(false);
  async function emptyTrash() {
    emptyAsk = false;
    error = '';
    try {
      await chats.emptyTrash();
    } catch (err) {
      fail(err, 'Delete failed.');
    }
  }
  /** A photo's own id, or every photo of its album that is in the trash with it. */
  const trashedWith = (m: Message) => (m.al ? chats.messages.filter((x) => x.al === m.al && x.trash).map((x) => x.id) : [m.id]);

  // "New note" from the app icon's menu (the manifest's shortcut; App.svelte, Home): an empty note opens.
  $effect(() => {
    if (!chats.newNote || !notes) return;
    chats.newNote = false;
    openNote(null);
  });

  // ---------- Notes: export and import ----------
  let noteExportBusy = $state(false);
  /** "Export notes": a .zip with one Markdown file per note and its photos and files, made on this device (lib/notesexport.ts). */
  async function exportNotesZip() {
    if (!c || noteExportBusy) return;
    error = '';
    noteExportBusy = true;
    try {
      const all = await listMessages(c.pub, 1_000_000);
      const r = await holding('export', () =>
        exportNotes(all, {
          pinned: c.pinMsg?.id,
          file: async (m) => {
            const data = m.media ? await getMedia(m.media.id) : undefined;
            return data ? new Uint8Array(await data.arrayBuffer()) : null;
          },
        }),
      );
      if (!r.notes) throw new Error('No notes to export.');
      saveFile(new Blob(r.parts as Uint8Array<ArrayBuffer>[], { type: 'application/zip' }), notesZipName());
      say(`Exported ${r.notes} ${r.notes === 1 ? 'note' : 'notes'}${r.files ? ` and ${r.files} ${r.files === 1 ? 'file' : 'files'}` : ''}${r.missing ? ` (${r.missing} not on this device)` : ''}.`, 6000);
    } catch (err) {
      fail(err, 'Export failed.');
    } finally {
      noteExportBusy = false;
    }
  }

  let noteFilesInput: HTMLInputElement | undefined = $state();
  let noteDirInput: HTMLInputElement | undefined = $state();
  /** Can this browser pick a whole folder? (Phones mostly can't: a .zip or the files themselves work everywhere.) */
  const canPickFolder = typeof HTMLInputElement !== 'undefined' && 'webkitdirectory' in HTMLInputElement.prototype;
  /** Picked files, read and waiting for Import. */
  let noteImport = $state.raw<{ source: NoteSource; drafts: NoteDraft[] } | null>(null);
  let noteImportBusy = $state(false);
  let noteImportDone = $state(0);

  async function pickNotes(input: HTMLInputElement) {
    const files = [...(input.files ?? [])];
    input.value = '';
    if (!files.length) return;
    error = '';
    noteImportBusy = true;
    try {
      if (files.reduce((n, f) => n + f.size, 0) > 1024 * 1024 * 1024) throw new Error('That is too much to import at once (over 1 GB).');
      const picked = files.map((f) => ({
        path: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name,
        read: async () => new Uint8Array(await f.arrayBuffer()),
        mtime: f.lastModified,
      }));
      const r = await readNotePick(picked);
      if (!r.drafts.length) throw new Error('No notes found there (Markdown or text files, or a Google Keep export).');
      noteImport = r;
    } catch (err) {
      fail(err, 'Could not read that.');
    } finally {
      noteImportBusy = false;
    }
  }

  async function runNoteImport() {
    const job = noteImport;
    if (!job || noteImportBusy) return;
    noteImportBusy = true;
    noteImportDone = 0;
    error = '';
    try {
      // A picture of a note: shrunk and re-encoded like a picked photo (one this browser can't read is left out).
      const photo = async (bytes: Uint8Array, name: string): Promise<Attachment | null> => {
        const mime = imageMime(name);
        if (!mime) return null;
        try {
          const p = await prepareImage(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime }));
          const a: Attachment = { kind: 'image', data: p.data, mime: p.mime, w: p.w, h: p.h, thumb: p.thumb };
          return a.data.size <= chats.maxFile ? a : null;
        } catch {
          return null;
        }
      };
      const r = await holding('import', () => chats.importNotes(job.drafts, photo, (d) => (noteImportDone = d)));
      noteImport = null;
      menu = false;
      say(r.skipped ? `Imported ${r.added} notes (${r.skipped} were already here or empty).` : `Imported ${r.added} notes.`, 6000);
    } catch (err) {
      fail(err, 'Import failed.');
    } finally {
      noteImportBusy = false;
    }
  }

  // ---------- Notes: keeping them safe ----------
  // Notes live on my devices and in my backup only. A quiet line when there
  // is no backup, or the last one is over 7 days old (never with automatic
  // backups on). And once, on an iPhone or iPad in Safari: the site's storage
  // can be deleted after 7 days unused unless cha7 is on the Home Screen.
  const BACKUP_NUDGE_MS = 7 * 24 * 3600_000;
  const IOS_NOTE_KEY = 'notesIosWarned';
  /** Automatic backups are on (null: not read yet, so nothing shows). */
  let autoBackupOn = $state<boolean | null>(null);
  let iosWarn = $state(false);
  $effect(() => {
    if (!notes) return;
    void loadAutoBackup().then((cfg) => (autoBackupOn = cfg !== null), () => (autoBackupOn = false));
    if (isIOS() && !isInstalled()) {
      void kvGet<boolean>(IOS_NOTE_KEY)
        .then((seen) => (iosWarn = seen !== true))
        .catch(() => {});
    }
  });
  const backupNudge = $derived(
    notes && autoBackupOn === false && chats.status !== 'removed' && chats.messages.length > 0 && (!backedUpAt || Date.now() - backedUpAt > BACKUP_NUDGE_MS),
  );
  function hideIosWarn() {
    iosWarn = false;
    void kvSet(IOS_NOTE_KEY, true).catch(() => {});
  }

  // A message found by the search across all chats (the chat list): this chat goes to it.
  $effect(() => {
    const j = chats.jump;
    if (!j || j.peer !== chats.active || memoFor !== j.peer) return; // (once the chat has landed where it opens)
    chats.jump = null;
    notePage = null;
    if (listMode) notesView = 'chat';
    void tick().then(() => reveal(j.id));
  });

  // The log as rows: a message by itself, or the photos of one album as one grid (lib/group.ts).
  // `day`: the row starts a new day among the rows shown (the date line stands above it).
  const rows = $derived.by(() => {
    const out: { i: number; n: number; day: boolean }[] = [];
    let last = '';
    for (const r of logRows(chats.messages, chats.unreadFrom)) {
      const m = chats.messages[r.i];
      if (outOfView(m)) continue;
      const d = new Date(m.ts).toDateString();
      out.push({ ...r, day: d !== last });
      last = d;
    }
    return out;
  });

  // Full-screen photo. `album`: the photo is one of an album; the ids of its
  // photos that are on this device, and which one is showing.
  // `row`: the photo's message as it was when the photo opened, for a photo
  // outside the loaded part of the chat (opened from the media page).
  let viewer = $state<{ url: string; mime: string; id?: string; row?: Message; album?: { ids: string[]; at: number } } | null>(null);
  /**
   * The message of the open photo: its time and ticks show under the photo (in
   * the chat a photo has none), and Delete works on it. The loaded row when
   * the chat has it (it is kept up to date), else the one the viewer keeps.
   */
  const viewerMsg = $derived(viewer?.id ? (chats.messages.find((x) => x.id === viewer?.id) ?? viewer.row) : undefined);
  const viewerTick = $derived.by(() => {
    const m = viewerMsg;
    if (!m || !m.out || m.deleted || notes || m.imported) return null;
    const shown = statusOf(m);
    if (shown === 'failed') return { icon: 'warn' as const, read: false, label: 'Not sent' };
    if (shown === 'sending') return { icon: 'clock' as const, read: false, label: label(shown) };
    const st = shown === 'read' && !showRead ? 'delivered' : shown;
    return { icon: st === 'sent' ? ('check' as const) : ('check-double' as const), read: st === 'read', label: tickTitle(m, st) };
  });
  // The open photo keeps its data even if its bubble lets go of it meanwhile.
  $effect(() => {
    const u = viewer?.url;
    if (u) return chats.pinUrl(u);
  });

  /** Opens a photo full screen. `m`: its message; a photo of an album can then be swiped to the album's others. */
  function openViewer(url: string, mime: string, m?: Message) {
    const row = m?.al ? rows.find((r) => r.n > 1 && chats.messages.slice(r.i, r.i + r.n).some((x) => x.id === m.id)) : undefined;
    const items = row ? chats.messages.slice(row.i, row.i + row.n).filter((x) => x.media?.have) : [];
    const at = m ? items.findIndex((x) => x.id === m.id) : -1;
    const kept = m ? ($state.snapshot(m) as Message) : undefined;
    viewer = items.length > 1 && at >= 0 ? { url, mime, id: m?.id, row: kept, album: { ids: items.map((x) => x.id), at } } : { url, mime, id: m?.id, row: kept };
  }

  /** The media page, while open: a photo deleted from the viewer leaves its grid too. */
  let galleryView = $state<{ forget: (id: string) => void } | undefined>();

  /**
   * The viewer's delete: the photo's message is deleted for me (in my notes,
   * to the trash), like Delete for me in its menu, with the same undo bar. A
   * photo of an album: the viewer moves on to the album's next one (or the one
   * before, at the end); the last one closes it.
   */
  async function viewerDelete() {
    const v = viewer;
    const m = viewerMsg;
    if (!v || !m || viewerBusy) return;
    const ids = v.album ? v.album.ids.filter((id) => id !== m.id) : [];
    const at = Math.min(v.album?.at ?? 0, ids.length - 1);
    const md = ids.length ? chats.messages.find((x) => x.id === ids[at])?.media : undefined;
    viewerBusy = true;
    try {
      const url = md?.have ? await chats.holdUrl(md.id) : null;
      if (viewer === v) {
        if (url && md) {
          viewer = ids.length > 1 ? { url, mime: md.mime, id: ids[at], album: { ids, at } } : { url, mime: md.mime, id: ids[at] };
          await tick(); // the viewer holds it itself now
        } else {
          viewer = null;
          await tick(); // the viewer is closed and has let go of the file before the file is deleted
        }
      }
      if (url && md) chats.releaseUrl(md.id, url);
    } finally {
      viewerBusy = false;
    }
    galleryView?.forget(m.id);
    await delForMe(m);
  }

  let viewerBusy = false;
  /** The album's previous / next photo, read from this device (one at a time; the one before is let go). */
  async function viewerStep(dir: 1 | -1) {
    const v = viewer;
    if (!v?.album || viewerBusy) return;
    const at = v.album.at + dir;
    const md = chats.messages.find((x) => x.id === v.album!.ids[at])?.media;
    if (!md?.have) return;
    viewerBusy = true;
    try {
      const url = await chats.holdUrl(md.id);
      if (!url) return;
      if (viewer === v) {
        viewer = { url, mime: md.mime, id: v.album.ids[at], album: { ids: v.album.ids, at } };
        await tick(); // the viewer holds it itself now (the effect above)
      }
      chats.releaseUrl(md.id, url);
    } finally {
      viewerBusy = false;
    }
  }

  // ---------- Pinned message ----------
  // One per chat, in a bar under the header: a tap goes to the message, the x
  // unpins (for everyone in the chat). See Chats.pinMessage.
  const pin = $derived(c?.pinMsg);
  /** The pinned message when it is in the loaded part of the chat. */
  const pinLoaded = $derived(pin ? chats.messages.find((x) => x.id === pin.id) : undefined);
  /** Read from the database when it is not (`row` null: this device doesn't hold it). */
  let pinFetched = $state.raw<{ key: string; row: Message | null } | null>(null);
  const pinKey = $derived(c && pin ? `${c.pub} ${pin.id}` : '');
  $effect(() => {
    const key = pinKey;
    const pub = c?.pub;
    if (!key || !pub) {
      pinFetched = null;
      return;
    }
    if (pinLoaded || pinFetched?.key === key) return;
    void chats
      .pinnedMessage(pub)
      .then((row) => {
        if (pinKey === key) pinFetched = { key, row: row ?? null };
      })
      .catch(() => {});
  });
  const pinRow = $derived(pinLoaded ?? (pinFetched && pinFetched.key === pinKey ? pinFetched.row : undefined));
  /** One line of the pinned message (spoilers stay hidden), or that it isn't on this device. */
  const pinText = $derived(pinRow ? preview(pinRow) || 'Message' : pinRow === null ? 'Not on this device' : '');
  /** May this message be pinned here? Not where nothing can be sent, and not an imported message (it exists only on my devices). */
  const canPin = (m: Message) =>
    pinnable(m) && !m.imported && !m.rmd && !frozen && chats.status !== 'removed' && !!c && (notes || c.status === 'accepted');

  async function pinMsg(m: Message) {
    menuFor = null;
    error = '';
    try {
      await chats.pinMessage($state.snapshot(m) as Message);
    } catch (err) {
      fail(err, 'Could not pin it.');
    }
  }

  async function unpin() {
    if (!c) return;
    menuFor = null;
    error = '';
    try {
      await chats.unpinMessage(c.pub);
    } catch (err) {
      fail(err, 'Could not unpin it.');
    }
  }

  // ---------- Attach menu: photo or file, a contact, a location ----------
  let attOpen = $state(false);
  $effect(() => {
    if (!attOpen) return;
    const away = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest('.attwrap')) attOpen = false;
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation(); // only the menu closes
      attOpen = false;
    };
    addEventListener('pointerdown', away, true);
    addEventListener('keydown', esc, true);
    return () => {
      removeEventListener('pointerdown', away, true);
      removeEventListener('keydown', esc, true);
    };
  });

  // Share a contact: one of my contacts, as a card in this chat.
  /** The picker is open. */
  let sharing = $state(false);
  let shareWho = $state<string | null>(null);
  let shareBusy = $state(false);
  /** My contacts, without the person this chat is with (they know themselves). */
  const shareable = $derived(c ? chats.people.filter((p) => p.pub !== c.pub) : []);

  function openShare() {
    attOpen = false;
    error = '';
    shareWho = null;
    sharing = true;
  }

  async function shareGo() {
    if (!c || !shareWho || shareBusy) return;
    const reply = replyTo ? $state.snapshot(replyTo) : undefined;
    shareBusy = true;
    try {
      await chats.shareContact(c.pub, shareWho, reply);
      sharing = false;
      replyTo = null;
      stick = true;
    } catch (err) {
      sharing = false;
      fail(err, 'Could not share the contact.');
    } finally {
      shareBusy = false;
    }
  }

  const contactOf = (pub: string) => chats.contacts.find((x) => x.pub === pub && !x.group);
  /** The name on a contact card: mine for someone I know (a card can't rename my contacts), else the one that came with it. */
  function cardName(card: CardInfo): string {
    if (card.pub === myPub) return chats.myName;
    const known = contactOf(card.pub);
    return known && known.status !== 'request' ? displayName(known) : displayName({ alias: '', name: card.name, pub: card.pub });
  }
  let cardBusy = $state(false);
  /** "Add" on a card: the usual way of adding a contact, as from their link. Never by itself. */
  async function addCard(card: CardInfo) {
    if (cardBusy) return;
    error = '';
    cardBusy = true;
    try {
      // The card says where they live, if it is another server than mine: added there, like from their link.
      await chats.add(card.pub, card.name, card.h ?? '', card.hk ?? '');
      say(`${card.name || 'Contact'} added.`);
    } catch (err) {
      fail(err, 'Could not add the contact.');
    } finally {
      cardBusy = false;
    }
  }

  // Share a location: one reading of where this device is, then Send. Nothing is sent before that tap.
  let locDraft = $state.raw<{ st: 'asking' } | { st: 'ready'; loc: LocInfo } | { st: 'error'; msg: string } | null>(null);
  let locSeq = 0;
  const canLocate = locationSupported();
  /** Which maps link fits this device (lib/location.ts). */
  const mapsFor = mapsTarget(typeof navigator === 'undefined' ? '' : navigator.userAgent);

  async function askLocation() {
    attOpen = false;
    error = '';
    const seq = ++locSeq;
    locDraft = { st: 'asking' };
    try {
      const loc = await currentPosition();
      if (seq === locSeq) locDraft = { st: 'ready', loc };
    } catch (err) {
      if (seq === locSeq) locDraft = { st: 'error', msg: err instanceof Error ? err.message : "Couldn't find your position." };
    }
  }

  function cancelLocation() {
    locSeq++; // a reading still on its way is dropped
    locDraft = null;
  }

  async function sendLocation() {
    const d = locDraft;
    if (!c || d?.st !== 'ready') return;
    const reply = replyTo ? $state.snapshot(replyTo) : undefined;
    locDraft = null;
    replyTo = null;
    stick = true;
    try {
      await chats.sendLocation(c.pub, d.loc, reply);
    } catch (err) {
      fail(err, 'Send failed.');
    }
  }

  async function copyCoords(m: Message) {
    if (!m.loc) return;
    menuFor = null;
    try {
      await navigator.clipboard.writeText(coordsText(m.loc));
      say('Coordinates copied.');
    } catch {
      error = 'Copy failed.';
    }
  }

  // ---------- Albums in the log ----------
  /** The one status of an album of mine: the furthest-behind of its photos (failed, then sending, then the least far tick). */
  function albumStatus(items: Message[]): string {
    const order = ['failed', 'sending', 'sent', 'delivered', 'read'];
    let worst = order.length - 1;
    for (const x of items) worst = Math.min(worst, Math.max(0, order.indexOf(statusOf(x))));
    return order[worst];
  }
  function retryAlbum(items: Message[]) {
    for (const x of items) if (statusOf(x) === 'failed' || (x.mem && unreached(counts(x)).length)) void retry(x);
  }
  /** A press on a photo of an album: remember the pointer, and (touch) a long press opens that photo's menu. */
  function tileDown(e: PointerEvent, m: Message) {
    lastPointer = e.pointerType;
    suppressClick = false;
    if (e.pointerType !== 'mouse' && !selecting) armHold(e, m);
  }
  let flashId = $state<string | null>(null);

  // Delete-for-me undo (one message, or a whole selection)
  let undoMsgs = $state<Message[]>([]);
  let undoTimer: ReturnType<typeof setTimeout> | null = null;

  // Selection mode
  let selecting = $state(false);
  let picked = $state<string[]>([]);

  // In-chat search (the loaded window first, then the whole local history)
  let searching = $state(false);
  let query = $state('');
  let hitIndex = $state(0);
  let searchBox: HTMLInputElement | undefined = $state();
  /** Whole-history hits from IndexedDB, tagged with the query they answer. */
  let deep = $state<{ q: string; ids: string[] } | null>(null);
  let deepTimer: ReturnType<typeof setTimeout> | null = null;
  /** A whole-history scan is running (the count shows "…" until it lands). */
  let scanning = $state(false);
  /** Search starts at this many letters (one letter matches almost everything). */
  const MIN_QUERY = 2;
  /** The search term, or '' while it is shorter than MIN_QUERY. */
  const term = $derived.by(() => {
    const q = query.trim().toLowerCase();
    return q.length >= MIN_QUERY ? q : '';
  });
  const localMatches = $derived(
    (() => {
      const q = term;
      if (!q) return [] as string[];
      return chats.messages.filter((m) => searchHit(m, q)).map((m) => m.id);
    })(),
  );
  const matches = $derived(deep && term && deep.q === term ? deep.ids : localMatches);
  const hitSet = $derived(new Set(matches));
  /** The match the arrows are on, clamped when the list shrinks under it. */
  const hitId = $derived(matches[Math.min(hitIndex, matches.length - 1)] ?? null);
  const hitNo = $derived(matches.length ? Math.min(hitIndex, matches.length - 1) + 1 : 0);

  /** 24-hour clock, no AM/PM. */
  const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const day = (ts: number) => {
    const d = new Date(ts);
    const now = new Date();
    const y = new Date(now);
    y.setDate(now.getDate() - 1);
    if (d.toDateString() === now.toDateString()) return 'Today';
    if (d.toDateString() === y.toDateString()) return 'Yesterday';
    return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
  };
  // (Where a new day starts is worked out with the rows: `rows[n].day`.)

  // Visual runs: same sender, close in time, same day, nothing deleted. The
  // unread divider also splits a run so it never spans the "new" boundary.
  const startsRun = (i: number) => runStart(chats.messages, i) || chats.messages[i]?.id === chats.unreadFrom;
  const endsRun = (i: number) => runEnd(chats.messages, i) || chats.messages[i + 1]?.id === chats.unreadFrom;
  /**
   * A message that is only one emoji is drawn large: 1, else 0.
   * Text alone: a caption under a photo, a file, a contact or a place stays small.
   */
  const bigOf = (m: Message) => (m.text && !m.deleted && !m.once && !m.media && !m.card && !m.loc ? bigEmoji(m.text) : 0);
  /**
   * A photo or video by itself is drawn with no bubble, no time and no ticks
   * (the full-screen view shows them). A caption needs the bubble, and so do
   * a quote and "Forwarded" above it.
   */
  const bareMedia = (m: Message) =>
    (m.media?.kind === 'image' || m.media?.kind === 'video') && !m.deleted && !m.once && !m.text && !m.reply && !m.fwd;
  /** A bubble that must show its time and ticks even inside a run (sending or failed). */
  const needsMeta = (m: Message) => {
    // A reminder is set for it: the bell stands with the time.
    if (chats.reminderOf(m.peer, m.id)) return true;
    // Starred: the star stands with the time.
    if (m.starred && canStar(m)) return true;
    if (!m.out) return false;
    const st = statusOf(m);
    return st === 'sending' || st === 'failed' || (!!m.mem && (unreached(counts(m)).length > 0 || waitingFor(counts(m)).length > 0));
  };
  /** The edited message whose pencil was tapped: it says when (a mouse gets that as the tooltip). */
  let edShown = $state<string | null>(null);

  const label = (st: string) =>
    st === 'sending'
      ? chats.status === 'online' ? 'Sending' : 'Waiting for connection'
      : ({ sent: 'Sent', delivered: 'Delivered', read: 'Read' } as Record<string, string>)[st] ?? '';
  /** A receipt's time for the ticks: hours and minutes, with the day if it isn't today. */
  const when = (t: number) => {
    const d = new Date(t);
    return d.toDateString() === new Date().toDateString() ? time(t) : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time(t)}`;
  };
  /** What the ticks of my message say when pointed at: the status, and when the receipt came ("Read 21:07"; a group: "Read by 3 of 4 · last 21:07"). */
  const tickTitle = (m: Message, st: string) =>
    st !== 'sent' && st !== 'delivered' && st !== 'read'
      ? label(st)
      : m.mem && c?.group
        ? groupTickText(counts(m), showRead, when)
        : tickText(st, m.rc, when);
  /** What the pencil of an edited message says, on hover or tap. An imported message has no time of its edit. */
  const editedText = (m: Message) => (m.imported || !m.edited ? 'edited' : `edited ${when(m.edited)}`);
  // (A quote of a message this device does not have names nobody: see lib/once.ts `missingQuote`.)
  const authorName = (q: Quote) => (q.miss ? '' : q.author === myPub ? 'You' : grp ? chats.memberName(q.author, c?.pub) : c ? displayName(c) : '');
  /** A quote kept as "not on this device" whose message is here by now (it arrived after the reply): shown from that message. */
  const liveQuote = (q: Quote): Quote => {
    if (!q.miss) return q;
    const cur = chats.messages.find((x) => x.id === q.id);
    return cur && !cur.sys ? chats.quoteOf(cur) : q;
  };

  /** Messages that arrived while the reader was scrolled up (the "jump" pill). */
  let unseen = $state(0);
  let jumpedFor: string | null = null;
  let lastSeenId: string | null = null;
  /** Set while an undelivered message is re-inserted, so undo isn't counted as new. */
  let quietTail = false;
  /** Ignore scroll-driven auto-loading while the first render settles. */
  let settleUntil = 0;
  /**
   * The loaded window is being changed (a page added, rows dropped, another
   * part of the history loaded): a new last row is then not a new message,
   * and the list must not be pulled to the bottom.
   */
  let paging = 0;
  let trimTimer: ReturnType<typeof setTimeout> | null = null;

  // Scroll memory: the message at the top of the log when the reader leaves,
  // so reopening a chat resumes there instead of at the bottom.
  let scrollPub: string | null = null;
  let memoFor = $state<string | null>(null);
  let memoTop = $state<string | null>(null);
  let memoId: string | null = null;

  // Land on the first unread message, else the remembered position, else the newest.
  $effect(() => {
    const active = chats.active;
    const unread = chats.unreadFrom;
    if (!active || chats.messages.length === 0) return;
    if (jumpedFor === active || memoFor !== active) return; // wait for the saved position
    jumpedFor = active;
    lastSeenId = chats.messages.at(-1)?.id ?? null;
    settleUntil = Date.now() + 600;
    stick = !unread;
    const memo = unread ? null : memoTop;
    tick().then(() => {
      const el = unread ? log?.querySelector(`[data-id="${CSS.escape(unread)}"]`) : null;
      if (el) {
        el.scrollIntoView({ block: 'start' });
        return;
      }
      const saved = memo ? log?.querySelector(`[data-id="${CSS.escape(memo)}"]`) : null;
      if (saved) {
        stick = false;
        saved.scrollIntoView({ block: 'start' });
        return;
      }
      log?.scrollTo({ top: log.scrollHeight });
    });
  });

  $effect(() => {
    const pub = c?.pub;
    if (!pub || scrollPub === pub) return;
    scrollPub = pub;
    memoTop = null;
    memoFor = null;
    memoId = null;
    void kvGet<string>('scroll:' + pub)
      .then((id) => {
        if (scrollPub === pub) memoTop = id ?? null;
      })
      .catch(() => {})
      .finally(() => {
        if (scrollPub === pub) memoFor = pub;
      });
  });

  // Follow new messages, or count them while the reader is scrolled up.
  $effect(() => {
    const last = chats.messages.at(-1)?.id ?? null;
    if (!chats.active || !last || last === lastSeenId) return;
    const was = lastSeenId;
    lastSeenId = last;
    if (paging) return;
    if (quietTail) {
      quietTail = false;
      return;
    }
    if (!stick) {
      // Messages that waited on the server come as one update: count every row after the one that was newest.
      let i = chats.messages.length - 1;
      while (i >= 0 && chats.messages[i].id !== was) i--;
      unseen += i >= 0 ? chats.messages.length - 1 - i : 1;
      return;
    }
    tick().then(() => log?.scrollTo({ top: log.scrollHeight }));
  });

  // At the bottom, stay there when the messages already shown grow: the last
  // one edited to a longer text, a reaction added, a photo loaded, a quote
  // filled in. The effect above only follows a *new* last message. Changes to
  // the floating day label don't count (they come from scrolling itself).
  $effect(() => {
    const el = log;
    if (!el || typeof MutationObserver === 'undefined') return;
    let height = el.scrollHeight;
    const mo = new MutationObserver((records) => {
      if (records.every((r) => (r.target as Element).closest?.('.floatday') ?? r.target.parentElement?.closest('.floatday'))) return;
      const grew = el.scrollHeight > height;
      height = el.scrollHeight;
      if (grew && stick && !paging && Date.now() > settleUntil) el.scrollTop = el.scrollHeight;
    });
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    return () => mo.disconnect();
  });

  // ---------- Floating day label ----------
  // The day separators stay in the flow of the chat. One label floats at the
  // top of the log and shows the day of the messages under it: the last
  // separator that reached (or passed) the top. Hidden while that day is today. Never more than one, so labels
  // can't pile up. Cheap: a binary search over the separators, at most once
  // per frame while scrolling.
  let floatDay = $state<number | null>(null);
  let floatFrame = 0;

  function updateFloatDay() {
    floatFrame = 0;
    if (!log) return;
    const seps = log.querySelectorAll<HTMLElement>('li.day');
    // Where the floating label sits (4px under the log's top edge).
    const line = log.getBoundingClientRect().top + 4.5;
    let lo = 0;
    let hi = seps.length; // -> the first separator still below the line
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (seps[mid].getBoundingClientRect().top <= line) lo = mid + 1;
      else hi = mid;
    }
    const ts = lo > 0 ? Number(seps[lo - 1].dataset.ts) : NaN;
    // Only for older days: it helps someone scrolling back through the past,
    // and "Today" over today's messages would just be noise.
    floatDay = Number.isFinite(ts) && new Date(ts).toDateString() !== new Date().toDateString() ? ts : null;
  }

  function queueFloatDay() {
    floatFrame ||= requestAnimationFrame(updateFloatDay);
  }

  // Messages added, removed or paged in, or another chat: the label may change without a scroll.
  $effect(() => {
    void chats.messages.length;
    void chats.active;
    tick().then(queueFloatDay);
  });

  // The keyboard opening (or anything else) makes the message list shorter:
  // keep the bottom where it was, so the last message stays in view instead
  // of ending up under the keyboard.
  // Restores the distance to the bottom in both directions, so opening and
  // closing the keyboard (or the reply bar, a longer draft…) never drifts.
  // Not while a chat is still landing on its first unread or remembered message.
  let bottomGap = 0;
  /** Where the list was at its last scroll event. */
  let lastTop = 0;
  $effect(() => {
    const el = log;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let h = el.clientHeight;
    const ro = new ResizeObserver(() => {
      const nh = el.clientHeight;
      if (nh !== h && (stick || Date.now() > settleUntil)) el.scrollTop = el.scrollHeight - nh - (stick ? 0 : bottomGap);
      h = nh;
    });
    ro.observe(el);
    return () => ro.disconnect();
  });

  function onScroll() {
    if (!log) return;
    queueFloatDay();
    const gap = log.scrollHeight - log.scrollTop - log.clientHeight;
    // Scrolling the list closes the message menu. Not the list moving by itself:
    // right after the menu opened, or staying at the bottom while something grows.
    // Nor while an emoji is being typed into the menu's picker: a phone's keyboard coming up moves the list.
    if (menuFor && Date.now() - menuOpenedAt > 300 && Math.abs(log.scrollTop - lastTop) > 4 && Math.abs(gap - bottomGap) > 4 && !typingInMenu()) menuFor = null;
    lastTop = log.scrollTop;
    bottomGap = gap;
    // The end of a window that stops before the newest message is not "the bottom".
    stick = bottomGap < 80 && !chats.hasNewer;
    if (stick) {
      if (unseen) unseen = 0;
      memoId = null;
    } else {
      memoId = topmostVisible();
    }
    const settled = !paging && jumpedFor === chats.active && Date.now() > settleUntil;
    if (settled && chats.hasOlder && log.scrollTop < 120) void loadOlder();
    else if (settled && chats.hasNewer && gap < 120) void loadNewer();
    if (stick && chats.canTrim) queueTrim();
  }

  /** Id of the first message mostly visible at the top of the log. */
  function topmostVisible(): string | null {
    if (!log) return null;
    const top = log.getBoundingClientRect().top;
    for (const el of log.querySelectorAll<HTMLElement>('li[data-id]')) {
      if (el.getBoundingClientRect().bottom > top + 4) return el.dataset.id ?? null;
    }
    return null;
  }

  /**
   * Changes the loaded window (rows added or dropped at either end) without
   * moving what the reader sees: a row that is visible right before the change
   * (`mark`) is put back where it was.
   */
  async function paged<T>(change: (mark: () => void) => T | Promise<T>): Promise<T> {
    const el = log;
    const at: { row: Element | null; top: number } = { row: null, top: 0 };
    const mark = () => {
      const id = el ? topmostVisible() : null;
      at.row = id && el ? el.querySelector(`li[data-id="${CSS.escape(id)}"]`) : null;
      at.top = at.row?.getBoundingClientRect().top ?? 0;
    };
    paging++;
    try {
      const out = await change(mark);
      await tick();
      if (el && at.row?.isConnected) {
        const moved = at.row.getBoundingClientRect().top - at.top;
        if (moved) el.scrollTop += moved;
      }
      return out;
    } finally {
      paging--;
    }
  }

  /** Prepends a page of history without moving the message the reader is on. */
  async function loadOlder() {
    if (!log || paging || chats.loadingOlder || !chats.hasOlder) return;
    await paged((mark) => chats.loadOlder(mark));
  }

  /** Appends the next page when the window stops before the newest message. */
  async function loadNewer() {
    if (!log || paging || chats.loadingNewer || !chats.hasNewer) return;
    await paged((mark) => chats.loadNewer(mark));
    onScroll(); // the real bottom may be reached now
  }

  // Back at the newest message after reading far up: the rows above the newest
  // page are dropped from memory. Only once scrolling has come to rest, so
  // nothing moves under the finger.
  function queueTrim() {
    if (trimTimer) clearTimeout(trimTimer);
    trimTimer = setTimeout(() => {
      trimTimer = null;
      // Not while messages are being picked: a pick must not vanish with its row.
      if (!log || !stick || paging || selecting || !chats.canTrim) return;
      void paged((mark) => chats.trimToLatest(mark));
    }, 500);
  }

  $effect(() => () => {
    if (trimTimer) clearTimeout(trimTimer);
  });

  async function jumpLatest() {
    stick = true;
    unseen = 0;
    if (chats.hasNewer) {
      // The window stops before the newest message: load the newest page instead of scrolling there.
      paging++;
      try {
        await chats.loadLatest();
        await tick();
      } finally {
        paging--;
      }
      lastSeenId = chats.messages.at(-1)?.id ?? null;
      settleUntil = Date.now() + 400;
      log?.scrollTo({ top: log.scrollHeight });
      return;
    }
    lastSeenId = chats.messages.at(-1)?.id ?? null;
    log?.scrollTo({ top: log.scrollHeight, behavior: 'smooth' });
  }

  // ---------- Drafts ----------
  // The composer survives leaving the chat and reloading the app.

  let draftPub: string | null = null;
  let draftReady = false;
  let draftTimer: ReturnType<typeof setTimeout> | null = null;

  $effect(() => {
    const pub = c?.pub;
    if (!pub || draftPub === pub) return;
    draftPub = pub;
    draftReady = false;
    draft = '';
    let given: File[] = [];
    if (sharedIn?.peer === pub) {
      // What was shared comes first: its text is the message (it takes the place of a draft saved for this chat).
      // With files, the text becomes their caption, which is one line.
      const s = sharedIn;
      sharedIn = null;
      const text = cleanLinks(s.text);
      if (text) draft = s.files.length ? joinLines(text) : text;
      given = s.files;
    }
    // A voice message left here when the chat was closed: back in the small player.
    void takeVoiceDraft(pub)?.then((v) => {
      if (!v || gone || draftPub !== pub || voiceRec.pub === pub) return;
      dropVoice();
      voicePos = 0;
      voice = { ...v, url: URL.createObjectURL(v.data) };
    });
    void kvGet<string>('draft:' + pub)
      .then((saved) => {
        if (draftPub !== pub) return;
        if (saved && !draft) draft = saved;
      })
      .catch(() => {})
      .finally(() => {
        if (gone || draftPub !== pub) return;
        draftReady = true;
        // Only now: the draft saved for this chat becomes their caption.
        giveFiles(given);
      });
  });

  $effect(() => {
    const pub = draftPub;
    const text = draft;
    if (!pub || !draftReady || editing) {
      if (draftTimer) {
        clearTimeout(draftTimer);
        draftTimer = null;
      }
      return;
    }
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      draftTimer = null;
      if (text) void kvSet('draft:' + pub, text);
      else void kvDel('draft:' + pub);
    }, 400);
  });

  // Something typed, picked, recorded or being prepared here: an automatic
  // update reload would lose it, so it waits (lib/update.svelte.ts).
  $effect(() => {
    const busy =
      draft.trim() !== '' || !!editing || !!replyTo ||
      !!pending || !!album || !!photoInEdit || preparing || !!prepProgress || shrinking !== null || videoProgress !== null || !!videoOffer ||
      recording || !!voice || !!locDraft || !!photoOffer ||
      !!importing || importBusy || !!forwarding || fwdBusy || sharing || shareBusy || cardBusy || gBusy || selecting || qrScan;
    if (busy) return holdReload('chat');
  });

  onDestroy(() => {
    if (floatFrame) cancelAnimationFrame(floatFrame);
    // Leaving the chat stops a video that is being prepared for it.
    videoAbort?.abort();
    // A running recording goes on without this view (lib/voicerec.svelte.ts):
    // the microphone stays open, and reopening the chat shows it again.
    // Still waiting for the microphone: nothing to keep, the question ends here.
    gone = true;
    if (draftPub && voiceRec.pub === draftPub && !voiceRec.live) cancelVoiceRec();
    if (draftTimer) clearTimeout(draftTimer);
    if (undoTimer) clearTimeout(undoTimer);
    if (deepTimer) clearTimeout(deepTimer);
    clearHold();
    // A file picked but never sent: its preview URL would keep the whole file in memory.
    if (pending) URL.revokeObjectURL(pending.url);
    // A recording kept to listen to, never sent: this chat's voice draft (the player lets go of it). A position still being found: dropped.
    // Not for a chat that was deleted: nothing would ever take that draft.
    if (voice && draftPub && chats.contacts.some((x) => x.pub === draftPub)) keepVoiceDraft(draftPub, Promise.resolve({ data: voice.data, mime: voice.mime, dur: voice.dur, ...(voice.wave ? { wave: voice.wave } : {}) }));
    dropVoice();
    locSeq++;
    // Leaving mid-read: remember where, so reopening resumes there.
    // (Not for a chat that was just deleted: its place and its draft went with it.)
    if (scrollPub && chats.deletedChat !== scrollPub) {
      if (memoId) void kvSet('scroll:' + scrollPub, memoId);
      else void kvDel('scroll:' + scrollPub);
    }
    if (!draftPub || !draftReady || editing || chats.deletedChat === draftPub) return;
    // (Left with a file in the preview: its caption is what was typed.)
    const typed = draft || caption;
    if (typed) void kvSet('draft:' + draftPub, typed);
    else void kvDel('draft:' + draftPub);
  });

  /** Typing at the end of the message box: its last line stays in view (the box scrolls inside once it is at its cap). */
  const caretAtEnd = (el: HTMLTextAreaElement) => document.activeElement === el && el.selectionStart >= el.value.length;
  /**
   * Keeps the message box in what is visible (the visual viewport: above the
   * on-screen keyboard). The CSS cap is a share of that height; if the chat
   * still doesn't fit (a quote over the box, a pinned bar, a small phone), the
   * box gives up the rest, down to about two lines, and scrolls inside.
   */
  function fitBox() {
    const el = box;
    if (!el) return;
    el.style.maxHeight = '';
    const vv = window.visualViewport;
    const form = el.closest('form');
    // (Pinch zoom also makes the visible area smaller: the layout is left alone then.)
    if (!vv || !form || Math.abs(vv.scale - 1) > 0.01) return;
    const over = form.getBoundingClientRect().bottom - (vv.offsetTop + vv.height);
    if (over > 0.5) el.style.maxHeight = `${Math.max(44, el.offsetHeight - Math.ceil(over) - 6)}px`;
  }
  $effect(() => {
    void draft;
    // What stands over the box takes room too.
    void editing;
    void replyTo;
    if (!box) return;
    const top = box.scrollTop;
    box.style.height = 'auto';
    box.style.height = `${box.scrollHeight + 2}px`;
    fitBox();
    box.scrollTop = caretAtEnd(box) ? box.scrollHeight : top;
  });
  // The on-screen keyboard opens or closes: fitted again, and the line being typed is brought back into view.
  $effect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const fit = () => {
      fitBox();
      if (box && caretAtEnd(box)) box.scrollTop = box.scrollHeight;
    };
    vv.addEventListener('resize', fit);
    return () => vv.removeEventListener('resize', fit);
  });

  $effect(() => {
    if (menu && c) {
      if (aliasFor !== c.pub) alias = c.alias;
      aliasFor = c.pub;
      if (c.group) {
        if (gnameFor !== c.pub) gname = c.name;
        gnameFor = c.pub;
      } else {
        const pub = c.pub;
        // Never the number of the chat that was open before: it is shown, and scanned against, only once it is this chat's.
        // Worked out once per chat, not again with every message or receipt while the page is open.
        if (safetyFor !== pub) {
          safetyFor = pub;
          safety = '';
          qrScan = false;
          void safetyNumber(myPub, pub).then((s) => safetyFor === pub && (safety = s));
          void hasCamera().then((y) => (canScan = y));
        }
      }
    } else if (!menu) {
      qrScan = false;
      gnameFor = null;
      aliasFor = null;
      safetyFor = '';
      gConfirm = null;
      confirmLeave = false;
    }
  });

  /** "Mute" was pressed: for how long (MuteSheet.svelte). */
  let muteFor = $state.raw<{ pub: string; now: number } | null>(null);

  // ---------- The phone's back gesture over the chat (lib/backstack.ts) ----------
  // A page open over the chat (a photo, a note, the gallery, the chat's info,
  // the P2P pages) is one more step in the browser's history: back closes the
  // top one, in the same order as Esc, and the chat stays open. Something
  // still open under it (or a note that could not be saved) gets a step again.
  const overChat = $derived(!!(onceShown || (p2pHere && p2pOpen && !nearSetup) || viewer || notePage || gallery || p2pNear || p2pInfo || menu || muteFor));
  let layerGen = $state(0);
  function closeTop() {
    if (muteFor) muteFor = null;
    else if (onceShown) onceShown = null;
    else if (p2pHere && p2pOpen && !nearSetup) p2pOpen = false;
    else if (viewer) viewer = null;
    else if (notePage) notePageEl?.requestClose(); // (saves what is being typed first)
    else if (gallery) (gallery = false), (galleryClean = false);
    else if (p2pNear) p2pNear = false;
    else if (p2pInfo) p2pInfo = false;
    else if (menu) menu = false;
  }
  $effect(() => {
    void layerGen;
    if (!overChat) return;
    const release = openLayer(() => {
      closeTop();
      layerGen++;
    });
    // Closed by a button, Esc or another chat opening: its step goes too. (Closed by back, or by the chat
    // closing, it is gone from the stack already and this does nothing.)
    return release;
  });

  function onKeyWindow(e: KeyboardEvent) {
    const p2pShown = p2pHere && p2pOpen && !nearSetup;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      if (viewer || onceShown || p2pShown || menu || p2pInfo || p2pNear || gallery || notePage) return; // a full page is open: no search underneath
      e.preventDefault();
      openSearch();
      return;
    }
    if (e.key !== 'Escape') return;
    if (onceShown) onceShown = null; // the view-once message is gone with it
    else if (p2pShown) p2pOpen = false; // back to the normal chat; the P2P chat stays connected
    else if (viewer) viewer = null;
    else if (notePage) notePageEl?.requestClose(); // (saves what is being typed first)
    else if (sharing) sharing = shareBusy;
    else if (locDraft) cancelLocation();
    else if (picker !== null) picker = null;
    else if (gallery) gallery = false;
    else if (p2pNear) p2pNear = false; // a code that was showing is dropped with the page
    else if (p2pInfo) p2pInfo = false;
    else if (menu) menu = false;
    else if (searching) closeSearch();
    else if (forwarding) forwarding = fwdBusy ? forwarding : null;
    else if (selecting) endSelect();
    else if (pending || album) discardPending();
    else if (voice) dropVoice();
    else if (editing) cancelEdit();
    else if (replyTo) replyTo = null;
    else onBack();
  }

  const fail = (err: unknown, fallback: string) => (error = err instanceof Error ? err.message : fallback);

  // ---------- Export and clear ----------

  function saveFile(blob: Blob, name: string) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    // A minute, as for a backup file: Safari on iPhone asks "Download?" first, and the answer may take a while.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  async function exportChat(kind: 'txt' | 'json') {
    if (!c) return;
    error = '';
    try {
      // (Disappearing messages that are due but not swept yet are left out.)
      const now = clockNow();
      const all = (await listMessages(c.pub, 100_000)).filter((m) => !isExpired(m, now));
      const name = displayName(c);
      // A group chat: each message under its sender's name, and the lines about the group as text.
      // (A 1:1 chat has one kind of line too: the disappearing-messages timer was changed.)
      const group = { member: (p: string) => (p === myPub ? chats.myName : chats.memberName(p, c.pub)), sys: sysLine, solo: !c.group };
      const data =
        kind === 'txt' ? chatToText(all, name, chats.myName, undefined, group) : chatToJson(all, name, chats.myName, undefined, group);
      saveFile(
        new Blob([data], { type: kind === 'txt' ? 'text/plain;charset=utf-8' : 'application/json' }),
        exportName(name, kind),
      );
    } catch (err) {
      fail(err, 'Export failed.');
    }
  }

  async function clearHistory() {
    if (!c) return;
    error = '';
    try {
      await chats.clearHistory(c.pub);
      confirmClear = false;
      deep = null;
      hitIndex = 0;
      unseen = 0;
      stick = true;
      memoId = null;
      await tick();
      log?.scrollTo({ top: 0 });
    } catch (err) {
      fail(err, 'Could not clear the history.');
    }
  }

  // ---------- Remind me and Send later (lib/remind.ts, lib/held.ts) ----------
  // Both are sealed here and held by my own inbox until their time: a reminder
  // arrives in my notes as an unread message, a scheduled message goes to the
  // contact. The time is picked in one sheet (TimeSheet.svelte).

  /**
   * The time sheet is open: for a reminder of a message (`remind`), for the
   * text in the box as a scheduled message (`later`), for another time of a
   * scheduled message (`retime`), or for the reminder a note's own text asks
   * for (`typed`: only the chip changes, nothing is set before the note is sent).
   */
  let timeSheet = $state.raw<
    | { kind: 'remind'; target: { peer: string; id: string }; q: Quote; current: number }
    | { kind: 'later' }
    | { kind: 'retime'; id: string; current: number }
    | { kind: 'typed'; current: number }
    | { kind: 'arm'; current: number }
    | null
  >(null);
  /**
   * "Send later…" picked before anything was typed: the time is kept here
   * (for this chat), a chip above the box shows it, and the next Send
   * schedules the message instead of sending it. × on the chip drops it.
   */
  let laterArm = $state.raw<{ pub: string; at: number } | null>(null);
  /** The time when the sheet opened (the app's clock): its choices are worked out from it. */
  let sheetNow = $state(0);
  /** The list that is open: my reminders ('rem'), or the messages scheduled in this chat ('later'). */
  let heldList = $state<'rem' | 'later' | null>(null);
  /** The messages scheduled in this chat that still wait. */
  const laterHere = $derived(c ? chats.scheduledFor(c.pub) : []);
  /** Send later: a chat with one person I can write to. Not my notes, not a group. */
  const canLater = $derived(chats.canSchedule(c) && !frozen);
  /** The time "Send later…" armed for this chat (0: none). */
  const armedAt = $derived(laterArm && c && laterArm.pub === c.pub && canLater && !editing ? laterArm.at : 0);
  /** If no device of mine can be woken, the reminder is only seen when cha7 is opened: the sheet says so. */
  const wakeHint = $derived.by(() => {
    if (!chats.devices.length || chats.devices.some((d) => d.push)) return '';
    const brave = typeof navigator !== 'undefined' && !!(navigator as Navigator & { brave?: unknown }).brave && /Android/i.test(navigator.userAgent);
    return brave ? "Brave on Android can't wake cha7. The reminder shows in Notes when you open cha7." : 'Notifications are off. The reminder shows in Notes when you open cha7.';
  });

  /** "Remind me" on a message (a reminder that arrived: again, for the message it was about). */
  function openRemind(m: Message) {
    menuFor = null;
    const target = m.rmd ? { peer: m.rmd.peer, id: m.rmd.id } : { peer: m.peer, id: m.id };
    const q = m.rmd ? m.reply : chats.quoteOf($state.snapshot(m) as Message);
    if (!q) return;
    sheetNow = clockNow();
    timeSheet = { kind: 'remind', target, q: $state.snapshot(q) as Quote, current: chats.reminderOf(target.peer, target.id)?.at ?? 0 };
  }

  /** "Send later…": the text in the box, at a time to pick. */
  function openLater() {
    attOpen = false;
    if (!c || !canLater || editing) return;
    if (!draft.trim()) {
      // Nothing typed yet: the time first, the message after (the chip keeps the time).
      sheetNow = clockNow();
      timeSheet = { kind: 'arm', current: armedAt };
      return;
    }
    if (longText(draft)) {
      error = 'Message is over 10 KB.';
      return;
    }
    error = '';
    sheetNow = clockNow();
    timeSheet = { kind: 'later' };
  }

  /** A time was picked in the sheet. Throws with a line the sheet shows (it stays open). */
  async function pickTime(minute: number) {
    const s = timeSheet;
    if (!s || !c) return;
    if (s.kind === 'typed') {
      typedAt = minute;
    } else if (s.kind === 'arm') {
      laterArm = { pub: c.pub, at: minute };
      say(`Now write the message. Send schedules it for ${whenText(minute, clockNow())}.`);
    } else if (s.kind === 'remind') {
      const at = await chats.setReminder(s.target, s.q, minute);
      say(`Reminder set: ${whenText(at, clockNow())}`);
    } else if (s.kind === 'retime') {
      const at = await chats.changeLater(s.id, { minute });
      say(`Scheduled for ${whenText(at, clockNow())}`);
    } else {
      const reply = replyTo ? ($state.snapshot(replyTo) as Quote) : undefined;
      const at = await chats.sendLater(c.pub, draft, minute, reply);
      draft = '';
      replyTo = null;
      mq = null;
      void kvDel('draft:' + c.pub);
      say(`Scheduled for ${whenText(at, clockNow())}`);
    }
    timeSheet = null;
  }

  async function removeRemind() {
    const s = timeSheet;
    if (s?.kind !== 'remind') return;
    await chats.removeReminder(s.target.peer, s.target.id);
    timeSheet = null;
    say('Reminder removed.');
  }

  /** "Change time" in one of the lists. */
  async function heldTime(o: { rem?: Reminder; id?: string; at: number }) {
    sheetNow = clockNow();
    if (o.id) {
      timeSheet = { kind: 'retime', id: o.id, current: o.at };
      return;
    }
    if (!o.rem) return;
    const q = await chats.quoteFor(o.rem.peer, o.rem.id);
    if (!q) {
      error = 'That message is no longer on this device.';
      return;
    }
    timeSheet = { kind: 'remind', target: { peer: o.rem.peer, id: o.rem.id }, q, current: o.rem.at };
  }

  /** Goes to a message a reminder is about: a note of mine, or a message in another chat (that chat opens at it). */
  function goTo(peer: string, id: string) {
    if (!c) return;
    if (peer === c.pub) {
      const row = chats.messages.find((x) => x.id === id);
      if (notes && row && !row.sys && !row.deleted && !row.rmd) openNote(id);
      else void reveal(id);
      return;
    }
    if (!chats.contacts.some((x) => x.pub === peer)) {
      error = 'That chat is no longer on this device.';
      return;
    }
    chats.jump = { peer, id };
    onOpenChat(peer);
  }

  /** The quote of a reminder that arrived: the message as it is now if it is on screen, else as it was when I set the reminder. */
  const remindedQuote = (m: Message): Quote | undefined => {
    const t = m.rmd;
    const cur = t && t.peer === c?.pub ? chats.messages.find((x) => x.id === t.id) : undefined;
    return cur && !cur.deleted ? chats.quoteOf(cur) : m.reply;
  };
  /** Where that message is: "Note", or the chat's name. */
  const remindedFrom = (m: Message): string => {
    const peer = m.rmd?.peer;
    if (!peer || peer === myPub) return 'Note';
    const x = chats.contacts.find((k) => k.pub === peer);
    return x ? displayName(x) : 'Another chat';
  };

  async function copyReminder(m: Message) {
    menuFor = null;
    try {
      await navigator.clipboard.writeText(remindedQuote(m)?.snippet ?? '');
    } catch {
      error = 'Copy failed.';
    }
  }

  /** A reminder that arrived is no note: Delete removes it at once, on all my devices (no trash). */
  async function delReminder(m: Message) {
    menuFor = null;
    try {
      await chats.deleteForMe($state.snapshot(m) as Message);
    } catch (err) {
      fail(err, 'Delete failed.');
    }
  }

  // The typed form in my notes: a note whose first line starts with "remind me"
  // and names a time (lib/remind.ts). The chip above the box shows what was
  // understood; a tap on it sets another time, the x makes it a plain note.
  let typedOff = $state(false);
  let typedAt = $state(0);
  const typed = $derived(notes && !editing && !replyTo && !typedOff && /^\s*remind me/i.test(draft.slice(0, 40)) ? parseRemind(draft, clockNow()) : null);
  $effect(() => {
    if (draft.trim()) return;
    typedOff = false;
    typedAt = 0;
  });

  /** Sends the note, then sets the reminder its text asked for. */
  async function sendWithReminder(text: string, minute: number) {
    const row = await chats.addNote(text);
    try {
      const at = await chats.setReminder({ peer: row.peer, id: row.id }, chats.quoteOf(row), minute);
      say(`Reminder set: ${whenText(at, clockNow())}`);
    } catch (err) {
      error = `The note is saved. The reminder was not set: ${err instanceof Error ? err.message : 'set it from the note’s menu.'}`;
    }
  }

  // ---------- Sending ----------

  async function send(e: SubmitEvent) {
    e.preventDefault();
    if (!c) return;
    error = '';
    chats.error = '';
    stick = true;
    if (editing) {
      const m = editing;
      try {
        await chats.edit(m, draft);
        cancelEdit();
      } catch (err) {
        fail(err, 'Edit failed.');
      }
      return;
    }
    if (!draft.trim()) return;
    // A time picked with "Send later…" first: this Send schedules the message.
    if (armedAt) {
      if (onceOn && canOnce) {
        error = "View once can't be scheduled. Turn it off, or remove the time.";
        return;
      }
      if (longText(draft)) {
        error = 'Message is over 10 KB.';
        return;
      }
      const reply = replyTo ? ($state.snapshot(replyTo) as Quote) : undefined;
      try {
        const at = await chats.sendLater(c.pub, draft, armedAt, reply);
        draft = '';
        replyTo = null;
        mq = null;
        laterArm = null;
        void kvDel('draft:' + c.pub);
        say(`Scheduled for ${whenText(at, clockNow())}`);
      } catch (err) {
        // The text stays in the box (a time that passed meanwhile, no connection): pick another time or send it now.
        fail(err, 'Could not schedule it.');
      }
      return;
    }
    // A todo list (my notes): each line typed becomes a task.
    const text = todoOn && notes ? todoText(draft) : draft;
    // Too long for one message: nothing is sent or cleared, the composer asks whether it should go as a text file.
    // (Not in my notes: there a long text is simply a long note, up to 1 MB.)
    const long = notes ? null : longText(text);
    if (long) {
      longAsk = { pub: c.pub, draft, ask: long.ask };
      return;
    }
    if (notes && text.length * 3 > MAX_NOTE_BYTES && new TextEncoder().encode(cleanLinks(text)).length > MAX_NOTE_BYTES) {
      error = 'A note can be at most 1 MB of text.';
      return;
    }
    const wasTodo = todoOn;
    todoOn = false;
    // My notes, the typed form ("remind me … in 8 days"): the time the chip shows (read before the box is cleared).
    const remindAt = typed && !('far' in typed) ? typedAt || typed.at : 0;
    // Snapshot: a live $state proxy cannot be stored in IndexedDB.
    const reply = replyTo ? $state.snapshot(replyTo) : undefined;
    const once = takeOnce();
    const to = c.pub;
    const typedText = draft;
    draft = '';
    replyTo = null;
    mq = null;
    void kvDel('draft:' + to);
    try {
      if (remindAt) await sendWithReminder(text, remindAt);
      else await chats.send(to, text, reply, false, namedIn(text), once);
    } catch (err) {
      fail(err, 'Send failed.');
      // Not sent: the text and the quote come back, into the chat they were typed in and only while its box is still empty.
      if (!gone && c?.pub === to) {
        if (draft || editing) return;
        draft = typedText;
        if (!replyTo && reply) replyTo = reply;
        todoOn = wasTodo;
        if (once && canOnce) onceOn = true;
      } else if (chats.contacts.some((x) => x.pub === to)) {
        // Another chat is open by now: the text waits as that chat's draft, unless one was written since.
        void kvUpdate<string>('draft:' + to, (saved) => saved || typedText).catch(() => {});
      }
    }
  }

  // ---------- A text too long for one message ----------
  // Over 10 KB a text can't go as a message (lib/longtext.ts): the composer
  // asks, and "Send as file" sends it as note.txt the way a picked file goes.

  /** The question, for the chat and the draft it was asked about. */
  let longAsk = $state.raw<{ pub: string; draft: string; ask: string } | null>(null);
  /** Shown only while that draft is still in the box: typing on, or starting an edit, takes the question away. */
  const longShown = $derived(longAsk && c && longAsk.pub === c.pub && longAsk.draft === draft && !editing ? longAsk : null);
  let longBusy = $state(false);

  /** "Send as file": the text as note.txt, with the reply quote if one is set. The draft goes only once the file is queued. */
  async function sendLongAsFile() {
    const asked = longShown;
    if (!asked || !c || longBusy) return;
    const to = c.pub;
    const long = longText(todoOn && notes ? todoText(asked.draft) : asked.draft);
    if (!long) {
      longAsk = null;
      return;
    }
    error = '';
    chats.error = '';
    longBusy = true;
    try {
      // Like any picked file: its bytes as they are, within the size limit of this instance.
      const a = fitsHere(fileAttachment(noteFile(long.text)));
      // Snapshot: a live $state proxy cannot be stored in IndexedDB.
      const reply = replyTo ? $state.snapshot(replyTo) : undefined;
      // Only queued here (kept on this device, in the outbox); the upload starts below.
      await chats.sendMedia(to, a, '', reply, false, undefined, onceOn && canOnce, undefined, false);
      longAsk = null;
      onceOn = false;
      todoOn = false;
      stick = true;
      if (draft === asked.draft) {
        draft = '';
        replyTo = null;
        mq = null;
        void kvDel('draft:' + to);
      }
      void chats.flushOutbox().catch(() => {});
    } catch (err) {
      fail(err, 'Send failed.');
    } finally {
      longBusy = false;
    }
  }

  async function retry(m: Message) {
    error = '';
    chats.error = '';
    try {
      await chats.retry(m);
    } catch (err) {
      fail(err, 'Send failed.');
    }
  }

  /** Phones and tablets: Enter makes a new line; the send button sends. */
  const touchKeyboard = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

  // Opening a chat puts the cursor in the message box, ready to type. Not on
  // touch screens: there it would pop the keyboard up over the chat.
  let focusedFor: string | null = null;
  $effect(() => {
    const active = chats.active;
    if (!active || active === focusedFor || touchKeyboard) return;
    focusedFor = active;
    void tick().then(() => {
      if (chats.active === active && !box?.disabled) box?.focus({ preventScroll: true });
    });
  });

  function onKey(e: KeyboardEvent) {
    // Ctrl+Enter (Cmd+Enter on a Mac) always sends, also where Enter alone makes a new line.
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
      e.preventDefault();
      (e.currentTarget as HTMLTextAreaElement).form?.requestSubmit();
      return;
    }
    // The @mention list is open: arrows move in it, Enter or Tab takes one, Esc closes it.
    if (mq && mentionList.length && !e.isComposing) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        mIndex = (mIndex + (e.key === 'ArrowDown' ? 1 : mentionList.length - 1)) % mentionList.length;
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pickMention(mentionList[Math.min(mIndex, mentionList.length - 1)]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation(); // not "back to the chat list"
        mq = null;
        return;
      }
    }
    // isComposing: Enter confirms a word in Chinese/Japanese/Korean input, it doesn't send.
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !touchKeyboard) {
      e.preventDefault();
      (e.currentTarget as HTMLTextAreaElement).form?.requestSubmit();
      return;
    }
    // Arrow Up in an empty box edits your last message (if it can still be edited).
    if (e.key === 'ArrowUp' && !draft && !editing && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !e.isComposing) {
      let last: Message | undefined;
      for (let i = chats.messages.length - 1; i >= 0 && !last; i--) if (chats.messages[i].out && !chats.messages[i].deleted) last = chats.messages[i];
      if (!last || !chats.canEdit(last) || frozen) return;
      e.preventDefault();
      startEdit(last);
      // Cursor at the end, ready to fix the typo.
      void tick().then(() => box?.setSelectionRange(draft.length, draft.length));
    }
  }

  // ---------- Message menu ----------
  // Open (right-click, the "Message options" button or a long-press): it
  // closes on a tap or click anywhere outside it, on Esc, and when the message
  // list is scrolled (lib/msgmenu.ts: the same in the P2P chat).

  /** When the menu opened: the list may scroll by itself right then (to show the whole menu). */
  let menuOpenedAt = 0;

  $effect(() => {
    if (!menuFor) return;
    menuOpenedAt = Date.now();
    // The menu sits under its bubble, in the list: bring all of it into view.
    void tick().then(() => log?.querySelector('.menu')?.scrollIntoView({ block: 'nearest' }));
    return watchMenu(
      (why) => {
        menuFor = null;
        if (why === 'focus') return;
        confirmAll = null;
        delAsk = null;
      },
      () => box,
    );
  });

  /** The open menu got taller (its emoji picker opened): all of it into view, and that scroll is not the person's. */
  function menuGrew() {
    menuOpenedAt = Date.now();
    void tick().then(() => log?.querySelector('.menu')?.scrollIntoView({ block: 'nearest' }));
  }

  function startReply(m: Message) {
    menuFor = null;
    if (m.trash) return; // (the trash: nothing is written there)
    cancelEdit();
    replyTo = chats.quoteOf(m);
    box?.focus();
  }

  /**
   * "Reply privately" on another member's message in a group: opens the 1:1
   * chat with them, with that message quoted in the message box. The quote is
   * the usual one (nothing of a view-once or disappearing message).
   */
  function replyPrivately(m: Message) {
    if (!m.from) return;
    menuFor = null;
    chats.replyDraft = { peer: m.from, quote: $state.snapshot(chats.quoteOf(m)) };
    onOpenChat(m.from);
  }

  /** "Mark unread": the chat closes (an open chat counts as read) and shows a dot in the list. */
  async function markUnread() {
    if (!c) return;
    const pub = c.pub;
    menu = false;
    onBack();
    try {
      await chats.setMarked(pub, true);
    } catch {
      // not saved: the chat just stays read
    }
  }

  const muted = $derived(!!c && chats.isMuted(c));
  const muteLine = $derived((void chats.muteEnded, c ? muteText(c, clockNow()) : ''));
  /** The chat info page's first row, as the chat is now. */
  const infoActs = $derived(c ? chatActs({ ...c, muted }, notes) : []);

  /** A button of that row (lib/chatmenu.ts `chatActs`). */
  function doAct(a: ChatAct) {
    if (!c) return;
    const pub = c.pub;
    if (a.id === 'mute' && !a.on) muteFor = { pub, now: clockNow() };
    else if (a.id === 'mute') void chats.setMuted(pub, false);
    else if (a.id === 'pin') void gDo(() => chats.setPinned(pub, !a.on));
    else if (a.id === 'archive') void gDo(() => chats.setArchived(pub, !a.on));
    else if (a.id === 'unread') void markUnread();
  }

  /** What was typed before an edit started; it comes back after the edit. */
  let draftBeforeEdit = '';

  function startEdit(m: Message) {
    menuFor = null;
    // A long note is edited on its own page (the message box is for a few lines).
    if (notes && !m.media && m.text.length > NOTE_CUT) return openNote(m.id);
    replyTo = null;
    if (!editing) draftBeforeEdit = draft;
    editing = m;
    draft = m.text;
    box?.focus();
  }

  function cancelEdit() {
    if (editing) draft = draftBeforeEdit;
    draftBeforeEdit = '';
    editing = null;
  }

  async function copy(m: Message) {
    menuFor = null;
    try {
      await navigator.clipboard.writeText(m.text);
    } catch {
      error = 'Copy failed.';
    }
  }

  /** Everything but media and unsent rows can come back from the undo bar. */
  const undoable = (m: Message) => !m.media && !m.deleted && m.status !== 'sending' && m.status !== 'failed';

  async function delForMe(m: Message) {
    menuFor = null;
    // My notes: to the trash (it comes back from there, so no undo bar).
    if (notes) return trashNotes([$state.snapshot(m) as Message]);
    const copy = $state.snapshot(m) as Message;
    const canUndo = undoable(copy);
    try {
      await chats.deleteForMe(m);
      if (canUndo) showUndo([copy]);
    } catch (err) {
      fail(err, 'Delete failed.');
    }
  }

  function showUndo(ms: Message[]) {
    if (undoTimer) clearTimeout(undoTimer);
    undoMsgs = ms;
    undoTimer = setTimeout(() => {
      undoTimer = null;
      undoMsgs = [];
    }, 6000);
  }

  function dismissUndo() {
    if (undoTimer) clearTimeout(undoTimer);
    undoTimer = null;
    undoMsgs = [];
  }

  async function undoDelete() {
    const ms = undoMsgs;
    if (!ms.length) return;
    dismissUndo();
    quietTail = true;
    try {
      await chats.restoreMany(ms);
      await tick();
    } catch (err) {
      fail(err, 'Could not undo the delete.');
    } finally {
      quietTail = false;
    }
  }

  // ---------- Selection mode ----------
  // Long-press a bubble (or pick Select in its menu) to start; tap to toggle.

  function startSelect(id: string) {
    menuFor = null;
    // (The trash: one note at a time, each asked for.)
    if (notes && showTrash) return;
    confirmAll = null;
    delAsk = null;
    if (searching) {
      searching = false;
      query = '';
      hitIndex = 0;
    }
    selecting = true;
    picked = [id];
  }

  function togglePick(id: string) {
    picked = picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id];
  }

  function endSelect() {
    selecting = false;
    picked = [];
  }

  /** Selected messages in the order they appear in the log. */
  const pickedMessages = $derived(chats.messages.filter((m) => picked.includes(m.id)));

  async function copyPicked() {
    const text = pickedMessages
      .filter((m) => !m.deleted && !m.once && m.text)
      .map((m) => m.text)
      .join('\n\n');
    if (!text) {
      error = 'Those messages have no text to copy.';
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      endSelect();
    } catch {
      error = 'Copy failed.';
    }
  }

  async function deletePicked() {
    const ms = pickedMessages;
    if (!ms.length) return;
    // Snapshot before the rows disappear; undo only covers what can come back.
    const undo = ms.filter(undoable).map((m) => $state.snapshot(m) as Message);
    endSelect();
    if (notes) return trashNotes(ms.map((m) => $state.snapshot(m) as Message));
    try {
      await chats.deleteManyForMe(ms);
      if (undo.length) showUndo(undo);
    } catch (err) {
      fail(err, 'Delete failed.');
    }
  }

  async function delForAll(m: Message) {
    menuFor = null;
    confirmAll = null;
    delAsk = null;
    try {
      await chats.deleteForEveryone(m);
    } catch (err) {
      fail(err, 'Delete failed.');
    }
  }

  // ---------- Swipe gestures ----------
  // Right on any message: quote reply. Left on mine: edit (a photo, audio or
  // file: its caption). No swipe deletes. The same for text, photo,
  // audio and file messages. Vertical drags are released to the scroller, so
  // the log scrolls.

  let swipe = $state<{ id: string; dx: number; action: SwipeAction; armed: boolean } | null>(null);
  /** Set while a drag ends, so the click that follows pointerup is swallowed. */
  let suppressClick = false;
  let swp: { id: string; x0: number; y0: number; pid: number; m: Message; el: HTMLElement; axis: 0 | 1 | -1 } | null = null;

  /** Hold this long on a touch screen to start selecting messages. */
  const HOLD_MS = 450;
  let hold: { pid: number; id: string; x0: number; y0: number; timer: ReturnType<typeof setTimeout> } | null = null;

  function clearHold() {
    if (!hold) return;
    clearTimeout(hold.timer);
    hold = null;
  }

  let holdFiredAt = 0;

  // ---------- Reactions ----------

  function reactTo(m: Message, e: Reaction) {
    menuFor = null;
    void chats.react(m, e).catch((err) => fail(err, 'Could not react.'));
  }

  /** Last tap on a bubble (touch): two quick taps react ❤️, like other messengers. */
  let lastTap: { id: string; t: number } | null = null;
  /** Kind of the last pointer that went down on a bubble (double-tap is for touch only:
   *  with a mouse, double-click keeps selecting a word). */
  let lastPointer = '';

  function doubleTap(e: MouseEvent, m: Message) {
    if (lastPointer !== 'touch' || m.deleted || m.sys || m.rmd || frozen) return;
    if ((e.target as HTMLElement).closest('a, button, [role="button"], input, audio')) return;
    const now = Date.now();
    if (lastTap?.id === m.id && now - lastTap.t < 350) {
      lastTap = null;
      e.preventDefault();
      reactTo(m, '❤️');
      navigator.vibrate?.(8);
      return;
    }
    lastTap = { id: m.id, t: now };
  }

  /** Sets --sw via the CSSOM (allowed by the strict CSP), never a style attribute. */
  function swipeOffset(node: HTMLElement, dx: number) {
    node.style.setProperty('--sw', `${dx}px`);
    return { update: (v: number) => node.style.setProperty('--sw', `${v}px`) };
  }

  function armHold(e: PointerEvent, m: Message) {
    clearHold();
    const timer = setTimeout(() => {
      hold = null;
      suppressClick = true; // the release is not a tap
      swp = null;
      swipe = null;
      // Long-press opens the message menu (Select is in it), like other
      // messengers; while selecting, it picks or unpicks the message.
      if (selecting) togglePick(m.id);
      else {
        menuFor = m.id;
        confirmAll = null;
        delAsk = null;
      }
      holdFiredAt = Date.now();
      navigator.vibrate?.(8);
    }, HOLD_MS);
    hold = { pid: e.pointerId, id: m.id, x0: e.clientX, y0: e.clientY, timer };
  }

  function swipeAllowed(m: Message): SwipeAllowed {
    return {
      out: m.out,
      deleted: !!m.deleted,
      canEdit: chats.canEdit(m) && !frozen,
      canReply: !!c && !frozen,
    };
  }

  function swipeStart(e: PointerEvent, m: Message) {
    lastPointer = e.pointerType;
    // Swipes are a touch gesture. With a mouse, dragging selects text; it
    // must never delete or edit a message.
    if (e.pointerType === 'mouse') return;
    if (selecting) {
      suppressClick = false; // taps toggle the pick instead (onclickcapture)
      return;
    }
    suppressClick = false;
    // A touch long-press opens the menu, even when it starts on a photo or
    // link (a deleted message's menu still has Select and Delete for me).
    if (e.pointerType !== 'mouse') armHold(e, m);
    // A reminder that arrived has its menu, and no swipe (nothing to reply to or edit).
    if (m.rmd) return;
    // A photo, the play and speed buttons and a quote only take taps, so a
    // swipe may start on them. What has a drag of its own (the audio seek
    // bar, links, text fields) keeps it: no swipe starts there.
    if ((e.target as Element).closest(SWIPE_NO_START)) return;
    swp = { id: m.id, x0: e.clientX, y0: e.clientY, pid: e.pointerId, m, el: e.currentTarget as HTMLElement, axis: 0 };
  }

  function swipeMove(e: PointerEvent) {
    if (hold && e.pointerId === hold.pid && (Math.abs(e.clientX - hold.x0) > 10 || Math.abs(e.clientY - hold.y0) > 10)) {
      clearHold();
    }
    const s = swp;
    if (!s || e.pointerId !== s.pid) return;
    const dx = e.clientX - s.x0;
    const dy = e.clientY - s.y0;
    if (s.axis === 0) {
      s.axis = swipeAxis(dx, dy);
      if (s.axis === -1) {
        swp = null; // vertical: hand the gesture back to the log
        return;
      }
      if (s.axis === 1) {
        s.el.setPointerCapture?.(e.pointerId);
        menuFor = null;
        confirmAll = null;
        delAsk = null;
      }
    }
    if (s.axis !== 1) return;
    e.preventDefault();
    const action = swipeAction(dx, swipeAllowed(s.m));
    swipe = action ? { id: s.id, dx: swipeClamp(dx, action), action, armed: swipeArmed(dx, action) } : null;
  }

  function swipeEnd(e: PointerEvent) {
    if (hold && e.pointerId === hold.pid) clearHold();
    const s = swp;
    if (!s || e.pointerId !== s.pid) return;
    swp = null;
    const st = swipe;
    swipe = null;
    // A drag is not a tap: it never opens the photo or presses the button it started on.
    if (s.axis === 1) suppressClick = true;
    if (!st?.armed) return;
    const m = chats.messages.find((x) => x.id === st.id) ?? s.m;
    navigator.vibrate?.(8);
    if (st.action === 'edit') startEdit(m);
    else startReply(m);
  }

  function swipeCancel(e: PointerEvent) {
    if (hold && e.pointerId === hold.pid) clearHold();
    if (!swp || e.pointerId !== swp.pid) return;
    swp = null;
    swipe = null;
  }

  async function jumpTo(id: string, smooth = true) {
    const el = log?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`);
    if (!el) {
      error = 'That message is no longer here.';
      return;
    }
    landOn(el, id, smooth);
  }

  /** How long a message someone jumped to stays ringed, from when it is in view. */
  const FLASH_MS = 2000;
  /** While a jump lands: nothing else moves the list (see landOn). */
  const LANDING_MS = 1200;
  let flashTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Scrolls message `el` (id `id`) to the middle and rings it once it is there.
   * Nothing may move the list meanwhile: on a phone the keyboard closing (the
   * tap on a quote takes the focus from the message box) or older messages
   * paging in set the scroll position, and that cancels a smooth scroll
   * halfway. So the list counts as settling (no paging, no keeping the
   * bottom) until the jump has landed. Smooth only for a short way; further
   * than a screen it jumps straight there. The ring starts when the message
   * is in view, not when the scroll starts.
   */
  function landOn(el: HTMLElement, id: string, smooth: boolean) {
    const list = log;
    if (!list) return;
    stick = false;
    settleUntil = Date.now() + LANDING_MS;
    const box = list.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const far = Math.abs(r.top + r.height / 2 - (box.top + box.height / 2)) > list.clientHeight;
    const glide = smooth && !far;
    el.scrollIntoView({ block: 'center', behavior: glide ? 'smooth' : 'auto' });
    const ring = () => {
      if (flashTimer) clearTimeout(flashTimer);
      flashId = id;
      flashTimer = setTimeout(() => {
        flashTimer = null;
        if (flashId === id) flashId = null;
      }, FLASH_MS);
    };
    if (!glide) {
      requestAnimationFrame(ring);
      return;
    }
    // At the end of the smooth scroll ('scrollend'; older browsers: a short wait).
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      list.removeEventListener('scrollend', end);
      ring();
    };
    list.addEventListener('scrollend', end);
    setTimeout(end, 700);
  }

  /**
   * Makes sure message `id` is rendered. Outside the loaded window: loads the
   * messages around it (not everything in between). 'here': it was already
   * shown; 'loaded': the window was replaced; null: no such message.
   */
  async function bring(id: string): Promise<'here' | 'loaded' | null> {
    const sel = `[data-id="${CSS.escape(id)}"]`;
    if (!log) return null;
    if (log.querySelector(sel)) return 'here';
    // My notes: an archived note is only drawn under "Archived", one in the trash only under "Trash" (and the others only without them).
    if (notes && chats.active) {
      const row = chats.messages.find((x) => x.id === id) ?? (await getMessage(chats.active, id).catch(() => undefined));
      if (row && !row.sys && (searching ? !!row.trash !== showTrash : !rowOnShelf(row, shelf))) {
        showTrash = !!row.trash;
        if (!row.trash && !searching) showArch = !!row.arch;
        await tick();
        if (log.querySelector(sel)) return 'here';
      }
    }
    stick = false;
    paging++;
    try {
      if (!(await chats.loadAround(id))) return null;
      await tick();
    } finally {
      paging--;
    }
    unseen = 0;
    // No paging at either end while the list lands on the message.
    settleUntil = Date.now() + 400;
    return log?.querySelector(sel) ? 'loaded' : null;
  }

  /** Shows message `id` wherever it is in the history, and scrolls to it. */
  async function reveal(id: string) {
    const peer = chats.active;
    // (From the notes list, e.g. "In chat" in the media page: the chat view shows it.)
    if (listMode) notesView = 'chat';
    await tick();
    if (!log || !peer) return;
    const how = await bring(id);
    if (chats.active !== peer) return;
    if (!how) {
      error = 'That message is no longer here.';
      return;
    }
    stick = false;
    // A freshly loaded window: straight there (a smooth scroll would run through unrelated rows).
    await jumpTo(id, how === 'here');
  }

  // ---------- Jump to date ----------
  // The calendar button (or a day separator) opens the browser's date picker.
  // A day outside the loaded window: the messages around it are loaded.


  /** The date picker is open (starting at this day): the calendar button shows pressed. */
  let picker = $state<number | null>(null);

  function pickDate(ts?: number) {
    picker = picker === null ? (ts ?? Date.now()) : null;
  }

  async function jumpToDay(start: number) {
    const peer = chats.active;
    if (!peer) return;
    const end = start + 86_400_000;
    // The first message of that day (or after it), straight from the database.
    const target = await firstMessageFrom(peer, start);
    if (chats.active !== peer) return;
    if (!target) {
      error = 'No messages on or after that day.';
      void jumpLatest();
      return;
    }
    error = target.ts >= end ? `No messages that day. Showing ${day(target.ts)}.` : '';
    await reveal(target.id);
  }

  // ---------- Search ----------
  // The loaded window answers instantly; a debounced IndexedDB scan then finds
  // matches in the whole stored history. Navigating to one outside the loaded
  // window loads the messages around it.

  function openSearch() {
    if (selecting) endSelect();
    // (The chat's search never finds what is in the trash; the list's search looks through the trash while it shows.)
    if (showTrash && !listMode) showTrash = false;
    if (searching) {
      searchBox?.select();
      return;
    }
    searching = true;
    hitIndex = 0;
    tick().then(() => searchBox?.focus());
  }

  function closeSearch(focusBox = true) {
    searching = false;
    query = '';
    hitIndex = 0;
    deep = null;
    scanning = false;
    if (deepTimer) clearTimeout(deepTimer);
    deepTimer = null;
    if (focusBox) box?.focus();
  }

  // The name menu and the search bar close when the person goes back to the
  // chat (taps the messages or the message box), like the date picker does.
  // Taps inside them, or on their own buttons in the header, don't count.
  $effect(() => {
    if (!menu && !searching) return;
    const away = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (!t?.closest('.log, .composer')) return;
      if (menu) menu = false;
      // From the messages: no keyboard popping up. From the message box: it has the focus anyway.
      if (searching) closeSearch(false);
    };
    addEventListener('pointerdown', away, true);
    return () => removeEventListener('pointerdown', away, true);
  });

  function onQuery() {
    hitIndex = 0;
    deep = null;
    // The notes list filters its cards by the search itself (NotesList): nothing to walk or scroll to here.
    if (listMode) return;
    tick().then(() => void scrollToHit().catch(() => {}));
    searchHistory();
  }

  /** Scans every stored message with this peer, not just the loaded page. */
  function searchHistory() {
    if (deepTimer) clearTimeout(deepTimer);
    deepTimer = null;
    const q = term;
    const peer = chats.active;
    if (!q || !peer) {
      scanning = false;
      return;
    }
    const hadLocal = localMatches.length > 0;
    // Keep the message the user is already looking at as the current hit.
    const anchor = hitId;
    scanning = true;
    deepTimer = setTimeout(() => {
      deepTimer = null;
      searchMessages(peer, q)
        .then((ids) => {
          if (chats.active !== peer || term !== q) return;
          deep = { q, ids };
          scanning = false;
          if (anchor) {
            const at = ids.indexOf(anchor);
            if (at >= 0) hitIndex = at;
          }
          // Nothing matched in the loaded window: go to the first history hit.
          if (!hadLocal && ids.length) void scrollToHit().catch(() => {});
        })
        .catch(() => {
          if (chats.active === peer && term === q) scanning = false;
        });
    }, 160);
  }

  function searchStep(dir: 1 | -1) {
    const n = matches.length;
    if (!n) return;
    hitIndex = (hitIndex + dir + n) % n;
    void scrollToHit().catch(() => {});
  }

  async function scrollToHit(): Promise<void> {
    const id = hitId;
    const peer = chats.active;
    if (!id || !log || !peer) return;
    // The hit can be outside the loaded window: the messages around it are loaded then.
    const how = await bring(id);
    if (chats.active !== peer || hitId !== id) return;
    const el = how ? log?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`) : null;
    if (!el) {
      error = 'That message is no longer here.';
      return;
    }
    error = '';
    landOn(el, id, how === 'here');
  }

  /** Empties the search field and keeps the cursor in it. */
  function clearQuery() {
    query = '';
    onQuery();
    searchBox?.focus();
  }

  function onSearchKey(e: KeyboardEvent) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (listMode) return;
    searchStep(e.shiftKey ? -1 : 1);
  }

  // ---------- Attachments ----------

  /**
   * Turns a picked file into what is sent: a photo (shrunk, re-encoded), an
   * animated GIF, audio (compressed where it pays), or any other file as it
   * is. Throws with a line for the screen. A picture or a video that can't
   * be made into one is never sent as the file it is by itself (that file
   * may say where and when it was taken, and with what): it throws, and
   * only `asFile` (the person said so) sends it as a plain file.
   */
  async function prepareFile(f: File, asFile = false): Promise<Attachment> {
    if (f.size === 0) throw new Error('That file is empty.');
    let a: Attachment | null = null;
    // An animated GIF goes as the file it is (re-encoded like a photo it would stand still).
    // Told by its first bytes, not its name. Over the size limit: an error, not a still picture.
    const gif = (await isGifFile(f)) ? await prepareGif(f, chats.maxFile) : null;
    if (gif) {
      a = { kind: 'image', data: gif.data, mime: gif.mime, w: gif.w, h: gif.h, thumb: gif.thumb };
    } else if (isImageFile(f)) {
      if (!asFile) {
        try {
          const p = await prepareImage(f);
          a = { kind: 'image', data: p.data, mime: p.mime, w: p.w, h: p.h, thumb: p.thumb };
          // Kept for "Edit": the editor works from the picked file, so an edited photo is encoded once, not twice.
          photoEdit.set(a, { src: f, steps: [] });
        } catch (err) {
          // Over the pixel limit: said as it is.
          if (err instanceof PhotoError && err.code === 'huge') throw err;
          // Not a picture this browser can make a photo of (HEIC, a camera raw file): never sent as it is unasked.
          throw new PhotoError('unreadable', "This browser can't read that picture.");
        }
      }
    } else if (looksLikeVideo(f.type, f.name)) {
      // Re-encoded here, always (lib/transcode.ts): smaller, and where and when it was filmed is gone.
      // One that can't be is never sent as a video; `asFile` (the person said so) sends it as a plain file.
      if (!asFile) {
        const v = await videoWithProgress(f);
        a = { kind: 'video', data: v.data, mime: v.mime, w: v.w, h: v.h, dur: v.dur, ...(v.thumb ? { thumb: v.thumb } : {}) };
      }
    } else if (f.type.startsWith('audio/')) {
      // The original file name can say a lot about the sender: never sent.
      const fname = 'Audio';
      // Re-encode to Opus first: smaller, and tags are gone (see lib/transcode.ts).
      const small = wantsShrink(f) && f.size <= MAX_AUDIO_INPUT ? await shrinkWithProgress(f) : null;
      if (small) {
        if (small.data.size > chats.maxFile) throw new Error(`Audio is over ${Math.round(chats.maxFile / 1048576)} MB even after compressing.`);
        a = { kind: 'audio', data: small.data, mime: small.mime, dur: small.dur, fname };
      } else if (normalizeAudioMime(f.type)) {
        if (f.size > chats.maxFile) throw new Error(`Audio is over ${Math.round(chats.maxFile / 1048576)} MB.`);
        const p = await prepareAudio(await stripId3(f), fname, chats.maxFile);
        a = { kind: 'audio', data: p.data, mime: p.mime, dur: p.dur, fname: p.fname };
      }
      // An audio type the app doesn't play: as a plain file below.
    }
    // Anything else goes as it is, as a file that is only ever saved (never shown or played).
    a ??= fileAttachment(f);
    return fitsHere(a);
  }

  /** The instance's own limit (the admin's setting; 25 MB at most). Throws with a line for the screen. */
  function fitsHere<A extends Attachment>(a: A): A {
    if (a.data.size > chats.maxFile)
      throw new Error(`Files can be at most ${Math.round(chats.maxFile / 1048576)} MB here (this one is ${(a.data.size / 1048576).toFixed(1)} MB).`);
    return a;
  }

  /** What was typed in the message box becomes the caption of what is about to be sent. */
  function draftToCaption() {
    caption = editing ? '' : draft;
    if (!editing) draft = '';
  }

  /** A picked picture this browser can't read: it waits here for "Send as a file" (or is dropped). `fits`: it is within the size limit. */
  let photoOffer = $state.raw<{ file: File; fits: boolean } | null>(null);

  async function takeFile(f: File, asFile = false) {
    error = '';
    videoOffer = null;
    photoOffer = null;
    preparing = true;
    try {
      const a = await prepareFile(f, asFile);
      discardPending();
      pending = { a, url: URL.createObjectURL(a.data) };
      draftToCaption();
    } catch (err) {
      if (err instanceof VideoError) {
        // Stopped by the person: nothing to say. Otherwise: why, and (if it fits as it is) the offer to send it as a plain file.
        if (err.code !== 'cancelled') videoOffer = { file: f, why: err.message, fits: f.size <= chats.maxFile };
      } else if (err instanceof PhotoError && err.code === 'unreadable') {
        // Not sent unless the person says so: the file as it is may carry where and when it was taken.
        photoOffer = { file: f, fits: f.size <= chats.maxFile };
      } else fail(err, "Can't use that file.");
    } finally {
      preparing = false;
    }
  }

  // ---------- Video ----------
  /** A video is being re-encoded: how far it is (0..1). */
  let videoProgress = $state<number | null>(null);
  let videoAbort: AbortController | null = null;
  /** A picked video that could not be made into a video message: why, and whether it could go as a plain file instead. */
  let videoOffer = $state.raw<{ file: File; why: string; fits: boolean } | null>(null);
  async function videoWithProgress(f: File) {
    videoProgress = 0;
    const ac = new AbortController();
    videoAbort = ac;
    try {
      return await convertVideo(f, chats.maxFile, (p) => (videoProgress = p), ac.signal);
    } finally {
      videoProgress = null;
      if (videoAbort === ac) videoAbort = null;
    }
  }
  /** Takes the file away from a player that is going (Safari keeps its decoder until then). */
  function unloadMedia(node: HTMLMediaElement) {
    return {
      destroy() {
        node.pause();
        node.removeAttribute('src');
        node.load();
      },
    };
  }

  /** What an album waiting to be sent may hold in memory at most (animated GIFs and files go as they are). Under the 50 MB one contact may have waiting in an inbox. */
  const ALBUM_MAX_BYTES = 40 * 1024 * 1024;

  /**
   * Several files picked, pasted or dropped at once (up to MAX_ALBUM). They
   * are prepared one after another, so only one photo is ever decoded at a
   * time; what is kept of each is the small encoded result. The photos then
   * wait as one album, the rest as files next to it.
   */
  async function takeFiles(list: File[]) {
    if (preparing) return;
    if (list.length === 1) return takeFile(list[0]);
    if (!list.length) return;
    error = '';
    const notes: string[] = [];
    if (list.length > MAX_ALBUM) {
      notes.push(`Only the first ${MAX_ALBUM} were taken.`);
      list = list.slice(0, MAX_ALBUM);
    }
    const photos: Attachment[] = [];
    const files: Attachment[] = [];
    let bytes = 0;
    let bad = 0;
    let over = 0;
    let why = '';
    preparing = true;
    prepProgress = { done: 0, of: list.length };
    try {
      for (let i = 0; i < list.length; i++) {
        try {
          const a = await prepareFile(list[i]);
          if (bytes + a.data.size > ALBUM_MAX_BYTES) over++;
          else {
            bytes += a.data.size;
            (a.kind === 'image' ? photos : files).push(a);
          }
        } catch (err) {
          // "Cancel" on a video being prepared: the whole pick is dropped.
          if (err instanceof VideoError && err.code === 'cancelled') return;
          bad++;
          why = err instanceof Error ? err.message : '';
        }
        prepProgress = { done: i + 1, of: list.length };
      }
    } finally {
      preparing = false;
      prepProgress = null;
    }
    if (bad) notes.push(bad === 1 ? `One couldn't be used${why ? ` (${why.replace(/\.$/, '')})` : ''}.` : `${bad} couldn't be used.`);
    if (over) notes.push(`${over === 1 ? 'One was' : `${over} were`} left out: too much to send in one go.`);
    const n = photos.length + files.length;
    if (!n) {
      error = bad === 1 && why ? why : "Can't use those files.";
      return;
    }
    discardPending();
    if (n === 1) {
      const a = photos[0] ?? files[0];
      pending = { a, url: URL.createObjectURL(a.data) };
    } else album = { photos, files };
    draftToCaption();
    if (notes.length) say(notes.join(' '), 6000);
  }

  /** Takes one photo or file out of the album that waits to be sent. */
  function dropFromAlbum(kind: 'photos' | 'files', k: number) {
    if (!album) return;
    const next = { photos: [...album.photos], files: [...album.files] };
    next[kind].splice(k, 1);
    if (next.photos.length + next.files.length === 0) return discardPending();
    album = next;
  }

  const sizeText = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  /** "4 photos · 2 files · 1.3 MB" under the album's preview. */
  const albumInfo = $derived.by(() => {
    if (!album) return '';
    const p = album.photos.length;
    const f = album.files.length;
    const size = [...album.photos, ...album.files].reduce((s, a) => s + a.data.size, 0);
    return [p ? `${p} ${p === 1 ? 'photo' : 'photos'}` : '', f ? `${f} ${f === 1 ? 'file' : 'files'}` : '', sizeText(size)].filter(Boolean).join(' · ');
  });

  /** Sends what was picked together: the photos as one album (the caption on its first photo), then the other files. */
  async function sendAlbum() {
    if (!album || !c) return;
    // Asked before anything is cleared: a caption that can't go leaves the photos, the caption and the quote as they are.
    error = longCaption(caption);
    if (error) return;
    const to = c.pub;
    const { photos, files } = album;
    const reply = replyTo ? $state.snapshot(replyTo) : undefined;
    const cap = caption;
    const once = takeOnce();
    cancelPending();
    replyTo = null;
    stick = true;
    try {
      if (photos.length) await chats.sendAlbum(to, photos, cap, reply, namedIn(cap), once);
      for (let k = 0; k < files.length; k++) {
        // Without photos, the caption and the quote go on the first file.
        const lead = !photos.length && k === 0;
        await chats.sendMedia(to, files[k], lead ? cap : '', lead ? reply : undefined, false, lead ? namedIn(cap) : undefined, once);
      }
    } catch (err) {
      fail(err, 'Send failed.');
    }
  }

  /** Inputs above this are refused before trying (reading takes too long). */
  const MAX_AUDIO_INPUT = 300 * 1024 * 1024;

  async function shrinkWithProgress(f: File) {
    shrinking = 0;
    try {
      return await shrinkAudio(f, (p) => (shrinking = p));
    } finally {
      shrinking = null;
    }
  }

  function cancelPending() {
    if (pending) URL.revokeObjectURL(pending.url);
    pending = null;
    album = null;
    photoInEdit = null;
    caption = '';
  }

  /** Not sent after all: what was typed goes back into the message box (a new pick makes it the caption again). */
  function discardPending() {
    const typed = caption;
    cancelPending();
    if (typed && !draft && !editing) draft = typed;
  }

  async function sendPending() {
    if (!pending || !c) return;
    // Asked before anything is cleared: a caption that can't go leaves the file, the caption and the quote as they are.
    error = longCaption(caption);
    if (error) return;
    const to = c.pub;
    const { a } = pending;
    // Snapshot: a live $state proxy cannot be stored in IndexedDB.
    const reply = replyTo ? $state.snapshot(replyTo) : undefined;
    const cap = caption;
    const once = takeOnce();
    cancelPending();
    replyTo = null;
    stick = true;
    try {
      await chats.sendMedia(to, a, cap, reply, false, namedIn(cap), once);
    } catch (err) {
      fail(err, 'Send failed.');
      // Not sent: the file waits again with its caption and quote, in the chat it was picked in and only if nothing else waits there by now.
      if (gone || c?.pub !== to || pending || album || preparing) return;
      pending = { a, url: URL.createObjectURL(a.data) };
      caption = cap;
      if (!replyTo && reply) replyTo = reply;
      if (once && canOnce) onceOn = true;
    }
  }

  function onPaste(e: ClipboardEvent) {
    const files = [...(e.clipboardData?.files ?? [])];
    if (files.length) {
      e.preventDefault();
      void takeFiles(files);
      return;
    }
    pasteClean(e);
  }

  /**
   * A pasted link loses its trackers right away, so the box shows what will be
   * sent (sending cleans it again anyway). And formatted text copied from a
   * web page (bold, lists, code, a table…) is pasted as Markdown: its plain
   * text has no markers, so the formatting would be lost (lib/paste.ts; the
   * page's HTML is only read, never inserted). In a caption, one line only.
   * Only when something changes; otherwise the browser pastes as usual.
   */
  function pasteClean(e: ClipboardEvent) {
    const el = e.currentTarget as HTMLInputElement | HTMLTextAreaElement;
    const raw = e.clipboardData?.getData('text/plain') ?? '';
    const html = e.clipboardData?.getData('text/html') ?? '';
    const md = html ? htmlToMarkdown(html) : null;
    const text = md && (el instanceof HTMLTextAreaElement || !md.includes('\n')) ? md : raw;
    const clean = text ? cleanLinks(text) : text;
    if (clean === raw) return;
    e.preventDefault();
    // Typed in, as far as the browser goes: Ctrl+Z takes it back.
    let done = false;
    try {
      done = document.execCommand('insertText', false, clean);
    } catch {
      /* not there: set below */
    }
    if (done) return;
    el.setRangeText(clean, el.selectionStart ?? el.value.length, el.selectionEnd ?? el.value.length, 'end');
    el.dispatchEvent(new Event('input', { bubbles: true })); // bound value follows
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    dragging = false;
    giveFiles([...(e.dataTransfer?.files ?? [])]);
  }

  /** Files dropped on this chat, or on its row in the list (Home.svelte), for the preview. */
  export function giveFiles(files: File[]) {
    if (!files.length || frozen) return;
    if (editing) return say('Finish or cancel the edit first, then add files.');
    // (The preview is the normal chat's: a P2P chat over it steps aside and stays connected.)
    p2pOpen = false;
    void takeFiles(files);
  }

  function onDragOver(e: DragEvent) {
    if ([...(e.dataTransfer?.types ?? [])].includes('Files')) {
      e.preventDefault();
      dragging = true;
    }
  }

  // ---------- Voice notes ----------

  async function startRecording() {
    // One at a time, in all chats: a second tap while the browser still asks for the microphone starts nothing.
    if (!c || voiceRec.pub) return;
    error = '';
    dropVoice();
    try {
      await startVoiceRec(c.pub, chats.maxFile);
    } catch (err) {
      fail(err, 'Recording failed.');
    }
  }

  // While this chat is open, its recording ending by itself is handled here.
  // The time or size limit: it is sent. The browser took the microphone away
  // (a phone call, the app put aside), or a call in cha7 needs it: what was
  // recorded waits in the small player, nothing is sent by itself.
  // With the chat closed it becomes the chat's voice draft (lib/voicerec.svelte.ts).
  $effect(() => {
    const pub = c?.pub;
    if (!pub) return;
    return watchVoiceRec(pub, (why: VoiceEnd, out) => {
      if (why === 'auto') return void finishRecording('send', pub, out);
      void finishRecording('keep', pub, out).then(() => {
        if (why === 'interrupted' && voice && !gone) say('The recording was interrupted. Listen to it, then send or delete it.', 6000);
      });
    });
  });

  /**
   * Ends the recording. 'send': it goes out at once. 'cancel': it is thrown
   * away. 'keep': it stops and waits in a small player, to be listened to
   * before Send or Delete.
   */
  async function stopRecording(how: 'send' | 'cancel' | 'keep') {
    // Only this chat's recording: one for another chat is not touched from here.
    const to = c?.pub;
    if (!to || voiceRec.pub !== to) return;
    if (how === 'cancel') return cancelVoiceRec();
    await finishRecording(how, to, takeVoiceRec());
  }

  /** What becomes of a recording of the chat `to` once its recorder has stopped. An update reload waits meanwhile. */
  async function finishRecording(how: 'send' | 'keep', to: string, taken: Promise<VoiceOut | null>) {
    await holding('voice', async () => {
      const out = await taken;
      if (!out) {
        if (!gone) error = 'Nothing was recorded.';
        return;
      }
      if (out.dur < 1) return; // accidental tap
      // The waveform is worked out here, on this device, and travels sealed in the message.
      const wave = await waveOf(out.data);
      const v = { ...out, ...(wave ? { wave } : {}) };
      if (how === 'send') return sendVoice(to, v);
      // The chat was closed meanwhile: its voice draft, in the player when it is opened again.
      if (gone) return keepVoiceDraft(to, Promise.resolve(v));
      dropVoice();
      voicePos = 0;
      voice = { ...v, url: URL.createObjectURL(out.data) };
    });
  }

  /** Lets go of the kept recording: the player stops and forgets it, its object URL is revoked. */
  function dropVoice() {
    const v = voice;
    if (!v) return;
    const el = voiceEl;
    if (el) {
      el.pause();
      el.removeAttribute('src');
      el.load(); // the element drops the data it had read
    }
    voice = null;
    voicePlaying = false;
    voicePos = 0;
    URL.revokeObjectURL(v.url);
  }

  function toggleVoice() {
    const el = voiceEl;
    if (!el) return;
    if (!el.paused) return el.pause();
    voicePlaying = true;
    el.play().catch(() => (voicePlaying = false));
  }

  /** Send on the kept recording. */
  async function sendKept() {
    const v = voice;
    if (!v || !c) return;
    const to = c.pub;
    dropVoice(); // the Blob itself lives on in `v` until it is stored
    await sendVoice(to, { data: v.data, mime: v.mime, dur: v.dur, ...(v.wave ? { wave: v.wave } : {}) });
  }

  async function sendVoice(to: string, out: { data: Blob; mime: string; dur: number; wave?: string }) {
    // Snapshot: a live $state proxy cannot be stored in IndexedDB.
    const reply = replyTo ? $state.snapshot(replyTo) : undefined;
    const once = takeOnce();
    replyTo = null;
    stick = true;
    try {
      // View once: no waveform, as no preview picture (it would tell something before it is opened).
      await chats.sendMedia(to, { kind: 'audio', data: out.data, mime: out.mime, dur: out.dur, ...(out.wave && !once ? { wave: out.wave } : {}) }, '', reply, false, undefined, once);
    } catch (err) {
      fail(err, 'Send failed.');
      // Not sent: the recording is kept, in the small player of its chat (as that chat's voice draft when it is not the one open).
      if (!chats.contacts.some((x) => x.pub === to)) return;
      if (gone || c?.pub !== to || voice || voiceRec.pub === to) return keepVoiceDraft(to, Promise.resolve(out));
      voicePos = 0;
      voice = { ...out, url: URL.createObjectURL(out.data) };
      if (!replyTo && reply) replyTo = reply;
      if (once && canOnce) onceOn = true;
    }
  }
</script>

<svelte:window onkeydown={onKeyWindow} onresize={queueFloatDay} />

{#if c}
  <section class="chat" class:selecting ondragover={onDragOver} ondragleave={() => (dragging = false)} ondrop={onDrop} aria-label="Chat">
    {#if dragging}<div class="drop">Drop files to send</div>{/if}
    {#if picker !== null}
      <DatePicker start={picker} onClose={() => (picker = null)} onPick={(d) => ((picker = null), void jumpToDay(d))} />
    {/if}
    {#if p2pInfo && c}
      <P2PInfo {chats} {c} name={displayName(c)} onClose={() => (p2pInfo = false)} onOpenChat={() => (p2pOpen = true)} onNear={() => ((p2pInfo = false), (p2pNear = true))} />
    {/if}
    {#if p2pNear && c}
      <P2PNear {chats} {c} name={displayName(c)} onClose={() => (p2pNear = false)} />
    {/if}
    {#if p2pHere && p2pOpen && !nearSetup}
      <P2PChat {chats} name={displayName(c)} onHide={() => (p2pOpen = false)} />
    {/if}
    {#if gallery}
      <MediaGallery
        {chats}
        peer={c.pub}
        cleanFirst={galleryClean}
        onClose={() => ((gallery = false), (galleryClean = false))}
        onShow={(id) => ((gallery = false), (galleryClean = false), void reveal(id))}
        onOpenImage={(url, mime, m) => openViewer(url, mime, m)}
        bind:this={galleryView} />
    {/if}

    {#if selecting}
      <header class="selhead">
        <button type="button" class="icon-btn" aria-label="Cancel selection" onclick={endSelect}><Icon name="close" /></button>
        <div class="title">
          <div class="name">{picked.length} selected</div>
          <div class="sub">tap to select more</div>
        </div>
        <button type="button" class="icon-btn" aria-label="Forward selected messages" title="Forward" onclick={() => openForward(pickedMessages)} disabled={!picked.length}><Icon name="forward" /></button>
        <button type="button" class="icon-btn" aria-label="Copy selected messages" onclick={copyPicked} disabled={!picked.length}><Icon name="copy" /></button>
        <button type="button" class="icon-btn danger" aria-label="Delete selected messages" onclick={deletePicked} disabled={!picked.length}><Icon name="trash" /></button>
      </header>
    {:else}
      <header>
        <button type="button" class="icon-btn" onclick={onBack} aria-label="Back to chats"><Icon name="back" /></button>
        {#if !grp && !notes}
          <!-- Their profile photo, or their initial. A tap opens the chat info, like the name next to it. -->
          <button type="button" class="hav" tabindex="-1" aria-hidden="true" onclick={() => (menu = !menu)}>
            <Avatar {chats} pub={c.pub} name={displayName(c)} size={32} blocked={c.status === 'blocked'} />
          </button>
        {/if}
        <button
          type="button"
          class="title"
          aria-label="Chat info"
          aria-haspopup="dialog"
          aria-expanded={menu}
          aria-controls="chat-menu"
          onclick={() => (menu = !menu)}>
          <span class="name">{#if grp}<Icon name="group" />{/if}<span class="nm">{displayName(c)}</span>{#if c.verified && !grp}<span class="vtick"><Icon name="verified" label="Safety number verified" /></span>{/if}<Icon name="down" /></span>
          {#if gOut || grp || (c.ttl && !gOut) || c.home}
            <span class="sub">
              {#if gOut}{gOut === 'left' ? 'you left' : gOut === 'removed' ? 'you were removed' : 'invited'}{:else if grp}{gMembers.length} members{:else if c.home}<span title="On another server. Your server passes everything on to it.">on {c.home}</span>{/if}
              {#if c.ttl && !gOut}<span class="subttl" title="Disappearing messages"><Icon name="timer" label="Disappearing messages" /> {ttlLabel(c.ttl)}</span>{/if}
            </span>
          {/if}
        </button>
        {#if notes}
          <!-- My notes: the chat, or the list of cards (remembered on this device). -->
          <button
            type="button"
            class="icon-btn"
            aria-label={listMode ? 'Show as chat' : 'Show as list'}
            title={listMode ? 'Chat view' : 'List view'}
            aria-pressed={listMode}
            onclick={() => setNotesView(listMode ? 'chat' : 'list')}><Icon name={listMode ? 'chats' : 'cards'} /></button>
        {/if}
        <!-- Wide screens: the tools side by side. Phones: one ⋯ button with a list (too many icons for the width). -->
        <div class="tools">
          {#each tools as t (t.id)}
            <button type="button" class="icon-btn" class:p2pon={t.on} class:tooloff={t.off} aria-label={t.label} title={t.label} aria-pressed={t.pressed} onclick={t.run}><Icon name={t.icon} /></button>
          {/each}
        </div>
        <div class="toolsmore">
          <button
            type="button"
            class="icon-btn"
            class:p2pon={tools.some((t) => t.on)}
            aria-label="More"
            title="More"
            aria-haspopup="menu"
            aria-expanded={toolsOpen}
            onclick={() => (toolsOpen = !toolsOpen)}><Icon name="more" /></button>
          {#if toolsOpen}
            <div class="toolsmenu" role="menu" use:menuKeys>
              {#each tools as t (t.id)}
                <button type="button" role="menuitem" class:p2pon={t.on} class:tooloff={t.off} onclick={() => ((toolsOpen = false), t.run())}>
                  <Icon name={t.icon} /> {t.label}
                </button>
              {/each}
            </div>
          {/if}
        </div>
      </header>
    {/if}

    {#if searching}
      <div class="search" role="search">
        <input
          bind:this={searchBox}
          bind:value={query}
          oninput={onQuery}
          onkeydown={onSearchKey}
          type="search"
          placeholder={listMode ? 'Search notes' : 'Search this chat'}
          aria-label={listMode ? 'Search notes' : 'Search this chat'}
          autocomplete="off" />
        <!-- Our own clear button, next to the field: the text can never run under it (the browser's own is hidden). -->
        {#if query}
          <button type="button" class="icon-btn sclear" aria-label="Clear search" onmousedown={(e) => e.preventDefault()} onclick={clearQuery}><Icon name="close" /></button>
        {/if}
        {#if !listMode}
          <!-- (The notes list is filtered by the search: nothing to step through.) -->
          <span class="muted small count" aria-live="polite">{term ? (matches.length ? `${hitNo}/${matches.length}` : scanning ? '…' : '0/0') : ''}</span>
          <button type="button" class="icon-btn" aria-label="Previous match" onclick={() => searchStep(-1)} disabled={!matches.length}><Icon name="up" /></button>
          <button type="button" class="icon-btn" aria-label="Next match" onclick={() => searchStep(1)} disabled={!matches.length}><Icon name="down" /></button>
        {/if}
        <button type="button" class="icon-btn" aria-label="Close search" onclick={() => closeSearch()}><Icon name="close" /></button>
      </div>
    {/if}

    {#if notes && (tagRow.length || archCount || trashCount || chats.reminders.length || (listMode && chats.noteCards.length))}
      <!-- My notes: the tags in use, most used first. A tap filters (the list) or searches the chat for the tag; again clears it.
           In the list, first: only the notes with a checklist, with a photo or file, or with a link (one at a time, together with a tag).
           "Archived" shows the archived notes instead of the others, "Trash" the ones in the trash. -->
      <div class="tagrow" role="group" aria-label="Filters and tags">
        {#if listMode}
          {#each NOTE_FILTERS as f (f.id)}
            <button type="button" class="tagchip" aria-pressed={noteFilter === f.id} onclick={() => (noteFilter = noteFilter === f.id ? null : f.id)}><Icon name={f.icon} /> {f.label}</button>
          {/each}
        {/if}
        {#each tagRow as t (t.tag)}
          <button type="button" class="tagchip" aria-pressed={activeTag === t.tag} onclick={() => tagTap(t.tag)}>#{t.tag}<span class="n">{t.n}</span></button>
        {/each}
        {#if archCount}
          <button type="button" class="tagchip arch" aria-pressed={showArch} onclick={toggleArch}><Icon name="archive" /> Archived<span class="n">{archCount}</span></button>
        {/if}
        {#if trashCount}
          <button type="button" class="tagchip arch" aria-pressed={showTrash} onclick={toggleTrash}><Icon name="trash" /> Trash<span class="n">{trashCount}</span></button>
        {/if}
        {#if chats.reminders.length}
          <!-- The reminders that are set (not yet delivered), soonest first: a list to change or remove them. -->
          <button type="button" class="tagchip arch" aria-haspopup="dialog" onclick={() => (heldList = 'rem')}><Icon name="bell" /> Reminders<span class="n">{chats.reminders.length}</span></button>
        {/if}
      </div>
    {/if}
    {#if notes && iosWarn}
      <!-- iPhone / iPad, in Safari: once. -->
      <div class="note warn two" role="status">
        <span>
          Add cha7 to your Home Screen, or Safari may delete your notes: it clears a site's data after 7 days without a visit.
          Tap Share, then “Add to Home Screen”. The Home Screen app starts empty: link it as a device (Settings › Devices) to bring your notes along.
        </span>
        {#if onBackup}<button type="button" onclick={onBackup}>Back up</button>{/if}
        <button type="button" class="ghost" onclick={hideIosWarn}>Got it</button>
      </div>
    {:else if backupNudge}
      <!-- Notes are on my devices and in my backup only: a quiet line while the backup is old or missing. -->
      <p class="backupline">
        {backedUpAt ? `Last backup: ${agoText(backedUpAt, Date.now())}` : 'No backup yet'}{#if onBackup}{' · '}<button type="button" class="link" onclick={onBackup}>Back up</button>{/if}
      </p>
    {/if}

    <!-- Mute, Pin to top, Archive, Mark unread on the chat info page: which of them, their words and icons are
         lib/chatmenu.ts, shared with the menu on the rows of the chat list. -->
    {#snippet actsHelp()}
      <p>Archive: the chat moves under “Archived” in the chat list and stays there when new messages come.</p>
      <p>Pin, archive and “Mark unread” follow to your other devices.</p>
    {/snippet}
    {#snippet actBtn(a: ChatAct)}
      <button type="button" aria-pressed={a.id === 'unread' ? undefined : a.on} onclick={() => doAct(a)}><Icon name={a.icon} /> {a.label}</button>
    {/snippet}
    {#if menu}
      <!-- Chat info: a full page over the chat, like "Shared in this chat". -->
      <div class="page" id="chat-menu" role="dialog" aria-modal="true" aria-label="Chat info" use:trapFocus>
        <header>
          <button type="button" class="icon-btn" aria-label="Close" onclick={() => (menu = false)}><Icon name="back" /></button>
          <!-- The title closes it too, like the chat's title opened it. -->
          <button type="button" class="pagetitle pageclose" aria-label="Close chat info" onclick={() => (menu = false)}>{displayName(c)}{#if c.verified && !grp}<span class="vtick"><Icon name="verified" label="Safety number verified" /></span>{/if}</button>
        </header>
        <div class="pagebody">
      {#if error || chatError}<p class="error" role="alert">{error || chatError}</p>{/if}
      {#if notice}<p class="note" role="status"><span>{notice}</span></p>{/if}
      {#if grp}
      <!-- Group info: name, members, what the owner can do, leaving. -->
      <div class="panel chatmenu">
        <div class="sect">
          <InfoHead label="This group">
            <p>Mute: no pop-ups or badge count, except for messages that mention you with @. On this device only.</p>
            {@render actsHelp()}
          </InfoHead>
          <div class="seg four">
            {#each infoActs as a (a.id)}{@render actBtn(a)}{/each}
          </div>
          {#if muted && c.mutedUntil}<p class="small" role="status">{muteLine}.</p>{/if}
        </div>
        {#if !gOut}
        <div class="sect">
          <InfoHead label="Disappearing messages" icon="timer">
            <p>New messages are deleted from every device this long after they were sent, photos and files too.</p>
            <p>Any member can change it. It can't stop a screenshot or a copy.</p>
          </InfoHead>
          <div class="seg choice">
            {#each TTL_CHOICES as t (t.ttl)}
              <button type="button" aria-pressed={(c.ttl ?? 0) === t.ttl} disabled={gBusy} onclick={() => gDo(() => chats.setTimer(c.pub, t.ttl))}>{t.label}</button>
            {/each}
          </div>
        </div>
        {/if}
        <div class="sect">
          {#if iOwn && !gOut}
            <label for="gname">Group name</label>
            <div class="row namerow">
              <input id="gname" bind:value={gname} maxlength="32" placeholder="Name" />
              <button type="button" class="ghost" disabled={gBusy || !gname.trim() || gname.trim() === c.name} onclick={() => gDo(() => chats.renameGroup(c.pub, gname))}>Save</button>
            </div>
          {:else}
            <span class="label"><Icon name="group" /> {c.name}</span>
          {/if}
          {#if gOut}
            <p class="muted small">{gOutText} {gOut === 'invited' ? 'Nothing from it arrives here unless you join.' : 'You can still read what is here; nothing new arrives, whatever happens in the group.'}</p>
          {/if}
        </div>
        <div class="sect">
          <InfoHead label="Members · {gListed.length} of {chats.maxGroup}" icon="group">
            <p>Every message goes to each member separately, end-to-end encrypted.</p>
            <p>Only the owner can rename the group, add or remove members.</p>
          </InfoHead>
          <ul class="members">
            {#each gListed as p (p)}
              {@const waits = !gOut && !!grp.pending?.includes(p)}
              <li>
                <Avatar {chats} pub={p} name={chats.memberName(p, c.pub)} size={28} />
                <span class="mname mc{memberColour(p)}">{who(p)}</span>
                {#if p === grp.owner}<span class="owner"><Icon name="crown" /> owner</span>{/if}
                <!-- Added, but their app hasn't said yes yet: nothing is sent to them. -->
                {#if waits}<span class="owner">invited</span>{/if}
                <!-- A member on another trusted server: their copies go through my server to theirs. -->
                {#if p !== myPub && chats.isFar(p)}<span class="owner">on {chats.memberHost(p) || 'another server'}</span>{/if}
                <span class="mbtns">
                  {#if p === myPub}
                    <!-- nothing to do with myself here -->
                  {:else if gConfirm?.pub === p}
                    <button type="button" class="ghost small danger" disabled={gBusy} onclick={() => gDo(() => (gConfirm?.what === 'owner' ? chats.transferGroup(c.pub, p) : chats.removeMember(c.pub, p)))}>
                      {gConfirm.what === 'owner' ? 'Yes, make owner' : 'Yes, remove'}
                    </button>
                    <button type="button" class="ghost small" onclick={() => (gConfirm = null)}>Keep</button>
                  {:else}
                    {#if isContact(p)}
                      <button type="button" class="ghost small" onclick={() => void chats.open(p)}>Message</button>
                    {:else if !isBlocked(p)}
                      <button type="button" class="ghost small" disabled={gBusy} onclick={() => gDo(() => chats.addMember(p, chats.memberOwnName(p, c.pub)))}>Add contact</button>
                    {/if}
                    {#if iOwn && !gOut}
                      {#if !waits}<button type="button" class="ghost small" onclick={() => (gConfirm = { pub: p, what: 'owner' })}>Make owner</button>{/if}
                      <button type="button" class="ghost small danger" onclick={() => (gConfirm = { pub: p, what: 'remove' })}>Remove</button>
                    {/if}
                  {/if}
                </span>
              </li>
            {/each}
          </ul>
          {#if gConfirm?.what === 'owner'}
            <p class="muted small">The new owner alone can then rename the group, add and remove members. You stay a member.</p>
          {/if}
          {#if iOwn && !gOut}
            {#if gRoom === 0}
              <p class="muted small">The group is full: at most {chats.maxGroup} people here.</p>
            {:else if gAddable.length}
              <InfoHead label="Add members" icon="add-user">
                <p>They are asked first: each one is in the group once they tap Join.</p>
              </InfoHead>
              <ul class="members">
                {#each gAddable as p (p.pub)}
                  <li>
                    <label class="pick">
                      <input type="checkbox" checked={gAdd.includes(p.pub)} onchange={() => (gAdd = gAdd.includes(p.pub) ? gAdd.filter((x) => x !== p.pub) : [...gAdd, p.pub])} />
                      {displayName(p)}
                    </label>
                  </li>
                {/each}
              </ul>
              <div class="row">
                <button type="button" class="ghost" disabled={gBusy || !gAdd.length || gAdd.length > gRoom} onclick={() => gDo(async () => { await chats.addMembers(c.pub, gAdd); gAdd = []; })}>
                  Add{gAdd.length ? ` ${gAdd.length}` : ''}
                </button>
              </div>
              {#if gAdd.length > gRoom}<p class="muted small">Only {gRoom} more can join (at most {chats.maxGroup} people here).</p>{/if}
            {:else}
              <p class="muted small">All your contacts are in this group. Only contacts can be added.</p>
            {/if}
          {/if}
        </div>
        <div class="sect">
          <InfoHead label="Export" icon="export">
            <p>Your chat history as text or JSON. Photos, audio and files are not included.</p>
          </InfoHead>
          <div class="seg acts">
            <button type="button" onclick={() => exportChat('txt')}>Export .txt</button>
            <button type="button" onclick={() => exportChat('json')}>Export .json</button>
          </div>
        </div>
        <div class="seg dangerrow">
          {#if confirmClear}
            <button type="button" class="danger" onclick={clearHistory}>Yes, clear history</button>
            <button type="button" onclick={() => (confirmClear = false)}>Keep</button>
          {:else if confirmLeave}
            <button type="button" class="danger" disabled={gBusy} onclick={() => gDo(async () => { await chats.leaveGroup(c.pub); confirmLeave = false; })}>Yes, leave group</button>
            <button type="button" onclick={() => (confirmLeave = false)}>Stay</button>
          {:else if confirmDelete}
            <button type="button" class="danger" onclick={() => chats.remove(c.pub).then(onBack, (err) => ((confirmDelete = false), fail(err, 'Could not delete the chat.')))}>
              {gOut ? 'Yes, delete chat' : 'Yes, leave and delete'}
            </button>
            <button type="button" onclick={() => (confirmDelete = false)}>Keep</button>
          {:else}
            <button type="button" class="danger" onclick={() => (confirmClear = true)}>Clear history</button>
            {#if !gOut}<button type="button" class="danger" onclick={() => (confirmLeave = true)}><Icon name="leave" /> Leave group</button>{/if}
            <button type="button" class="danger" onclick={() => (confirmDelete = true)}>Delete chat</button>
          {/if}
        </div>
        {#if !gOut && iOwn && gMembers.length > 1}
          <p class="muted small">You own this group: make another member the owner before you leave.</p>
        {/if}
      </div>
      {:else}
      <div class="panel chatmenu">
        {#if !notes && chats.avatarUrl(c.pub)}
          <div class="bigav"><Avatar {chats} pub={c.pub} name={displayName(c)} size={72} /></div>
        {/if}
        <!-- Notes: no mute, archive or "Mark unread" (nothing comes in from anyone, and it should stay first);
             Pin sits beside Export notes below. Only a Notes chat muted or archived before still gets the way back. -->
        {#if notes && (muted || c.archived)}
        <div class="sect">
          <div class="seg four">
            {#each infoActs.filter((a) => a.id !== 'pin') as a (a.id)}{@render actBtn(a)}{/each}
          </div>
        </div>
        {/if}
        {#if !notes}
        <div class="sect">
          <InfoHead label="This chat">
            <p>
              Mute: no pop-ups or badge count, on this device only. If cha7 is closed, a general “New message” alert can
              still arrive: for privacy, it doesn't say which chat it's from.
            </p>
            {@render actsHelp()}
          </InfoHead>
          <div class="seg four">
            {#each infoActs as a (a.id)}{@render actBtn(a)}{/each}
          </div>
          {#if muted && c.mutedUntil}<p class="small" role="status">{muteLine}.</p>{/if}
        </div>
        {/if}
        <div class="sect" class:topline={!notes || muted || c.archived}>
          <label for="alias">Rename “{notes ? displayName(c) : c.name || displayName(c)}” on this device</label>
          <div class="row namerow">
            <input id="alias" bind:value={alias} maxlength="64" placeholder={c.name || 'Name'} />
            <button type="button" class="ghost" onclick={() => chats.rename(c.pub, alias)}>Save</button>
          </div>
        </div>
        {#if !notes && c.status === 'accepted'}
        <div class="sect">
          <InfoHead label="Disappearing messages" icon="timer">
            <p>New messages are deleted from every device this long after they were sent, photos and files too.</p>
          </InfoHead>
          <div class="seg choice">
            {#each TTL_CHOICES as t (t.ttl)}
              <button type="button" aria-pressed={(c.ttl ?? 0) === t.ttl} disabled={gBusy} onclick={() => gDo(() => chats.setTimer(c.pub, t.ttl))}>{t.label}</button>
            {/each}
          </div>
        </div>
        {/if}
        {#if notes}
        <!-- My notes: out as Markdown files, in from Markdown files or Google Keep. All on this device. -->
        <div class="sect">
          <InfoHead label="Notes" icon="note">
            <p>
              Export: one Markdown file per note, named after its title, with date and tags; photos and files in a “media”
              folder. Saved as a zip file. Made on this device: nothing goes to the server.
            </p>
          </InfoHead>
          <div class="seg acts">
            <button type="button" disabled={noteExportBusy} onclick={exportNotesZip}><Icon name="export" /> {noteExportBusy ? 'Exporting…' : 'Export notes'}</button>
            {#each infoActs.filter((a) => a.id === 'pin') as a (a.id)}{@render actBtn(a)}{/each}
          </div>
        </div>
        <div class="sect">
          <InfoHead label="Import notes" icon="import">
            <p>
              Markdown or text files (Obsidian, Joplin, Bear, a cha7 export), with the pictures they link to; or a Google
              Keep export (the Takeout .zip).
            </p>
            <p>Each file becomes a note with its date, labels become #tags. Imported notes sync across devices.</p>
          </InfoHead>
          <div class="seg acts">
            <button type="button" disabled={noteImportBusy} onclick={() => noteFilesInput?.click()}><Icon name="import" /> Import files or .zip</button>
            {#if canPickFolder}
              <button type="button" disabled={noteImportBusy} onclick={() => noteDirInput?.click()}><Icon name="folder" /> Import a folder</button>
            {/if}
          </div>
          <input bind:this={noteFilesInput} type="file" multiple accept=".md,.markdown,.txt,.zip,.json,.jpg,.jpeg,.png,.webp,.gif,application/zip,text/markdown,text/plain" hidden onchange={(e) => pickNotes(e.currentTarget)} />
          <input bind:this={noteDirInput} type="file" multiple webkitdirectory hidden onchange={(e) => pickNotes(e.currentTarget)} />
          {#if noteImport}
            {@const withPics = noteImport.drafts.filter((d) => d.images.length).length}
            <div class="importbox" role="group" aria-label="Import notes">
              <p class="small">
                <strong>{noteImport.drafts.length.toLocaleString()}</strong> {noteImport.drafts.length === 1 ? 'note' : 'notes'} from
                {noteImport.source === 'keep' ? 'Google Keep' : 'Markdown and text files'},
                {day(noteImport.drafts[0].ts)} – {day(noteImport.drafts.at(-1)!.ts)}{withPics ? `, ${withPics} with pictures` : ''}.
              </p>
              <p class="muted small">
                Importing the same files again adds nothing twice.
                {#if chats.multi}They are copied to your other devices {NOTE_IMPORT_BATCH} at a time, so a large import takes a while.{/if}
                {#if noteImport.drafts.some((d) => d.pinned)}cha7 pins one note: pinned notes come in unpinned.{/if}
              </p>
              <div class="seg">
                <button type="button" disabled={noteImportBusy} onclick={runNoteImport}>
                  {noteImportBusy ? `Importing… ${noteImportDone}/${noteImport.drafts.length}` : 'Import'}
                </button>
                <button type="button" disabled={noteImportBusy} onclick={() => (noteImport = null)}>Cancel</button>
              </div>
              {#if noteImportBusy}<progress max={noteImport.drafts.length} value={noteImportDone}></progress>{/if}
            </div>
          {/if}
        </div>
        {/if}
        <div class="sect">
          <InfoHead label={notes ? 'Export as one text' : 'Export'} icon="export">
            <p>Your chat history as text or JSON. Photos, audio and files are not included.</p>
          </InfoHead>
          <div class="seg acts">
            <button type="button" onclick={() => exportChat('txt')}>Export .txt</button>
            <button type="button" onclick={() => exportChat('json')}>Export .json</button>
          </div>
        </div>
        <div class="sect">
          <InfoHead label={notes ? 'Import a chat' : 'Import'} icon="import">
            <p>Your history from WhatsApp or Telegram. For a cha7 .txt export, use Import WhatsApp. Saved on this device only.</p>
          </InfoHead>
          <div class="seg acts">
            <button type="button" disabled={importBusy} onclick={() => waInput?.click()}>Import WhatsApp</button>
            <button type="button" disabled={importBusy} onclick={() => tgInput?.click()}>Import Telegram</button>
          </div>
          <input bind:this={waInput} type="file" accept=".zip,.txt,.md,application/zip,text/plain,text/markdown" hidden onchange={(e) => pickImport('whatsapp', e.currentTarget)} />
          <input bind:this={tgInput} type="file" accept=".json,.zip,application/json,application/zip" hidden onchange={(e) => pickImport('telegram', e.currentTarget)} />
          {#if importing}
            <div class="importbox" role="group" aria-label="Import">
              <p class="small">
                <strong>{importing.picked.chat.msgs.length.toLocaleString()}</strong> messages from
                {sourceName(importing.picked.chat.source)},
                {day(importing.picked.chat.msgs[0].ts)} – {day(importing.picked.chat.msgs.at(-1)!.ts)}.
              </p>
              <label for="impme">Which one is you?</label>
              <select id="impme" bind:value={importMe}>
                {#each importing.picked.chat.senders as s (s.id)}
                  <option value={s.id}>{s.name} ({s.count})</option>
                {/each}
              </select>
              <p class="muted small">The other side's messages go in as {displayName(c)}'s. Nothing is sent; importing the same file again adds nothing twice.</p>
              <div class="seg">
                <button type="button" disabled={importBusy || !importMe} onclick={runImport}>
                  {importBusy ? `Importing… ${importDone}/${importing.picked.chat.msgs.length}` : 'Import'}
                </button>
                <button type="button" disabled={importBusy} onclick={() => (importing = null)}>Cancel</button>
              </div>
            </div>
          {:else if importedHere > 0}
            {#if confirmUnimport}
              <p class="small">Remove the {importedHere.toLocaleString()} imported messages of this chat, with their photos? Messages sent and received in cha7 stay.</p>
              <div class="seg">
                <button type="button" class="danger" disabled={importBusy} onclick={unimport}>Yes, remove them</button>
                <button type="button" disabled={importBusy} onclick={() => (confirmUnimport = false)}>Keep</button>
              </div>
            {:else}
              <button type="button" class="ghost" disabled={importBusy} onclick={() => (confirmUnimport = true)}>Remove imported messages ({importedHere.toLocaleString()})</button>
            {/if}
          {/if}
        </div>
        <div class="seg dangerrow">
          {#if confirmClear}
            <button type="button" class="danger" onclick={clearHistory}>Yes, clear history</button>
            <button type="button" onclick={() => (confirmClear = false)}>Keep</button>
          {:else if confirmDelete}
            <button type="button" class="danger" onclick={() => chats.remove(c.pub).then(onBack)}>Yes, delete chat</button>
            <button type="button" onclick={() => (confirmDelete = false)}>Keep</button>
          {:else}
            <button type="button" class="danger" onclick={() => (confirmClear = true)}>Clear history</button>
            {#if notes}
              <!-- Nobody to block or remove in my own notes. -->
            {:else}
              {#if c.status === 'blocked'}
                <button type="button" onclick={() => chats.unblock(c.pub)}>Unblock</button>
              {:else}
                <button type="button" class="danger" onclick={() => chats.block(c.pub)}>Block</button>
              {/if}
              <button type="button" class="danger" onclick={() => (confirmDelete = true)}>Delete chat</button>
            {/if}
          {/if}
        </div>
        {#if !notes}
        <div class="sect topline">
          <InfoHead label="Safety number" icon="fingerprint">
            {#if c.verified}
              <p>You marked this number as verified. The mark is kept on your devices only; {displayName(c)} isn't told.</p>
            {:else}
              <p>Compared the numbers, in person or on a call? Mark it, and a tick shows next to the name. Only on your devices.</p>
            {/if}
          </InfoHead>
          <!-- 12 groups of 5 digits, 4 to a row, centred over the QR code: easy to read out and compare group by group. -->
          <code class="safety">{#each safety.split(' ') as g, i}{#if i}{' '}{/if}<span>{g}</span>{/each}</code>
          {#if safetyQr}<Qr text={safetyQr} label="Safety number as a QR code" />{/if}
          <p class="muted small">
            Compare this number with {displayName(c)}'s screen. If they match, nobody is listening in between.
            {#if canScan}Together? Scan their code instead.{/if}
          </p>
          <div class="seg acts">
            {#if canScan && safetyQr}
              <button type="button" onclick={() => (qrScan = true)}><Icon name="qr" /> Scan their code</button>
            {/if}
            <button type="button" onclick={() => gDo(() => chats.setVerified(c.pub, !c.verified))}>
              <Icon name="verified" /> {c.verified ? 'Remove verified' : 'Mark as verified'}
            </button>
          </div>
        </div>
        {/if}
      </div>
      {/if}
        </div>
      </div>
    {/if}

    {#if c.status === 'request'}
      <div class="note">
        <span>Not in your contacts.</span>
        <button type="button" onclick={() => chats.accept(c.pub)}>Accept</button>
        <button type="button" class="ghost danger" onclick={() => chats.block(c.pub)}>Block</button>
      </div>
    {:else if c.status === 'blocked'}
      <div class="note">
        <span>Blocked. Their messages are dropped.</span>
        <button type="button" class="ghost" onclick={() => chats.unblock(c.pub)}>Unblock</button>
      </div>
    {/if}
    {#if gInvite}
      <!-- Someone added me (back): nothing of the group is taken until I say yes. -->
      <div class="p2preq" role="alert">
        <div class="p2preqtitle"><Icon name="group" /> {chats.memberName(gInvite.by, c.pub)} added you{gOut === 'invited' ? '' : ' back'} to {gInvite.state.name}</div>
        <p class="small">
          {gInvite.state.members.length} people. Until you join, nothing from this group arrives here: no messages, no changes.
          Ignore tells nobody.
        </p>
        <div class="p2preqbtns">
          <button type="button" class="join" disabled={gBusy} onclick={() => gDo(() => chats.joinGroup(c.pub))}>Join</button>
          <button type="button" class="ghost" disabled={gBusy} onclick={() => gDo(async () => { const gone = gOut === 'invited'; await chats.ignoreInvite(c.pub); if (gone) onBack(); })}>Ignore</button>
        </div>
      </div>
    {/if}
    {#if p2pInvite && chats.canP2p(c)}
      <!-- A request lasts a minute: big and plain, one tap to join (the warning is right here). -->
      <div class="p2preq" role="alert">
        <div class="p2preqtitle"><Icon name="p2p" /> {displayName(c)} wants a P2P chat</div>
        <p class="small">{P2P_WARNING}</p>
        {#if chats.p2p.notes[c.pub] === 'norelay'}
          <p class="small warnline">The relay isn't available right now (relay only is on): try Join again in a moment.</p>
        {/if}
        <div class="p2preqbtns">
          <button type="button" class="join" onclick={() => chats.p2p.join(c.pub)}>Join</button>
          <button type="button" class="ghost" onclick={() => chats.p2p.decline(c.pub)}>Decline</button>
        </div>
      </div>
    {:else if p2pHere}
      <div class="note" role="status">
        <span><Icon name="p2p" /> P2P chat is open</span>
        <button type="button" onclick={() => (p2pOpen = true)}>Open</button>
        <button type="button" class="ghost danger" onclick={() => chats.p2p.end()}>End</button>
      </div>
    {:else if p2pNote}
      <div class="note" role="status">
        <span>{p2pNote}</span>
        <button type="button" class="x" aria-label="Dismiss" onclick={() => delete chats.p2p.notes[c.pub]}><Icon name="close" /></button>
      </div>
    {/if}
    {#if gcallLive && !gcallBlock && chats.canGroupCall(c)}
      <!-- A call is on in this group and I am not in it (I declined, missed it, or left): one tap joins. -->
      <div class="note" role="status">
        <span><Icon name="phone" /> A group call is on</span>
        <button type="button" onclick={() => chats.startGroupCall(c.pub)}>Join</button>
      </div>
    {/if}
    {#if gcallWhy && gcallBlock}
      <div class="note" role="status">
        <span><Icon name="phone" /> {gcallBlock}</span>
        <button type="button" class="x" aria-label="Dismiss" onclick={() => (gcallWhy = false)}><Icon name="close" /></button>
      </div>
    {/if}
    {#if callNote}
      <div class="note" role="status">
        <span><Icon name="phone" /> {callNote}</span>
        <button type="button" class="x" aria-label="Dismiss" onclick={() => delete chats.calls.notes[c.pub]}><Icon name="close" /></button>
      </div>
    {/if}

    {#if pin}
      <!-- The chat's pinned message: a tap goes to it, the x unpins it for everyone in the chat. -->
      <div class="pinbar">
        <button type="button" class="pinmain" title="Go to the pinned message" onclick={() => (listMode ? openNote(pin.id) : reveal(pin.id))}>
          <Icon name="pin" />
          <span class="pinbody">
            <span class="pinlabel">Pinned message</span>
            <span class="pintext">{pinText}</span>
          </span>
        </button>
        <button type="button" class="icon-btn" aria-label="Unpin" title="Unpin" onclick={unpin}><Icon name="close" /></button>
      </div>
    {/if}

    <!-- Delete's row in a message's menu, as it first shows: Delete, and at its right end the star, a button of
         its own (a line and a gap apart, wide enough for a finger). One tap stars or unstars and closes the menu.
         A row (role="group"): Left / Right move between the two, Up / Down take it as one line (lib/focus.ts).
         What can't be starred (lib/star.ts) has Delete alone. -->
    {#snippet delRow(m: Message, text: string, act: () => void)}
                {#if canStar(m)}
                  <div class="wide delrow" role="group">
                    <button type="button" role="menuitem" class="danger" onclick={act}><Icon name="trash" /> {text}</button>
                    <button type="button" role="menuitem" class="starbtn" class:on={m.starred} title={m.starred ? 'Unstar' : 'Star'} aria-label={m.starred ? 'Unstar' : 'Star'} onclick={() => toggleStar(m)}><Icon name={m.starred ? 'star' : 'star-off'} /></button>
                  </div>
                {:else}
                  <button type="button" role="menuitem" class="danger wide" onclick={act}><Icon name="trash" /> {text}</button>
                {/if}
    {/snippet}

    <!-- A message's menu (under its bubble; for a photo of an album, under the album). -->
    {#snippet msgMenu(m: Message)}
              <MsgMenu reactions={!m.deleted && !m.imported && !frozen && !m.trash && !m.rmd} mine={m.reactMe} onReact={(e) => reactTo(m, e)} onGrow={menuGrew}>
                {#if notes && m.rmd}
                  <!-- A reminder that arrived: set it again, copy what it is about, or delete it. Nothing to edit, reply to, forward or archive. -->
                  <button type="button" role="menuitem" onclick={() => openRemind(m)}><Icon name="bell" /> Remind me again</button>
                  {#if remindedQuote(m)?.snippet}
                    <button type="button" role="menuitem" onclick={() => copyReminder(m)}><Icon name="copy" /> Copy</button>
                  {/if}
                  <button type="button" role="menuitem" onclick={() => startSelect(m.id)}><Icon name="check" /> Select</button>
                  <hr class="menusep" />
                  <button type="button" role="menuitem" class="danger wide" onclick={() => delReminder(m)}><Icon name="trash" /> Delete</button>
                {:else if notes && m.trash}
                  <!-- A note in the trash: read it, take it back, or delete it for good (asked first). -->
                  <button type="button" role="menuitem" onclick={() => openNote(m.id)}><Icon name="note" /> Open note</button>
                  <button type="button" role="menuitem" onclick={() => restoreNotes(trashedWith(m))}><Icon name="undo" /> Restore</button>
                  <hr class="menusep" />
                  {#if delAsk === m.id}
                    <button type="button" role="menuitem" class="danger wide" onclick={() => purgeNotes(trashedWith(m))}><Icon name="trash" /> Yes, delete for ever</button>
                    <button type="button" role="menuitem" class="wide" onclick={() => (delAsk = null)}>Cancel</button>
                  {:else}
                    <button type="button" role="menuitem" class="danger wide" onclick={() => (delAsk = m.id)}><Icon name="trash" /> Delete for ever…</button>
                  {/if}
                {:else}
                <!-- Two columns, most used first: Reply | Copy, Forward | Edit, Select | Pin (an entry that is
                     missing leaves no hole: the rest move up). Then a line, and Delete over the full width. -->
                {#if !m.deleted && !frozen}
                  <button type="button" role="menuitem" onclick={() => startReply(m)}><Icon name="reply" /> Reply</button>
                {/if}
                <!-- In a group, on a contact's message: answer them alone, in the chat with them. -->
                {#if grp && !m.out && m.from && !m.deleted && !m.sys && isContact(m.from)}
                  <button type="button" role="menuitem" onclick={() => replyPrivately(m)}><Icon name="user" /> Reply privately</button>
                {/if}
                <!-- A view-once message: no copy, no forward (and no edit: canEdit). -->
                {#if !m.deleted && m.text && !m.once}
                  <button type="button" role="menuitem" onclick={() => copy(m)}><Icon name="copy" /> Copy</button>
                {/if}
                {#if !m.deleted && m.loc}
                  <button type="button" role="menuitem" onclick={() => copyCoords(m)}><Icon name="copy" /> Copy coordinates</button>
                {/if}
                <!-- (A shared place is not forwarded: where someone is doesn't get passed on with one tap.) -->
                {#if !m.deleted && !m.once && (m.text || m.media || m.card)}
                  <button type="button" role="menuitem" onclick={() => openForward([m])}><Icon name="forward" /> Forward</button>
                {/if}
                {#if chats.canEdit(m) && !frozen}
                  <button type="button" role="menuitem" onclick={() => startEdit(m)}>
                    <Icon name="edit" /> {m.media ? 'Edit caption' : 'Edit'}{#if !notes}<span class="left">{editLeft(m)}</span>{/if}
                  </button>
                {/if}
                <button type="button" role="menuitem" onclick={() => startSelect(m.id)}><Icon name="check" /> Select</button>
                {#if notes && !m.deleted && !m.sys}
                  <!-- My notes: the note on its own page, and out of the way (under "Archived" in the tag row). -->
                  <button type="button" role="menuitem" onclick={() => openNote(m.id)}><Icon name="note" /> Open note</button>
                  <button type="button" role="menuitem" onclick={() => archiveNote(m)}><Icon name="archive" /> {m.arch ? 'Unarchive' : 'Archive'}</button>
                {/if}
                <!-- One pinned message per chat: pinning another one replaces it. -->
                {#if pin?.id === m.id}
                  <button type="button" role="menuitem" onclick={unpin}><Icon name="pin" /> Unpin</button>
                {:else if canPin(m)}
                  <button type="button" role="menuitem" onclick={() => pinMsg(m)}><Icon name="pin" /> Pin</button>
                {/if}
                <!-- Remind me: my inbox holds a sealed note to myself until the time I pick; it arrives in my notes. -->
                {#if chats.canRemind(m)}
                  {@const rm = chats.reminderOf(m.peer, m.id)}
                  <button type="button" role="menuitem" onclick={() => openRemind(m)}>
                    <Icon name="bell" /> {rm ? 'Reminder' : 'Remind me'}{#if rm}<span class="left">{whenText(rm.at, clockNow())}</span>{/if}
                  </button>
                {/if}
                {#if m.out && m.mem && !m.deleted && Object.keys(m.mem).length}
                  <!-- My message in a group: how many got and read it, then each member with the time. -->
                  <!-- N/M: of the members in the group now (not me, not who left or was removed, not someone I blocked). -->
                  {@const counted = counts(m)}
                  {#if Object.keys(counted).length}
                    <span class="muted small hint stamps" role="note">{groupTally(counted, showRead)}</span>
                  {/if}
                  {#each Object.entries(m.mem) as [p, s] (p)}
                    <span class="muted small hint stamps" role="note">{chats.memberName(p, c.pub)}: {memberLine(s)}{counted[p] ? '' : isBlocked(p) ? ' · blocked, not counted' : ' · no longer in the group'}</span>
                  {/each}
                {/if}
                <hr class="menusep" />
                <!-- Delete: one entry. Where "for everyone" is possible it asks which first, so the two can't be mixed up. -->
                {#if notes}
                  <!-- My notes: nobody else has it. One Delete, on all my devices: to the trash, for 30 days. -->
                  {@render delRow(m, 'Delete', () => delForMe(m))}
                {:else if !chats.canDeleteForAll(m)}
                  {@render delRow(m, 'Delete for me', () => delForMe(m))}
                {:else if confirmAll === m.id}
                  <button type="button" role="menuitem" class="danger wide" onclick={() => delForAll(m)}><Icon name="trash" /> Yes, delete for everyone</button>
                  <button type="button" role="menuitem" class="wide" onclick={() => (confirmAll = null)}>Cancel</button>
                {:else if delAsk === m.id}
                  <button type="button" role="menuitem" class="danger wide" onclick={() => delForMe(m)}><Icon name="trash" /> Delete for me</button>
                  <button type="button" role="menuitem" class="danger wide" onclick={() => (confirmAll = m.id)}><Icon name="trash" /> Delete for everyone</button>
                  <button type="button" role="menuitem" class="wide" onclick={() => (delAsk = null)}>Cancel</button>
                {:else}
                  {@render delRow(m, 'Delete…', () => (delAsk = m.id))}
                {/if}
                {/if}
              </MsgMenu>
    {/snippet}

    <!-- Inside a bubble, at the end of its last line: a pencil if edited (the time of the edit on hover or tap),
         the disappearing timer, the time, my ticks (a clock while it waits, "!" if it wasn't sent).
         `m`: the message; `tm`: the row the time and ticks are of (an album: its last photo);
         `shown`: my message's status, or null (theirs, or no ticks here). `star`: a small star before the
         time, on a starred message (an album shows it on the photo instead). Kept free of white space:
         it sits in the bubble's pre-wrap text. -->
    {#snippet meta(m: Message, tm: Message, shown: string | null, noTime = false, star = !!m.starred && canStar(m))}<span class="meta"
        >{#if m.edited && !m.deleted}<button type="button" class="ed" title={editedText(m)} aria-label={editedText(m)} aria-expanded={edShown === m.id} onclick={() => (edShown = edShown === m.id ? null : m.id)}
            ><Icon name="edit" />{#if edShown === m.id}<span>{editedText(m)}</span>{/if}</button
          >{/if}{#if chats.reminderOf(m.peer, m.id)}{@const rm = chats.reminderOf(m.peer, m.id)}<button type="button" class="ed rem" title="Reminder" aria-label={`Reminder: ${whenText(rm?.at ?? 0, clockNow())}`} onclick={() => openRemind(m)}
            ><Icon name="bell" /><span>{whenText(rm?.at ?? 0, clockNow())}</span></button
          >{/if}{#if tm.exp}<span class="exp" title={`Disappears ${new Date(tm.exp).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`}><Icon name="timer" label="Disappearing message" /></span
          >{/if}{#if star}<span class="star" title="Starred"><Icon name="star" label="Starred" /></span>{/if}{#if !noTime}<span>{time(tm.ts)}</span>{/if}{#if m.imported}<span>· {sourceName(m.imported)}</span>{/if}{@render ticks(tm, shown)}</span
      >{/snippet}

    <!-- My message's status: a clock while it waits to be sent, a red "!" if it wasn't, else the ticks. -->
    {#snippet ticks(tm: Message, shown: string | null)}{#if shown === 'failed'}<span class="tick bad" title="Not sent" role="img" aria-label="Not sent">!</span
        >{:else if shown === 'sending'}<span class="tick" title={label(shown)}><Icon name="clock" label={label(shown)} /></span
        >{:else if shown}{@const st = shown === 'read' && !showRead ? 'delivered' : shown}<span class="tick" class:read={st === 'read'} title={tickTitle(tm, st)}
          ><Icon name={st === 'sent' ? 'check' : 'check-double'} label={label(st)} /></span
        >{/if}{/snippet}

    <!-- On a photo or video that has no bubble: nothing, unless it waits (a clock), wasn't sent ("!"), disappears (the timer)
         or is starred (the star; `star` false for an album, whose photos carry their own). -->
    {#snippet picStat(tm: Message, shown: string | null, star = !!tm.starred && canStar(tm))}
      {#if shown === 'sending' || shown === 'failed' || tm.exp || star}
        <span class="picstat">
          {#if star}<span class="star" title="Starred"><Icon name="star" label="Starred" /></span>{/if}
          {#if tm.exp}<span class="exp" title={`Disappears ${new Date(tm.exp).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`}><Icon name="timer" label="Disappearing message" /></span>{/if}
          {#if shown === 'sending' || shown === 'failed'}{@render ticks(tm, shown)}{/if}
        </span>
      {/if}
    {/snippet}

    <!-- The quote above a reply: a tap goes to the quoted message. -->
    {#snippet quoteOf(stored: Quote)}
                {@const q = liveQuote(stored)}
                <QuoteBox name={authorName(q)} kind={q.kind} text={quoteText(q, onceIds.has(q.id))} onclick={() => reveal(q.id)} />
    {/snippet}

    {#if listMode}
      <!-- My notes as a list of cards. (The chat stays where it was, out of sight.) -->
      <NotesList
        {chats}
        peer={c.pub}
        pinned={pin?.id}
        tag={noteTag}
        filter={noteFilter}
        {shelf}
        query={term}
        onOpen={(id) => openNote(id)}
        onNew={() => openNote(null)}
        onRestore={restoreNotes}
        onPurge={purgeNotes}
        onEmpty={emptyTrash} />
    {/if}
    {#if notePage}
      {#key notePage}
        <NotePage
          bind:this={notePageEl}
          {chats}
          peer={c.pub}
          id={notePage.id}
          pinned={pin?.id}
          onClose={() => (notePage = null)}
          onDelete={deleteNote}
          onPurge={(rowsOf) => purgeNotes(rowsOf.map((x) => x.id))}
          onOpenImage={(url, mime, m) => openViewer(url, mime, m)}
          onTag={tagTap}
          onRemind={openRemind} />
      {/key}
    {/if}

    <ol class="log" class:away={listMode} bind:this={log} onscroll={onScroll}>
      <!-- The one floating day label (the separators below repeat it for screen readers and the keyboard). -->
      <li class="floatday" aria-hidden="true">
        {#if floatDay !== null}
          <button type="button" tabindex="-1" title="Jump to date" onclick={() => pickDate(floatDay ?? undefined)}>{day(floatDay)}</button>
        {/if}
      </li>
      {#if chats.hasOlder}
        <li class="older">
          <button type="button" class="ghost small" onclick={loadOlder} disabled={chats.loadingOlder}>
            {chats.loadingOlder ? 'Loading…' : 'Earlier messages'}
          </button>
        </li>
      {/if}
      {#each rows as r (chats.messages[r.i].id)}
        {@const i = r.i}
        {@const m = chats.messages[i]}
        {@const first = startsRun(i)}
        {@const last = endsRun(i + r.n - 1)}

        {#if r.day}<li class="day" data-ts={m.ts}><button type="button" title="Jump to date" onclick={() => pickDate(m.ts)}>{day(m.ts)}</button></li>{/if}
        {#if m.id === chats.unreadFrom}<li class="unread"><span>Unread messages</span></li>{/if}
        {#if m.sys}
        <!-- A line about the group itself (someone joined, left, a new name): not a message. -->
        <li class="sysline" data-id={m.id}><span>{sysLine(m)}</span></li>
        {:else if r.n > 1}
        <!-- An album: photos sent together, as one grid. Each photo is still its own message:
             its menu opens with a long-press, a right-click or the button in its corner. -->
        {@const items = chats.messages.slice(i, i + r.n)}
        {@const tail = items[items.length - 1]}
        {@const opened = items.find((x) => x.id === menuFor)}
        <!-- One status for the album: that of the photo that is furthest behind. -->
        {@const albumShown = m.out && !notes ? albumStatus(items) : null}
        {@const bareAlbum = !m.text && !m.reply}
        {@const albumMeta = last || items.some(needsMeta)}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <li
          class="msg"
          class:out={m.out}
          data-id={m.id}
          onpointerdown={rowDown}
          ondblclick={(e) => rowDblClick(e, m)}
          class:g-cont={!first}
          class:g-first={first && !last}
          class:g-mid={!first && !last}
          class:g-last={!first && last}>
          <div class="wrap">
          {#if grp && !m.out && m.from && first}
            <span class="sender mc{memberColour(m.from)}">{chats.memberName(m.from, c.pub)}</span>
          {/if}
          <div
            class="bubble pic"
            class:nobub={bareAlbum}
            class:hit={searching && items.some((x) => hitSet.has(x.id))}
            class:cur={searching && items.some((x) => x.id === hitId)}
            role="group"
            aria-label={`Album, ${items.length} photos`}>
            {#if m.reply}{@render quoteOf(m.reply)}{/if}
            <div class="albgrid" class:odd={items.length % 2 === 1}>
              {#each items as it, k (it.id)}
                <!-- svelte-ignore a11y_no_static_element_interactions -->
                <div
                  class="tile"
                  class:flash={flashId === it.id}
                  class:on={selecting && picked.includes(it.id)}
                  data-id={k ? it.id : undefined}
                  onpointerdown={(e) => tileDown(e, it)}
                  onpointermove={swipeMove}
                  onpointerup={swipeEnd}
                  onpointercancel={swipeCancel}
                  onclickcapture={(e) => {
                    if (suppressClick) {
                      suppressClick = false;
                      e.preventDefault();
                      e.stopPropagation();
                      return;
                    }
                    if (!selecting) return;
                    e.preventDefault();
                    e.stopPropagation();
                    togglePick(it.id);
                  }}
                  oncontextmenu={(e) => {
                    e.preventDefault();
                    // Android fires contextmenu for the same long-press that just opened the menu.
                    if (Date.now() - holdFiredAt < 800) return;
                    if (selecting) {
                      togglePick(it.id);
                      return;
                    }
                    menuFor = it.id;
                    confirmAll = null;
                    delAsk = null;
                  }}>
                  <MediaView {chats} m={it} tile onOpenImage={(url, mime) => openViewer(url, mime, it)} />
                  {#if it.reactMe || it.reactThem || it.reacts}
                    <span class="treact" aria-label="Reactions">{#each reactSummary(it) as x (x.e)}{x.e}{#if x.n > 1}<span class="rn">{x.n}</span>{/if}{/each}</span>
                  {/if}
                  <!-- A starred photo of an album: the star on the photo itself (the album's time is not this photo's alone). -->
                  {#if it.starred && canStar(it)}<span class="tstar" title="Starred"><Icon name="star" label="Starred" /></span>{/if}
                  {#if !selecting}
                    <button
                      type="button"
                      class="more tmore"
                      class:open={menuFor === it.id}
                      aria-label="Photo options"
                      aria-expanded={menuFor === it.id}
                      onclick={() => ((menuFor = menuFor === it.id ? null : it.id), (confirmAll = null))}><Icon name="more" /></button>
                  {/if}
                </div>
              {/each}
            </div>
            <!-- A caption keeps the bubble, with the time and ticks at its end. Photos alone: only a clock or "!" on them. -->
            {#if m.text}<div class="text"><FormattedText text={shownText(m)} mentions={m.mentions?.length ? mentionNames(m) : []} mentionsMe={!!m.mentions?.includes(myPub)} onTag={(t) => tagTap(t, m.id)} />{#if albumMeta}{@render meta(m, tail, albumShown, false, false)}{/if}</div>
            {:else if !bareAlbum}{#if albumMeta}<span class="metarow">{@render meta(m, tail, albumShown, false, false)}</span>{/if}
            {:else}{@render picStat(tail, albumShown, false)}{/if}
          </div>
          {#if albumShown === 'failed' || (m.out && !notes && items.some((x) => x.mem && unreached(counts(x)).length))}
            <div class="under">
              <button type="button" class="link retry" onclick={() => retryAlbum(items)}><Icon name="warn" /> Not sent · retry</button>
            </div>
          {/if}
          {#if opened}{@render msgMenu(opened)}{/if}
          </div>
        </li>
        {:else}
        {@const big = bigOf(m)}
        <!-- My message's status as shown (null: theirs, a note, an imported or deleted one: no ticks). -->
        {@const shown = m.out && !m.deleted && !notes && !m.imported ? statusOf(m) : null}
        <!-- A photo or video by itself: no bubble, no time, no ticks. A caption, a quote or "Forwarded" keeps the bubble. -->
        {@const picOnly = bareMedia(m)}
        <!-- A voice message or audio shows no time. -->
        {@const noTime = m.media?.kind === 'audio' && !m.deleted}
        <!-- In a run of messages close together only the last shows its time and ticks (and one still sending or failed). -->
        {@const showMeta = last || needsMeta(m)}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <li
          class="msg"
          class:out={m.out}
          data-id={m.id}
          onpointerdown={rowDown}
          ondblclick={(e) => rowDblClick(e, m)}
          class:swiping={swipe?.id === m.id}
          class:picked={selecting && picked.includes(m.id)}
          class:g-cont={!first}
          class:g-first={first && !last}
          class:g-mid={!first && !last}
          class:g-last={!first && last}>
          <!-- Swipe: right edits mine / quotes theirs, left deletes mine. A touch
               long-press or a right-click opens the menu (Select is in it). -->
          {#if swipe?.id === m.id}
            <span
              class="swipe-hint"
              class:left={(swipe?.dx ?? 0) > 0}
              class:right={(swipe?.dx ?? 0) < 0}
              class:armed={swipe?.armed}
              aria-hidden="true"><Icon name={swipe?.action === 'edit' ? 'edit' : 'reply'} /></span>
          {/if}
          <div class="wrap">
          {#if grp && !m.out && m.from && first}
            <!-- Group chat: who wrote it, in that member's colour. -->
            <span class="sender mc{memberColour(m.from)}">{chats.memberName(m.from, c.pub)}</span>
          {/if}
          <div
            class="bubble"
            use:swipeOffset={swipe?.id === m.id ? swipe.dx : 0}
            class:flash={flashId === m.id}
            class:hit={searching && hitSet.has(m.id)}
            class:cur={searching && hitId === m.id}
            class:deleted={m.deleted}
            class:bare={big > 0 && !m.reply && !m.fwd}
            class:pic={(m.media?.kind === 'image' || m.media?.kind === 'video') && !m.deleted && !m.once}
            class:nobub={picOnly}
            role="group"
            onpointerdown={(e) => swipeStart(e, m)}
            onpointermove={swipeMove}
            onpointerup={swipeEnd}
            onpointercancel={swipeCancel}
            onclickcapture={(e) => {
              if (suppressClick) {
                suppressClick = false;
                e.preventDefault();
                e.stopPropagation();
                return;
              }
              if (!selecting) {
                doubleTap(e, m);
                return;
              }
              e.preventDefault();
              e.stopPropagation();
              togglePick(m.id);
            }}
            ondblclick={(e) => dblClick(e, m)}
            oncontextmenu={(e) => {
              e.preventDefault();
              // Android fires contextmenu for the same long-press that just opened the menu.
              if (Date.now() - holdFiredAt < 800) return;
              if (selecting) {
                togglePick(m.id);
                return;
              }
              menuFor = m.id;
              confirmAll = null;
              delAsk = null;
            }}>
            {#if m.deleted}
              <div class="text gone"><Icon name="ban" /> {m.out ? 'You deleted this message' : 'This message was deleted'}{@render meta(m, m, null)}</div>
            {:else}
              {#if m.rmd}
                {@const rq = remindedQuote(m)}
                <!-- A reminder that arrived: what it is about (as it is now if it is on screen, else as it was when I set it). A tap goes there. -->
                <span class="fwd rmdhead"><Icon name="bell" /> Reminder</span>
                {#if rq}<QuoteBox name={remindedFrom(m)} kind={rq.kind} text={quoteText(rq)} onclick={() => m.rmd && goTo(m.rmd.peer, m.rmd.id)} />{/if}
              {:else if m.reply}{@render quoteOf(m.reply)}{/if}
              {#if m.fwd}<span class="fwd"><Icon name="forward" /> Forwarded</span>{/if}
              {#if m.once}
                <!-- View once: a closed bubble, never the content. A tap opens a received one, one time. -->
                {@const ost = onceState(m, clockNow())}
                {#if canOpenOnce(m, clockNow())}
                  <button type="button" class="once open" disabled={onceBusy !== null} onclick={(e) => clickOnce(e, m)}>
                    <Icon name={onceIcon(m.once.k)} />
                    <span>{onceBusy === m.id ? 'Opening…' : onceLabel(m, clockNow())}</span>
                  </button>
                {:else}
                  <div class="once">
                    <Icon name={m.out || ost === 'none' ? onceIcon(m.once.k) : 'eye-slash'} />
                    <span>{onceLabel(m, clockNow())}</span>
                  </div>
                {/if}
              {:else}
              <!-- A file with no text: the time and ticks stand on the file's size line, not on a line of their own. -->
              {#snippet fileTail()}<span class="metarow">{@render meta(m, m, shown, noTime)}</span>{/snippet}
              {#if m.media}<MediaView {chats} {m} onOpenImage={(url, mime) => openViewer(url, mime, m)} tail={m.media.kind === 'file' && !m.text && showMeta && !(noTime && !shown && !m.exp && !m.imported && !m.starred) ? fileTail : undefined} />{/if}
              {#if m.card}
                <!-- A shared contact: a name and a button. Nobody is added without a tap on "Add". -->
                {@const known = contactOf(m.card.pub)}
                <div class="card">
                  {#if chats.avatarUrl(m.card.pub)}
                    <Avatar {chats} pub={m.card.pub} name={cardName(m.card)} size={32} />
                  {:else}
                    <span class="cardicon" aria-hidden="true"><Icon name="contact" /></span>
                  {/if}
                  <span class="cardmain">
                    <span class="cardname">{cardName(m.card)}</span>
                    <span class="muted small">{m.card.h && !known ? `Contact on ${m.card.h}` : 'Contact'}</span>
                  </span>
                  {#if m.card.pub === myPub}
                    <span class="muted small">You</span>
                  {:else if known?.status === 'blocked'}
                    <span class="muted small">Blocked</span>
                  {:else if known?.status === 'accepted'}
                    <button type="button" class="ghost small" onclick={() => onOpenChat(m.card!.pub)}>Open chat</button>
                  {:else}
                    <button type="button" class="small" disabled={cardBusy || chats.status === 'removed'} onclick={() => addCard(m.card!)}>Add</button>
                  {/if}
                </div>
              {:else if m.loc}
                <!-- A shared place: numbers only. No map is drawn and nothing is loaded; "Open in …" is a link the person taps. -->
                {@const link = mapsLink(m.loc, mapsFor)}
                <div class="locb">
                  <span class="lochead"><Icon name="location" /> Location</span>
                  <span class="loccoords">{coordsText(m.loc)}</span>
                  <span class="muted small">{accText(m.loc.acc)}</span>
                  <span class="locbtns">
                    <a href={link.href} target={link.href.startsWith('https:') ? '_blank' : undefined} rel="noopener noreferrer">{link.label}</a>
                    <button type="button" class="link" onclick={() => copyCoords(m)}>Copy coordinates</button>
                  </span>
                </div>
              {/if}
              <!-- The time and ticks: at the end of the last line of the text (a new line only if that one is full). -->
              {#if m.text}<div class="text"><FormattedText text={shownText(m)} {big} mentions={m.mentions?.length ? mentionNames(m) : []} mentionsMe={!!m.mentions?.includes(myPub)} onTask={taskTap(m)} onTag={(t) => tagTap(t, m.id)} />{#if !big && showMeta}{@render meta(m, m, shown, noTime)}{/if}</div>{/if}
              {#if notes && (m.note || m.text.length > NOTE_CUT)}
                <!-- A long note: the chat draws its start; the whole note is on its page. (One from another device: until its text is here, its title and tags.) -->
                <div class="notemore">
                  {#if m.note}<span class="muted small">{m.note.error ? 'Long note · its text is not here yet' : 'Long note · its text is on its way'}</span>{/if}
                  <button type="button" class="link" onclick={() => openNote(m.id)}><Icon name="note" /> Open note</button>
                </div>
              {/if}
              {/if}
              <!-- No text to end with (a file, a voice message, a contact, a place, view once, one big emoji): a line of their own. -->
              {#if picOnly}{@render picStat(m, shown)}
              {:else if showMeta && (!m.text || m.once || big) && !(noTime && !shown && !m.exp && !m.imported && !m.starred) && !(m.media?.kind === 'file' && !m.text && !m.once)}<span class="metarow">{@render meta(m, m, shown, noTime)}</span>{/if}
            {/if}
            <!-- Options: just outside the bubble, vertically centred (left of mine, right of theirs). -->
            {#if !selecting}
              <button
                type="button"
                class="more"
                class:open={menuFor === m.id}
                aria-label="Message options"
                aria-expanded={menuFor === m.id}
                onclick={() => ((menuFor = menuFor === m.id ? null : m.id), (confirmAll = null))}><Icon name="more" /></button>
            {/if}
          </div>
          {#if !m.deleted && (m.reactMe || m.reactThem || m.reacts)}
            {@const rs = reactSummary(m)}
            {#if rs.length}
            <Reacts items={rs} mine={!!m.reactMe} {frozen} onRemove={() => m.reactMe && reactTo(m, m.reactMe as Reaction)} />
            {/if}
          {/if}
          {#if shown}
            <!-- Under the bubble: only what needs a line of its own (not sent, who it didn't reach, whose copy waits). -->
            {@const mem = m.mem ? counts(m) : undefined}
            {#if shown === 'failed' || unreached(mem).length || (shown !== 'sending' && waitingFor(mem).length)}
              <div class="under">
                {#if shown !== 'failed' && unreached(mem).length}
                  <!-- A group message that reached some members: say who it didn't reach. -->
                  <button type="button" class="link retry" onclick={() => retry(m)}><Icon name="warn" /> Not delivered to {unreached(mem).map((p) => chats.memberName(p, c.pub)).join(', ')} · retry</button>
                {/if}
                {#if shown !== 'sending' && shown !== 'failed' && waitingFor(mem).length}
                  <!-- It is out, but a member's copy still waits (their inbox is busy or full): say whose, the ticks stay. -->
                  <span class="edited">waiting for {waitingFor(mem).map((p) => chats.memberName(p, c.pub)).join(', ')}</span>
                {/if}
                {#if shown === 'failed'}
                  <button type="button" class="link retry" onclick={() => retry(m)}><Icon name="warn" /> Not sent · retry</button>
                {/if}
              </div>
            {/if}
          {/if}
            {#if menuFor === m.id}{@render msgMenu(m)}{/if}
          </div>
        </li>
        {/if}
      {:else}
        <li class="empty">{grp ? 'No messages yet.' : notes && showTrash ? 'No notes of the trash in this part of the chat.' : notes && showArch ? 'No archived notes in this part of the chat.' : notes && chats.messages.length ? 'Every note here is archived or in the trash.' : `Say hi to ${displayName(c)}.`}</li>
      {/each}
      {#if chats.hasNewer}
        <li class="older">
          <button type="button" class="ghost small" onclick={loadNewer} disabled={chats.loadingNewer}>
            {chats.loadingNewer ? 'Loading…' : 'Later messages'}
          </button>
        </li>
      {/if}
    </ol>

    {#if !stick && chats.messages.length && !listMode}
      <button type="button" class="jump" class:new={unseen > 0} onclick={jumpLatest}>
        <Icon name="down" /> {unseen ? `${unseen} new` : 'Latest'}
      </button>
    {/if}

    {#if undoMsgs.length}
      <div class="undo" role="status">
        <Icon name="trash" />
        <span class="grow">{undoMsgs.length === 1 ? 'Deleted for you' : `${undoMsgs.length} messages deleted`}</span>
        <button type="button" class="ghost small" onclick={undoDelete}>Undo</button>
        <button type="button" class="icon-btn" aria-label="Dismiss" onclick={dismissUndo}><Icon name="close" /></button>
      </div>
    {/if}

    {#if error || chatError}<p class="error" role="alert">{error || chatError}</p>{/if}
    {#if notice}<p class="note" role="status"><span>{notice}</span></p>{/if}

    {#if forwarding}
      <div class="panel fwdpick" role="dialog" aria-label="Forward to" use:trapFocus>
        <div class="fwdhead">
          <h2>{forwarding.length === 1 ? 'Forward to' : `Forward ${forwarding.length} messages to`}</h2>
          <button type="button" class="icon-btn" aria-label="Cancel" disabled={fwdBusy} onclick={() => (forwarding = null)}><Icon name="close" /></button>
        </div>
        <!-- Tick up to three chats (contacts, Notes, groups I am in), then Forward. -->
        <ul class="fwdlist">
          {#each forwardTargets as t (t.pub)}
            {@const on = fwdTo.includes(t.pub)}
            <li>
              <label class="pick" class:off={!on && fwdFull}>
                <input type="checkbox" checked={on} disabled={fwdBusy || (!on && fwdFull)} onchange={() => toggleFwd(t.pub)} />
                <span class="fwdname">{displayName(t)}</span>
                {#if t.pub === c.pub}<span class="muted small">this chat</span>{/if}
              </label>
            </li>
          {:else}
            <li class="muted small">No chats to forward to.</li>
          {/each}
        </ul>
        <div class="fwdfoot">
          <span class="muted small" role="status">{fwdFull ? `Up to ${MAX_FORWARD_CHATS} chats` : ''}</span>
          <button type="button" disabled={!fwdPicked.length || fwdBusy} onclick={forwardGo}>
            <Icon name="forward" /> {fwdBusy ? 'Forwarding…' : fwdPicked.length ? `Forward (${fwdPicked.length})` : 'Forward'}
          </button>
        </div>
      </div>
    {/if}
    {#if chats.status !== 'online' && queuedHere}
      <p class="note" role="status"><span>Offline · {queuedHere} waiting to send</span></p>
    {/if}

    {#if sharing}
      <!-- Share a contact: pick one of my contacts, then Send. -->
      <div class="panel fwdpick" role="dialog" aria-label="Share a contact" use:trapFocus>
        <div class="fwdhead">
          <h2>Share a contact</h2>
          <button type="button" class="icon-btn" aria-label="Cancel" disabled={shareBusy} onclick={() => (sharing = false)}><Icon name="close" /></button>
        </div>
        <ul class="fwdlist">
          {#each shareable as p (p.pub)}
            <li>
              <label class="pick">
                <input type="radio" name="sharewho" checked={shareWho === p.pub} disabled={shareBusy} onchange={() => (shareWho = p.pub)} />
                <span class="fwdname">{displayName(p)}</span>
              </label>
            </li>
          {:else}
            <li class="muted small">No contacts to share.</li>
          {/each}
        </ul>
        <div class="fwdfoot">
          <span class="muted small">Sends their name and key. {grp ? 'Members' : notes ? 'You' : displayName(c)} can then add them.</span>
          <button type="button" disabled={!shareWho || shareBusy} onclick={shareGo}><Icon name="send" /> {shareBusy ? 'Sending…' : 'Send'}</button>
        </div>
      </div>
    {/if}

    {#if locDraft}
      <!-- Share a location: one reading of this device's position; nothing leaves before Send. -->
      <div class="panel preview" role="group" aria-label="Location to send">
        <div class="paudio">
          <Icon name="location" />
          {#if locDraft.st === 'asking'}
            <span class="pname" role="status">Finding where you are…</span>
          {:else if locDraft.st === 'error'}
            <span class="pname" role="alert">{locDraft.msg}</span>
          {:else}
            <span class="pname loccoords">{coordsText(locDraft.loc)}</span>
          {/if}
        </div>
        {#if locDraft.st === 'ready'}
          <span class="pinfo">Your position now, {accText(locDraft.loc.acc)}. Sent once: it doesn't follow you.</span>
        {/if}
        <div class="pcap locrow">
          {#if locDraft.st === 'error'}
            <button type="button" class="ghost small" onclick={askLocation}>Try again</button>
          {/if}
          <span class="grow"></span>
          <button type="button" class="icon-btn" aria-label="Cancel" title="Cancel" onclick={cancelLocation}><Icon name="close" /></button>
          <button type="button" class="icon-btn solid" aria-label="Send location" title="Send" disabled={locDraft.st !== 'ready'} onclick={sendLocation}><Icon name="send" /></button>
        </div>
      </div>
    {/if}

    {#if album}
      <!-- Several files picked at once: the photos as an album (their small previews), other files by name. -->
      <div class="panel preview" role="group" aria-label="Photos and files to send">
        {#if album.photos.length}
          <div class="palbum">
            {#each album.photos as a, k (a)}
              <span class="pthumb">
                {#if a.thumb}<img src={thumbUrl(a.thumb)} alt="" />{:else}<Icon name="image" />{/if}
                <button type="button" class="px" aria-label={`Remove photo ${k + 1}`} onclick={() => dropFromAlbum('photos', k)}><Icon name="close" /></button>
                {#if canEditPhoto(a)}
                  <button type="button" class="px pe" aria-label={`Edit photo ${k + 1}`} title="Edit" onclick={() => (photoInEdit = { a, k })}><Icon name="edit" /></button>
                {/if}
              </span>
            {/each}
          </div>
        {/if}
        {#each album.files as a, k (a)}
          <div class="paudio">
            <Icon name={a.kind === 'audio' ? 'music' : a.kind === 'video' ? 'video' : 'file'} />
            <span class="pname">{a.kind === 'video' ? `Video · ${fmtDur(a.dur ?? 0)}` : (a.fname ?? 'Audio')}</span>
            <button type="button" class="icon-btn" aria-label="Remove file" onclick={() => dropFromAlbum('files', k)}><Icon name="close" /></button>
          </div>
        {/each}
        <span class="pinfo">{albumInfo}</span>
        <div class="pcap">
          <input
            bind:this={captionBox}
            bind:value={caption}
            onpaste={pasteClean}
            placeholder="Add a caption"
            maxlength="1000"
            aria-label="Caption"
            onkeydown={(e) => {
              if (e.key === 'Enter' && !e.isComposing) {
                e.preventDefault();
                void sendAlbum();
              }
            }} />
          {@render onceToggle()}
          <button type="button" class="icon-btn" aria-label="Cancel" title="Cancel" onmousedown={(e) => e.preventDefault()} onclick={discardPending}><Icon name="close" /></button>
          <button type="button" class="icon-btn solid" aria-label="Send" title="Send" onmousedown={(e) => e.preventDefault()} onclick={sendAlbum}><Icon name="send" /></button>
        </div>
        {#if onceOn && canOnce}<span class="pinfo oncenote"><Icon name="eye" /> View once: each one is shown one time, then deleted (no album)</span>{/if}
      </div>
    {/if}

    {#if pending}
      <div class="panel preview" role="group" aria-label={pending.a.kind === 'image' ? 'Photo to send' : pending.a.kind === 'file' ? 'File to send' : pending.a.kind === 'video' ? 'Video to send' : 'Audio to send'}>
        {#if pending.a.kind === 'image'}
          <div class="pframe">
            <img src={pending.url} alt="To send" />
            {#if canEditPhoto(pending.a)}
              <button type="button" class="pedit" onclick={() => pending && (photoInEdit = { a: pending.a, k: null })}><Icon name="crop" /> Edit</button>
            {/if}
          </div>
        {:else if pending.a.kind === 'video'}
          <!-- The clip as it will be sent (already re-encoded): the browser's own player. -->
          <!-- svelte-ignore a11y_media_has_caption -->
          <div class="pframe"><video data-solo use:unloadMedia src={pending.url} controls playsinline preload="metadata"></video></div>
        {:else if pending.a.kind === 'file'}
          <!-- A file is never shown, only named. -->
          <div class="paudio">
            <Icon name="file" />
            <span class="pname">{pending.a.fname}</span>
          </div>
        {:else}
          <div class="paudio">
            <Icon name="music" />
            <span class="pname">{pending.a.fname ?? 'Voice message'}</span>
          </div>
          <audio data-solo controls src={pending.url}></audio>
        {/if}
        <span class="pinfo">{previewInfo(pending.a)}</span>
        <!-- Caption with Cancel and Send at its right end; Enter sends, Esc cancels. -->
        <div class="pcap">
          <input
            bind:this={captionBox}
            bind:value={caption}
            onpaste={pasteClean}
            placeholder="Add a caption"
            maxlength="1000"
            aria-label="Caption"
            onkeydown={(e) => {
              if (e.key === 'Enter' && !e.isComposing) {
                e.preventDefault();
                void sendPending();
              }
            }} />
          {@render onceToggle()}
          <button type="button" class="icon-btn" aria-label="Cancel" title="Cancel" onmousedown={(e) => e.preventDefault()} onclick={discardPending}><Icon name="close" /></button>
          <button type="button" class="icon-btn solid" aria-label="Send" title="Send" onmousedown={(e) => e.preventDefault()} onclick={sendPending}><Icon name="send" /></button>
        </div>
        {#if onceOn && canOnce}<span class="pinfo oncenote"><Icon name="eye" /> View once: shown one time, then deleted</span>{/if}
      </div>
    {/if}

    {#if replyTo}
      <div class="bar">
        <QuoteBox name={`Replying to ${authorName(replyTo)}`} kind={replyTo.kind} text={quoteText(replyTo)} />
        <button type="button" class="icon-btn" aria-label="Cancel reply" onclick={() => (replyTo = null)}><Icon name="close" /></button>
      </div>
    {:else if editing}
      <div class="bar">
        <QuoteBox name="Editing" text={preview(editing)} wrap />
        <button type="button" class="icon-btn" aria-label="Cancel edit" onclick={cancelEdit}><Icon name="close" /></button>
      </div>
    {/if}

    {#if videoProgress !== null}
      <!-- A video is re-encoded on this device before it is sent: how far it is, and a way out. -->
      <div class="note vprog" role="status">
        <span>
          Preparing video… {Math.round(videoProgress * 100)}%
          <progress max="1" value={videoProgress}></progress>
        </span>
        <button type="button" class="ghost" onclick={() => videoAbort?.abort()}>Cancel</button>
      </div>
    {/if}
    {#if videoOffer}
      <div class="note warn" role="alert">
        <span>
          {videoOffer.why}
          {#if videoOffer.fits}It can still go as a plain file: it is then sent as it is, with whatever it says about where and when it was filmed, and only saved, not played, on the other side.{/if}
        </span>
        {#if videoOffer.fits}
          <button type="button" onclick={() => videoOffer && void takeFile(videoOffer.file, true)}>Send as a file</button>
        {/if}
        <button type="button" class="x" aria-label="Dismiss" onclick={() => (videoOffer = null)}><Icon name="close" /></button>
      </div>
    {/if}
    {#if photoOffer}
      <!-- Nothing is sent until "Send as a file" is pressed; the x drops the picture. -->
      <div class="note warn" role="alert">
        <span>
          This browser can't read that picture, so it was not sent.
          {#if photoOffer.fits}It can go as a plain file: sent as it is, with whatever it says about where and when it was taken and the camera, and only saved, not shown, on the other side.{:else}It is also too big to go as a file here.{/if}
        </span>
        {#if photoOffer.fits}
          <button type="button" onclick={() => photoOffer && void takeFile(photoOffer.file, true)}>Send as a file</button>
        {/if}
        <button type="button" class="x" aria-label="Dismiss" onclick={() => (photoOffer = null)}><Icon name="close" /></button>
      </div>
    {/if}
    {#if longShown}
      <!-- A text over 10 KB: it can go as a text file (note.txt) instead. The draft stays until the answer. -->
      <div class="note warn two" role="alert">
        <span>{longShown.ask}</span>
        <button type="button" disabled={longBusy} onclick={() => void sendLongAsFile()}>Send as file</button>
        <button type="button" class="ghost" disabled={longBusy} onclick={() => (longAsk = null)}>Cancel</button>
      </div>
    {/if}
    {#if shrinking !== null}
      <p class="note" role="status"><span>Compressing audio… {Math.round(shrinking * 100)}%</span></p>
    {/if}
    {#if chats.status === 'removed'}
      <!-- Removed: nothing can be sent (each try would only cost requests). -->
      <p class="note danger ended" role="status"><span>Account removed, sorry.</span></p>
    {:else if chats.status === 'unproven'}
      <!-- Turned away as "forgotten" without proof: nothing is deleted, nothing can be sent. -->
      <p class="note danger ended" role="status"><span>This device is offline: the server says it was removed from your account.</span></p>
    {:else if gOut}
      <!-- Out of the group: the chat stays to read. -->
      <p class="note ended" role="status"><span>{gOutText}</span></p>
    {:else if recording}
      <div class="composer rec" role="status">
        <span class="dot-rec" aria-hidden="true"></span>
        <span class="rectime">Recording {fmtDur(recSeconds)}{onceOn && canOnce ? ' · view once' : ''}</span>
        {@render onceToggle()}
        <button type="button" class="icon-btn" aria-label="Delete recording" title="Delete" onclick={() => stopRecording('cancel')}><Icon name="trash" /></button>
        <!-- Stop: the recording waits in a small player, to be listened to before it is sent. -->
        <button type="button" class="icon-btn" aria-label="Stop and listen" title="Stop and listen" onclick={() => stopRecording('keep')}><Icon name="stop" /></button>
        <button type="button" class="icon-btn solid" aria-label="Send voice message" title="Send" onclick={() => stopRecording('send')}><Icon name="send" /></button>
      </div>
    {:else if voice}
      <!-- A recording that was stopped: play it, then Send or Delete. It is only in memory until it is sent. -->
      <div class="composer rec" role="group" aria-label="Recorded voice message">
        <audio data-solo
          bind:this={voiceEl}
          src={voice.url}
          preload="auto"
          onplay={() => (voicePlaying = true)}
          onpause={() => (voicePlaying = false)}
          onended={() => ((voicePlaying = false), (voicePos = 0))}
          ontimeupdate={() => (voicePos = voiceEl?.currentTime ?? 0)}></audio>
        <button type="button" class="icon-btn" aria-label="Delete recording" title="Delete" onclick={dropVoice}><Icon name="trash" /></button>
        <button type="button" class="icon-btn" aria-label={voicePlaying ? 'Pause' : 'Play recording'} title={voicePlaying ? 'Pause' : 'Play'} onclick={toggleVoice}><Icon name={voicePlaying ? 'pause' : 'play'} /></button>
        <span class="rectime">{fmtDur(Math.min(voice.dur, Math.floor(voicePos)))} / {fmtDur(voice.dur)}{onceOn && canOnce ? ' · view once' : ''}</span>
        {@render onceToggle()}
        <button type="button" class="icon-btn solid" aria-label="Send voice message" title="Send" onclick={sendKept}><Icon name="send" /></button>
      </div>
    {:else if listMode}
      <!-- The notes list has "New note" where the message box is. -->
    {:else if notes && showTrash}
      <!-- The trash, as a chat: nothing is written here. -->
      <div class="note two" role="group" aria-label="Trash">
        {#if emptyAsk}
          <span>Delete every note in the trash for ever?</span>
          <button type="button" class="ghost danger" onclick={emptyTrash}>Empty trash</button>
          <button type="button" class="ghost" onclick={() => (emptyAsk = false)}>Keep</button>
        {:else}
          <span>Notes stay in the trash for 30 days. Tap one to restore it.</span>
          <button type="button" class="ghost danger" onclick={() => (emptyAsk = true)}><Icon name="trash" /> Empty trash</button>
          <button type="button" class="ghost" onclick={toggleTrash}>Back to notes</button>
        {/if}
      </div>
    {:else if !pending && !album && !locDraft}
      <!-- Hidden while a photo, audio or file waits in the preview: its caption is the one field. -->
      {#if mq && mentionList.length}
        <!-- Typing "@" in a group: pick a member (arrows, Enter; Esc closes). -->
        <div class="mpick" role="listbox" aria-label="Mention a member">
          {#each mentionList as mm, i (mm.pub)}
            <button
              type="button"
              role="option"
              aria-selected={i === mIndex}
              class:sel={i === mIndex}
              onmousedown={(e) => e.preventDefault()}
              onpointerdown={(e) => e.preventDefault()}
              onclick={() => pickMention(mm)}><Avatar {chats} pub={mm.pub} name={mm.name} size={28} /> <span class="mc{memberColour(mm.pub)}">{mm.name}</span></button>
          {/each}
        </div>
      {/if}
      {#if laterHere.length}
        <!-- Messages scheduled in this chat: not in the chat until they are sent. A tap lists them (send now, edit, change time, delete). -->
        <button type="button" class="laterbar" aria-haspopup="dialog" onclick={() => (heldList = 'later')}>
          <Icon name="clock" /> {laterHere.length} scheduled · {whenText(laterHere[0].at, clockNow())}
        </button>
      {/if}
      {#if armedAt}
        <!-- "Send later…" picked first: the next Send schedules the message for this time. -->
        <div class="laterbar" role="status">
          <button type="button" class="link" title="Change the time" onclick={() => ((sheetNow = clockNow()), (timeSheet = { kind: 'arm', current: armedAt }))}
            ><Icon name="clock" /> Sends {whenText(armedAt, clockNow())}</button>
          <button type="button" class="icon-btn" aria-label="Send normally" title="No time: Send sends it now" onclick={() => (laterArm = null)}><Icon name="close" /></button>
        </div>
      {/if}
      {#if typed}
        <!-- My notes, a note that starts with "remind me": what was understood. -->
        <div class="laterbar" role="status">
          {#if 'far' in typed}
            <span><Icon name="bell" /> Up to 4 weeks ahead: this goes as a plain note</span>
          {:else}
            <button type="button" class="link" title="Change the time" onclick={() => ((sheetNow = clockNow()), (timeSheet = { kind: 'typed', current: typedAt || typed.at }))}
              ><Icon name="bell" /> {whenText(typedAt || typed.at, clockNow())}</button>
          {/if}
          <button type="button" class="icon-btn" aria-label="No reminder" title="No reminder: a plain note" onclick={() => (typedOff = true)}><Icon name="close" /></button>
        </div>
      {/if}
      <form class="composer" onsubmit={send}>
        {#if !editing}
          <!-- Up to ten files at once: several photos go as one album. -->
          <input
            bind:this={fileInput}
            type="file"
            multiple
            hidden
            onchange={(e) => {
              const files = [...(e.currentTarget.files ?? [])];
              e.currentTarget.value = '';
              if (files.length) void takeFiles(files);
            }}
          />
          <!-- The photo button's own picker: photos and videos only, so Android
               opens its photo grid at once instead of asking "where from". -->
          <input
            bind:this={photoInput}
            type="file"
            accept="image/*,video/*"
            multiple
            hidden
            onchange={(e) => {
              const files = [...(e.currentTarget.files ?? [])];
              e.currentTarget.value = '';
              if (files.length) void takeFiles(files);
            }}
          />
          <span class="attwrap">
            <button
              type="button"
              class="icon-btn"
              aria-label={onceOn && canOnce ? 'Attach, view once on' : todoOn && notes ? 'Attach, todo list on' : 'Attach'}
              title="Attach"
              aria-haspopup="menu"
              aria-expanded={attOpen}
              disabled={c.status === 'blocked' || preparing}
              onclick={() => (attOpen = !attOpen)}>{#if preparing}<span class="prep">{prepProgress ? `${prepProgress.done}/${prepProgress.of}` : '…'}</span>{:else}<Icon name="attach" />{/if}</button>
            <!-- View once is switched on inside the menu: the dot keeps it in sight. -->
            {#if (onceOn && canOnce) || (todoOn && notes)}<span class="oncedot" aria-hidden="true"></span>{/if}
            {#if attOpen}
              <div class="attmenu" role="menu" use:menuKeys>
                <button type="button" role="menuitem" onclick={() => ((attOpen = false), fileInput?.click())}><Icon name="file" /> File</button>
                {#if shareable.length}
                  <button type="button" role="menuitem" onclick={openShare}><Icon name="contact" /> Contact</button>
                {/if}
                {#if canLocate}
                  <button type="button" role="menuitem" onclick={askLocation}><Icon name="location" /> Location</button>
                {/if}
                {#if notes && !frozen}
                  <!-- My notes: where other chats have "View once". On: the lines typed are sent as one todo list. -->
                  <button type="button" role="menuitemcheckbox" aria-checked={todoOn} class="oncerow" onclick={() => (todoOn = !todoOn)}
                    ><Icon name="box-done" /> Todo list <span class="switch" class:on={todoOn} aria-hidden="true"></span></button
                  >
                {/if}
                {#if canLater}
                  <!-- The text in the box, sealed now and handed over at a time to pick (text only). -->
                  <button type="button" role="menuitem" onclick={openLater}><Icon name="clock" /> Send later…</button>
                {/if}
                {#if canOnce}
                  <!-- The menu stays open, so the switch is seen to move. -->
                  <button type="button" role="menuitemcheckbox" aria-checked={onceOn} class="oncerow" onclick={toggleOnce}
                    ><Icon name="eye" /> View once <span class="switch" class:on={onceOn} aria-hidden="true"></span></button
                  >
                {/if}
              </div>
            {/if}
          </span>
        {/if}
        <!-- The photo shortcut sits inside the message box, at its right edge,
             only while the box is empty; the text is kept clear of it. -->
        <span class="boxwrap" class:hasphoto={!editing && !draft.trim()}>
        <textarea
          bind:this={box}
          bind:value={draft}
          rows="1"
          placeholder={c.status === 'blocked' ? 'Unblock to send messages' : editing ? 'Edit message' : onceOn && canOnce ? 'View once' : todoOn && notes ? 'Todo list: one item per line' : 'Message'}
          onkeydown={onKey}
          onpaste={onPaste}
          oninput={trackMention}
          onclick={trackMention}
          onkeyup={(e) => {
            if (e.key.startsWith('Arrow') && !(mq && mentionList.length)) trackMention();
          }}
          onblur={() => (mq = null)}
          aria-label="Message"
          disabled={c.status === 'blocked'}
        ></textarea>
        {#if !editing && !draft.trim()}
          <button
            type="button"
            class="photobtn"
            aria-label="Photo or video"
            title="Photo or video"
            disabled={c.status === 'blocked' || preparing}
            onclick={() => ((attOpen = false), photoInput?.click())}><Icon name="photos" /></button>
        {/if}
        </span>
        {#if !editing && !draft.trim() && recordingSupported()}
          <button type="button" class="icon-btn solid" aria-label="Record voice message" title={recElsewhere ? 'A recording is running in another chat' : undefined} disabled={c.status === 'blocked' || recElsewhere} onclick={startRecording}><Icon name="mic" /></button>
        {:else}
          <!-- Tapping Send must not take the focus from the message box: on a
               phone that would close the keyboard after every message. -->
          <button
            type="submit"
            class="icon-btn solid"
            onmousedown={(e) => e.preventDefault()}
            onpointerdown={(e) => e.preventDefault()}
            oncontextmenu={(e) => {
              // A right-click or a long press on Send: Send later (also in the attach menu).
              if (!canLater || editing) return;
              e.preventDefault();
              openLater();
            }}
            aria-label={editing ? 'Save edit' : 'Send'}
            title={canLater && !editing ? 'Send (right-click or hold: Send later)' : undefined}
            disabled={c.status === 'blocked' || (!editing && draft.trim() === '')}><Icon name={editing ? 'check' : 'send'} /></button>
        {/if}
      </form>
    {/if}
  </section>
{/if}

{#if qrScan && c && !c.group && safety}
  <SafetyScan number={safety} name={displayName(c)} onMatch={() => chats.setVerified(c.pub, true)} onClose={() => (qrScan = false)} />
{/if}

{#if photoInEdit}
  {@const pe = photoEdit.get(photoInEdit.a)}
  {#if pe}
    <PhotoEditor src={pe.src} initial={pe.steps} onDone={photoEdited} onCancel={() => (photoInEdit = null)} />
  {/if}
{/if}

{#if viewer}
  <ImageViewer
    url={viewer.url}
    mime={viewer.mime}
    onClose={() => (viewer = null)}
    onPrev={viewer.album && viewer.album.at > 0 ? () => void viewerStep(-1) : undefined}
    onNext={viewer.album && viewer.album.at < viewer.album.ids.length - 1 ? () => void viewerStep(1) : undefined}
    position={viewer.album ? `${viewer.album.at + 1} / ${viewer.album.ids.length}` : ''}
    time={viewerMsg ? when(viewerMsg.ts) : ''}
    status={viewerTick}
    onDelete={viewerMsg && !viewerMsg.deleted ? () => void viewerDelete() : undefined} />

{/if}

{#if heldList && c}
  <HeldList {chats} peer={heldList === 'later' ? c.pub : null} onOpen={(r) => ((heldList = null), goTo(r.peer, r.id))} onTime={heldTime} onClose={() => (heldList = null)} />
{/if}

{#if muteFor && c && muteFor.pub === c.pub}
  <MuteSheet
    name={displayName(c)}
    group={!!grp}
    now={muteFor.now}
    onPick={(until) => {
      const pub = muteFor!.pub;
      muteFor = null;
      void gDo(() => chats.setMuted(pub, true, until));
    }}
    onClose={() => (muteFor = null)} />
{/if}

{#if timeSheet && c}
  <TimeSheet
    mode={timeSheet.kind === 'remind' || timeSheet.kind === 'typed' ? 'remind' : 'later'}
    now={sheetNow}
    current={timeSheet.kind === 'later' ? 0 : timeSheet.current}
    online={chats.status === 'online' || timeSheet.kind === 'typed' || timeSheet.kind === 'arm'}
    hint={timeSheet.kind === 'remind' || timeSheet.kind === 'typed' ? wakeHint : ''}
    onPick={pickTime}
    onRemove={timeSheet.kind === 'remind' && timeSheet.current ? removeRemind : undefined}
    onClose={() => (timeSheet = null)} />
{/if}

{#if onceShown}
  <OnceView
    content={onceShown.content}
    from={onceShown.from}
    onClose={() => (onceShown = null)}
    onReply={canOnce ? replyFromOnce : undefined}
    enterSends={!touchKeyboard} />
{/if}

<!-- View once: applies to the next message sent (text, photo, voice note, file), then switches off. -->
{#snippet onceToggle()}
  {#if canOnce}
    <button
      type="button"
      class="icon-btn oncebtn"
      class:on={onceOn}
      aria-pressed={onceOn}
      aria-label="View once"
      title={onceOn ? 'View once is on for the next message' : 'View once: the next message is shown one time, then deleted'}
      onmousedown={(e) => e.preventDefault()}
      onpointerdown={(e) => e.preventDefault()}
      onclick={toggleOnce}><Icon name="eye" />{#if onceOn}<span class="one" aria-hidden="true">1</span>{/if}</button>
  {/if}
{/snippet}

<style>
  /* One blue in the whole chat window: the tab-underline blue. */
  .chat {
    display: flex;
    flex-direction: column;
    gap: 10px;
    flex: 1;
    min-height: 0;
    position: relative;
  }
  .drop {
    position: absolute;
    inset: 0;
    z-index: 5;
    display: grid;
    place-items: center;
    border: 2px dashed var(--accent);
    border-radius: var(--radius);
    background: color-mix(in srgb, var(--bg) 85%, transparent);
    color: var(--accent-text);
    font-weight: 600;
    pointer-events: none;
  }
  header {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .title {
    flex: 1;
    min-width: 0;
  }
  button.title {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    background: none;
    color: var(--text);
    text-align: left;
    padding: 2px 6px;
    border-radius: var(--radius-ctl);
    font-weight: 400;
    /* The name as large as the messages under it (a button is smaller by default). */
    font-size: 1rem;
  }
  button.title:hover {
    background: var(--panel-2);
  }
  /* The round picture in the header: no button look, the picture is the button. */
  .hav {
    background: none;
    padding: 0;
    border-radius: 50%;
    display: flex;
  }
  button.title .name {
    display: flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
  }
  .nm {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* The verified tick: next to a contact's name, in the app green. */
  .vtick {
    display: inline-flex;
    flex-shrink: 0;
    margin-left: 4px;
  }
  .vtick :global(svg),
  button.title .name .vtick :global(svg) {
    color: var(--green);
    font-size: 0.8em;
  }
  .subttl {
    margin-left: 6px;
    white-space: nowrap;
  }
  button.title .name :global(svg) {
    flex-shrink: 0;
    font-size: 0.7em;
    color: var(--muted);
  }
  /* Chat menu: roomy sections, taller buttons. */
  .chatmenu {
    gap: 18px;
    padding: 16px;
  }
  /* Full pages over the chat (chat info), styled like "Shared in this chat". */
  .page {
    position: absolute;
    inset: 0;
    z-index: 6;
    display: flex;
    flex-direction: column;
    gap: 10px;
    background: var(--bg);
  }
  .page header {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  /* The P2P button lights up while a P2P chat is open or asked for; the phone while a call is on. */
  .p2pon {
    color: var(--green);
  }
  /* A tool that can't be used here (a call in a group that is too big): dimmed; a tap says why. */
  .tooloff {
    opacity: 0.45;
  }
  /* An incoming P2P request: stands out, green like the P2P button. */
  .p2preq {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 14px 16px;
    border-radius: var(--radius-card);
    border: 2px solid var(--green);
    background: color-mix(in srgb, var(--green) 14%, var(--panel));
  }
  .p2preq p {
    margin: 0;
  }
  .p2preqtitle {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 1.05rem;
    font-weight: 700;
  }
  .p2preqtitle :global(svg) {
    color: var(--green);
  }
  .warnline {
    color: var(--attn);
  }
  .p2preqbtns {
    display: flex;
    gap: 8px;
  }
  .p2preqbtns button {
    flex: 1;
    padding-block: 10px;
    font-weight: 600;
  }
  .p2preqbtns .join {
    background: var(--btn, var(--green));
    color: var(--btn-ink, var(--accent-ink));
  }
  /* Header tools: side by side on wide screens, a ⋯ list on phones. */
  .tools {
    display: flex;
    gap: 2px;
  }
  .toolsmore {
    display: none;
    position: relative;
  }
  @media (max-width: 879px) {
    .tools {
      display: none;
    }
    .toolsmore {
      display: block;
    }
  }
  .toolsmenu {
    position: absolute;
    right: 0;
    top: calc(100% + 6px);
    z-index: 7;
    /* As wide as its longest item, no wider. */
    width: max-content;
    display: flex;
    flex-direction: column;
    padding: 6px;
    border-radius: var(--radius-card);
    border: 1px solid var(--border);
    background: var(--panel);
    box-shadow: var(--drop, 0 8px 24px rgb(0 0 0 / 0.35));
  }
  .toolsmenu button {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 12px;
    background: none;
    border: none;
    border-radius: var(--radius-ctl);
    color: var(--text);
    text-align: left;
    font-size: 0.95rem;
    white-space: nowrap;
  }
  .toolsmenu button:hover,
  .toolsmenu button:focus-visible {
    background: var(--panel-2);
  }
  .toolsmenu button.p2pon {
    color: var(--green);
  }
  .stamps {
    font-variant-numeric: tabular-nums;
  }
  /* Chat info's title is a button that closes it: no button look. */
  button.pageclose {
    flex: 1;
    display: flex;
    align-items: center;
    background: none;
    color: var(--text);
    padding: 4px 6px;
    text-align: left;
  }
  button.pageclose:hover {
    background: var(--panel-2);
  }
  .pagetitle {
    font-weight: 700;
    font-size: 1.05rem;
    letter-spacing: -0.01em;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pagebody {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding-bottom: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  /* The card grows with the page; only the page scrolls. */
  .pagebody .chatmenu {
    max-height: none;
    overflow: visible;
    flex: none;
  }
  .sect {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  /* The contact's profile photo, on top of their chat info. */
  .bigav {
    display: flex;
    justify-content: center;
  }
  /* A dividing line above (same as above "App lock" in Settings). */
  .sect.topline {
    margin-top: 10px;
    padding-top: 12px;
    border-top: 1px solid var(--border);
  }
  /* Button groups in the gallery's segmented style. Clear / delete / block:
     red text, one line. */
  .chatmenu .seg button {
    padding-block: 9px;
  }
  /* Four of a kind (Mute, Pin, Archive, Mark unread; the disappearing-messages timer): always two rows of two on a
     phone, whatever its width and text size, and one row where there is room. */
  .chatmenu .sect {
    container-type: inline-size;
  }
  .chatmenu .seg:is(.four, .choice) {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .chatmenu .seg.four button {
    white-space: normal;
  }
  /* Three (a blocked contact) or one: no empty place. */
  .chatmenu .seg.four button:last-child:nth-child(odd) {
    grid-column: 1 / -1;
  }
  @container (min-width: 26rem) {
    .chatmenu .seg.choice {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }
  }
  @container (min-width: 38rem) {
    .chatmenu .seg.four {
      grid-template-columns: none;
      grid-auto-flow: column;
      grid-auto-columns: minmax(0, 1fr);
    }
    .chatmenu .seg.four button:last-child:nth-child(odd) {
      grid-column: auto;
    }
  }
  /* Bars of actions (Export, Import, Scan, Clear history): the same frame as the choices, but every word is bright,
     as none of them is "the chosen one". Side by side as long as the words fit. */
  .chatmenu .seg.acts {
    display: flex;
    flex-wrap: wrap;
  }
  .chatmenu .seg.acts button {
    flex: 1 1 7rem;
    min-width: max-content;
  }
  .chatmenu .seg:not(.choice, .four) button {
    color: var(--text);
  }
  .chatmenu .seg:not(.choice, .four) button:not(:disabled, .danger):hover {
    background: var(--panel-2);
  }
  .chatmenu .seg button.danger {
    color: var(--danger);
  }
  .chatmenu .seg button.danger:hover {
    background: color-mix(in srgb, var(--danger) 14%, transparent);
  }
  /* Each as wide as its words ask for: "Clear history" needs more room than "Block". */
  .dangerrow {
    display: flex;
    flex-wrap: wrap;
  }
  .dangerrow button {
    flex: 1 1 auto;
  }
  /* One of several (the disappearing-messages timer): the chosen one in the app's green, dark text like a green button. */
  .label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  /* Name field and Save on one line. */
  .namerow {
    flex-wrap: nowrap;
  }
  .namerow input {
    flex: 1;
  }
  .name {
    font-weight: 700;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sub {
    font-size: 0.72rem;
    color: var(--muted);
  }
  .row {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    align-items: center;
  }
  .label {
    font-size: 0.85rem;
    color: var(--muted);
  }
  .safety {
    display: grid;
    grid-template-columns: repeat(4, auto);
    justify-content: center;
    column-gap: 1.1em;
    font-size: 1rem;
    letter-spacing: 0.05em;
    line-height: 1.7;
  }
  .danger {
    color: var(--danger) !important;
  }
  /* The info sheet grows with pin/mute/export/clear: scroll it instead of
     squeezing the log and composer off a phone screen. */
  /* Chat options panel: buttons in the same blue as the tab underlines. */
  .panel {
    flex: 0 1 auto;
    max-height: min(60vh, 480px);
    overflow-y: auto;
  }
  .log {
    flex: 1;
    /* Less on a short screen (the keyboard is open): the message box needs the room. */
    min-height: min(120px, calc(var(--app-h, 100dvh) * 0.2));
    overflow-y: auto;
    overflow-x: hidden;
    /* Dragged past its end, the list bounces by itself: the page behind it stays put. */
    overscroll-behavior: contain;
    list-style: none;
    /* The scrollbar sits at the window's edge, and my bubbles keep the same
       gap on the right as theirs have on the left. */
    margin: 0 calc(-1 * var(--pane-x, 0px)) 0 0;
    /* 3px on the left: the ring around a message someone jumped to (2px,
       outside the bubble) would be cut off where their messages start. */
    padding: 4px var(--pane-x, 0px) 4px 3px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .log li {
    display: flex;
    position: relative;
  }
  .log li.out {
    justify-content: flex-end;
  }
  /* Bubble (time and ticks inside it), then what needs its own line, then the menu when open. The
     options button sits on the bubble's inner side, inside the 15% left free. */
  .wrap {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 2px;
    max-width: min(85%, 620px);
    min-width: 0;
  }
  /* Runs of messages from one side: tighter spacing, joined corners. */
  .log li.msg.g-cont {
    margin-top: -4px;
  }
  .log li.g-first .bubble {
    border-bottom-left-radius: 4px;
  }
  .log li.g-last .bubble {
    border-top-left-radius: 4px;
  }
  .log li.g-mid .bubble {
    border-top-left-radius: 4px;
    border-bottom-left-radius: 4px;
  }
  .log li.out.g-first .bubble {
    border-bottom-left-radius: var(--radius);
    border-bottom-right-radius: 4px;
  }
  .log li.out.g-last .bubble {
    border-top-left-radius: var(--radius);
    border-top-right-radius: 4px;
  }
  .log li.out.g-mid .bubble {
    border-top-left-radius: var(--radius);
    border-bottom-left-radius: var(--radius);
    border-top-right-radius: 4px;
    border-bottom-right-radius: 4px;
  }
  .bubble {
    position: relative;
    z-index: 1;
    background: var(--in);
    border-radius: var(--radius);
    padding: 6px 10px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    transition: box-shadow 0.3s, transform 0.18s ease;
    /* Swipe gestures move the bubble; --sw is set inline while dragging. */
    transform: translateX(var(--sw, 0px));
    touch-action: pan-y;
  }
  .log li.swiping .bubble {
    transition: box-shadow 0.3s;
    will-change: transform;
  }
  .log li.swiping {
    user-select: none;
    -webkit-user-select: none;
  }
  .swipe-hint {
    position: absolute;
    top: 0;
    bottom: 0;
    display: flex;
    align-items: center;
    padding: 0 14px;
    color: var(--muted);
    opacity: 0.6;
    pointer-events: none;
    transition: opacity 0.12s ease, transform 0.12s ease;
  }
  .swipe-hint.left {
    left: 0;
  }
  .swipe-hint.right {
    right: 0;
  }
  .swipe-hint.armed {
    opacity: 1;
    transform: scale(1.15);
    color: var(--accent-text);
  }
  .out .bubble {
    background: var(--out);
  }
  /* A message of only emoji (drawn large): no bubble behind it. With a quote
     or "Forwarded" above it the bubble stays, to hold them. The little room
     below is for the reactions, which stand right under it. */
  .bubble.bare {
    background: none;
    padding: 0 2px 4px;
  }
  .bubble.flash {
    box-shadow: 0 0 0 2px var(--accent);
  }
  .bubble.hit {
    box-shadow: 0 0 0 1px var(--green);
  }
  .bubble.hit.cur {
    box-shadow: 0 0 0 2px var(--accent);
  }
  .log li.picked .bubble {
    box-shadow: 0 0 0 2px var(--accent);
    background: var(--panel-2);
  }
  .log li.out.picked .bubble {
    background: var(--panel-2);
  }
  .selecting .bubble {
    cursor: pointer;
    user-select: none;
    -webkit-user-select: none;
  }
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .gone {
    font-style: italic;
    font-size: 0.8rem;
    color: var(--muted);
  }

  /* Inside the bubble, at the end of its last line: a pencil if edited, the
     time, my ticks. Floated right in the text: it stands on the last line when
     there is room after the words, else on a line of its own. */
  .meta {
    float: right;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    /* Pushed down to the line's foot; the negative margin keeps the bubble from growing by it. */
    margin: 0.55em 0 -0.2em 12px;
    font-size: 0.7rem;
    line-height: 1.3;
    font-style: normal;
    white-space: nowrap;
    color: var(--muted);
    user-select: none;
    -webkit-user-select: none;
  }
  /* After blocks (a list, a code block, a table), it is on its own line: closer to them. */
  .text :global(.md + .meta) {
    margin-top: 2px;
  }
  /* No text to stand in (a file, a voice message, a contact, a place): a line of its own, at the right. */
  .metarow {
    align-self: flex-end;
    display: flex;
  }
  .metarow .meta {
    float: none;
    margin: 0;
  }
  /* One big emoji has no bubble: the time under it, on the bubble's side. */
  .bubble.bare .metarow {
    align-self: flex-start;
    padding: 0 2px;
  }
  .out .bubble.bare .metarow {
    align-self: flex-end;
  }
  /* Under a big emoji the reactions stand below its time, not over it. */
  .bubble.bare + :global(.reacts) {
    margin-top: 0;
  }
  .meta :global(svg) {
    font-size: 0.72rem;
  }
  /* A starred message: a small star before its time (also on a photo that has no bubble, and on a photo of an album). */
  .meta .star,
  .picstat .star,
  .tstar {
    display: inline-flex;
    color: var(--yellow);
  }
  .meta .star :global(svg) {
    font-size: 0.62rem;
  }
  /* The pencil of an edited message: a tap (or hover) says when it was edited. */
  .meta .ed {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 0;
    background: none;
    color: inherit;
    font: inherit;
    font-style: italic;
    border-radius: 4px;
    transform: none;
  }
  .meta .ed :global(svg) {
    font-size: 0.62rem;
  }
  /* The bell of a reminder that is set, with its time. */
  .meta .ed.rem {
    font-style: normal;
  }
  /* "Reminder", above the quote of a reminder that arrived. */
  .rmdhead {
    font-style: normal;
    font-weight: 600;
    font-size: 0.8rem;
    color: var(--text);
  }
  /* Above the message box: the messages scheduled in this chat, and the reminder a note's text asks for. */
  .laterbar {
    align-self: flex-start;
    display: flex;
    align-items: center;
    gap: 8px;
    max-width: 100%;
    margin: 0 0 6px;
    padding: 6px 10px;
    background: var(--panel-2);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: var(--radius-ctl);
    font-size: 0.82rem;
    font-weight: 500;
  }
  .laterbar .icon-btn {
    width: 28px;
    height: 28px;
  }
  @media (pointer: coarse) {
    /* A bigger target for a finger, without moving anything. */
    .meta .ed {
      position: relative;
    }
    .meta .ed::after {
      content: '';
      position: absolute;
      inset: -10px -8px;
    }
  }
  /* A photo or video by itself: no bubble around it. */
  .log li .bubble.nobub {
    background: none;
    padding: 0;
    border-radius: 8px;
  }
  /* On such a photo: a clock while it waits to be sent, "!" if it wasn't, the timer if it disappears. */
  .picstat {
    position: absolute;
    right: 6px;
    bottom: 6px;
    z-index: 1;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 6px;
    border-radius: 999px;
    background: rgb(0 0 0 / 0.6);
    color: #fff;
    font-size: 0.72rem;
    line-height: 1;
    pointer-events: none;
  }
  /* Under the bubble: what needs a line of its own ("Not sent · retry", whose copy waits). */
  .under {
    font-size: 0.7rem;
    color: var(--muted);
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    justify-content: flex-start;
    align-items: center;
    padding: 0 4px;
  }
  /* Options button: right beside the bubble, vertically centred on it (left
     of mine, right of theirs); shown on hover or focus (always, faintly, on
     touch screens). It moves with the bubble when swiped. */
  .bubble > .more {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    left: 100%;
    padding: 8px 4px;
    opacity: 0;
    transition: opacity 0.15s ease;
  }
  .out .bubble > .more {
    left: auto;
    right: 100%;
  }
  .log li.msg:focus-within .bubble > .more,
  .bubble > .more.open {
    opacity: 1;
  }
  /* Right-click (mouse) or long-press (touch) opens a bubble's menu, so no
     dots. They still show for the keyboard (Tab onto them), the only way
     there without a mouse or a finger. */
  .bubble > .more:not(:focus-visible):not(.open) {
    opacity: 0;
    pointer-events: none;
  }
  /* Import preview in the chat menu. */
  .importbox {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
  }
  .importbox progress {
    width: 100%;
  }
  /* My notes: the tags in use, one row of small pills under the header; it scrolls sideways when there are many. */
  .tagrow {
    display: flex;
    gap: 6px;
    flex-shrink: 0;
    overflow-x: auto;
    overscroll-behavior-x: contain;
    scrollbar-width: none;
    padding: 1px 0;
  }
  .tagrow::-webkit-scrollbar {
    display: none;
  }
  .tagchip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
    padding: 4px 12px;
    border-radius: 999px;
    background: var(--panel-2);
    color: var(--muted);
    font-size: 0.85rem;
    font-weight: 500;
    white-space: nowrap;
  }
  .tagchip:hover {
    color: var(--text);
  }
  /* The focus ring inside the pill: the row scrolls sideways, so it would cut off a ring around it. */
  .tagchip:focus-visible {
    outline-offset: -2px;
  }
  .tagchip[aria-pressed='true'] {
    background: color-mix(in srgb, var(--green) 22%, var(--panel-2));
    color: var(--text);
  }
  .tagchip .n {
    font-size: 0.72rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    opacity: 0.75;
  }
  /* "Last backup: 9 days ago · Back up": one quiet line in my notes. */
  .backupline {
    margin: 0;
    font-size: 0.78rem;
    color: var(--muted);
    text-align: center;
  }
  .backupline button.link {
    display: inline;
    padding: 0;
    font-size: inherit;
    align-self: auto;
  }
  /* Under a long note's start in the chat: "Open note". */
  .notemore {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 2px 10px;
    margin-top: 4px;
  }
  .notemore button.link {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 0;
    font-size: 0.85rem;
  }
  /* The notes list is showing: the chat keeps its place, out of sight. */
  .log.away {
    display: none;
  }
  /* "Forwarded" label at the top of a forwarded message. */
  .fwd {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 0.72rem;
    font-style: italic;
    color: var(--muted);
  }
  /* Chat picker for Forward. */
  .fwdpick {
    max-height: min(60vh, 460px);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .fwdhead {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .fwdhead h2 {
    margin: 0;
    font-size: 1rem;
  }
  .fwdlist {
    list-style: none;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .fwdlist .pick {
    padding: 10px 8px;
    border-radius: var(--radius-ctl);
  }
  .fwdlist .pick:hover {
    background: var(--panel-2);
  }
  .fwdlist .pick.off {
    cursor: default;
    opacity: 0.5;
  }
  .fwdlist .pick.off:hover {
    background: none;
  }
  .fwdfoot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .fwdfoot button {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .fwdname {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* A photo's bubble is as wide as the photo: its caption wraps inside that
     width (min-content = the photo, the widest thing that can't wrap). */
  .bubble.pic {
    width: min-content;
  }
  .bubble.pic .text {
    overflow-wrap: anywhere;
  }
  /* (Message text itself, with its formatting, is drawn by FormattedText.) */

  /* The chat's pinned message: one line under the header. */
  .pinbar {
    display: flex;
    align-items: center;
    gap: 6px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-left: 3px solid var(--green);
    border-radius: var(--radius-ctl);
    padding: 2px 4px 2px 0;
  }
  .pinmain {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 10px;
    background: none;
    color: var(--text);
    text-align: left;
    font-weight: 400;
    padding: 4px 10px;
  }
  .pinmain :global(svg) {
    color: var(--green);
  }
  .pinbody {
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .pinlabel {
    font-size: 0.72rem;
    font-weight: 600;
    color: var(--green);
  }
  .pintext {
    font-size: 0.85rem;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* An album: two columns of square photos (an odd one out: the first is as wide as both). */
  .albgrid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 3px;
    width: min(264px, 62vw);
  }
  .albgrid.odd .tile:first-child {
    grid-column: span 2;
  }
  .tile {
    position: relative;
    min-width: 0;
    border-radius: 4px;
  }
  .tile.flash {
    box-shadow: 0 0 0 2px var(--accent);
  }
  .tile.on {
    box-shadow: 0 0 0 3px var(--accent);
    opacity: 0.75;
  }
  .selecting .tile {
    cursor: pointer;
  }
  /* A photo's reactions, in its corner. */
  .treact {
    position: absolute;
    left: 4px;
    bottom: 4px;
    /* No plate: a shadow keeps the count readable on a bright picture. */
    text-shadow: 0 0 3px #000, 0 0 2px #000;
    font-size: 0.8rem;
    pointer-events: none;
  }
  .treact .rn {
    font-size: 0.7rem;
    color: #fff;
    margin-left: 2px;
  }
  /* A starred photo of an album: the star in the photo's corner (the options button is over it only while it shows). */
  .tstar {
    position: absolute;
    right: 4px;
    bottom: 4px;
    padding: 3px 5px;
    border-radius: 999px;
    background: rgb(0 0 0 / 0.6);
    font-size: 0.62rem;
    line-height: 1;
    pointer-events: none;
  }
  /* A photo's options button: like a bubble's, only there for the keyboard (long-press and right-click open the menu). */
  .tile > .tmore {
    position: absolute;
    top: 4px;
    right: 4px;
    padding: 6px 8px;
    border-radius: 999px;
    background: rgb(0 0 0 / 0.6);
    color: #fff;
  }
  .tile > .tmore:not(:focus-visible):not(.open) {
    opacity: 0;
    pointer-events: none;
  }

  /* A shared contact: an icon, the name, one button. */
  .card {
    display: flex;
    align-items: center;
    gap: 10px;
    width: min(280px, 64vw);
  }
  .cardicon {
    width: 34px;
    height: 34px;
    flex-shrink: 0;
    display: grid;
    place-items: center;
    border-radius: 8px;
    background: var(--panel-2);
    color: var(--green);
  }
  .cardmain {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .cardname {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .card button {
    flex-shrink: 0;
  }
  /* A shared place: text only (no map). */
  .locb {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: min(220px, 60vw);
  }
  .lochead {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-weight: 600;
  }
  .lochead :global(svg) {
    color: var(--green);
  }
  .loccoords {
    font-variant-numeric: tabular-nums;
    user-select: all;
    -webkit-user-select: all;
  }
  .locbtns {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 14px;
    margin-top: 4px;
    font-size: 0.85rem;
  }
  .locbtns a,
  .locbtns button {
    color: var(--green);
    font-weight: 600;
    text-decoration: none;
    padding: 0;
  }
  .locrow {
    padding-left: 6px;
  }
  .locrow .grow {
    flex: 1;
  }

  /* The attach menu: opens upwards from the attach button. */
  .attwrap {
    position: relative;
    display: inline-flex;
  }
  .attmenu {
    position: absolute;
    left: 0;
    bottom: calc(100% + 6px);
    z-index: 7;
    width: max-content; /* as wide as its longest item */
    display: flex;
    flex-direction: column;
    padding: 6px;
    border-radius: var(--radius-card);
    border: 1px solid var(--border);
    background: var(--panel);
    box-shadow: var(--drop, 0 8px 24px rgb(0 0 0 / 0.35));
  }
  .attmenu button {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 12px;
    background: none;
    border: none;
    border-radius: var(--radius-ctl);
    color: var(--text);
    text-align: left;
    font-size: 0.95rem;
    font-weight: 500;
    white-space: nowrap;
  }
  .attmenu button:hover,
  .attmenu button:focus-visible {
    background: var(--panel-2);
  }
  /* View once: the last row, under a thin line, with a switch that is green when on. */
  .attmenu .oncerow {
    margin-top: 6px;
    padding-top: 12px;
    border-top: 1px solid var(--border);
    border-radius: 0 0 var(--radius-ctl) var(--radius-ctl);
  }
  .switch {
    position: relative;
    flex-shrink: 0;
    width: 34px;
    height: 20px;
    margin-left: auto;
    border-radius: 10px;
    background: var(--field-border);
    transition: background 0.15s ease;
  }
  .switch::after {
    content: '';
    position: absolute;
    top: 2px;
    left: 2px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: var(--panel);
    transition: transform 0.15s ease;
  }
  .switch.on {
    background: var(--green);
  }
  .switch.on::after {
    transform: translateX(14px);
  }
  /* The green dot on the attach button while view once is on. */
  .oncedot {
    position: absolute;
    top: 6px;
    right: 6px;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--green);
    box-shadow: 0 0 0 2px var(--bg);
    pointer-events: none;
  }
  /* "3/10" on the attach button while several picked files are prepared. */
  .prep {
    font-size: 0.7rem;
    font-variant-numeric: tabular-nums;
  }
  /* Photos about to be sent as an album: a row of small previews, each with an x. */
  .palbum {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .pthumb {
    position: relative;
    width: 56px;
    height: 56px;
    display: grid;
    place-items: center;
    border-radius: 6px;
    overflow: hidden;
    background: var(--bg);
    color: var(--muted);
  }
  .pthumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  /* "Edit" on a photo of the album that waits: bottom left, the x is top right. */
  /* "Preparing video": the bar under the line. */
  .vprog span {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .vprog progress {
    width: 100%;
    height: 6px;
    accent-color: var(--green);
  }
  .pthumb .px.pe {
    top: auto;
    right: auto;
    bottom: 2px;
    left: 2px;
  }
  .pthumb .px {
    position: absolute;
    top: 2px;
    right: 2px;
    width: 20px;
    height: 20px;
    padding: 0;
    display: grid;
    place-items: center;
    border-radius: 50%;
    background: rgb(0 0 0 / 0.65);
    color: #fff;
    font-size: 0.65rem;
  }
  .paudio .icon-btn {
    margin-left: auto;
  }
  .edited {
    font-style: italic;
  }
  .tick {
    display: inline-flex;
  }
  .tick.read {
    color: var(--green);
  }
  /* Not sent: a small red "!". */
  .tick.bad {
    width: 1.25em;
    height: 1.25em;
    justify-content: center;
    align-items: center;
    border-radius: 50%;
    background: var(--danger);
    color: var(--danger-ink, #fff);
    font-weight: 700;
    font-size: 0.68rem;
    line-height: 1;
  }
  .retry {
    font-size: 0.7rem;
    color: var(--danger);
    padding: 0;
  }
  .more {
    background: none;
    color: var(--muted);
    padding: 0 4px;
    font-size: 0.9rem;
    line-height: 1;
  }
  /* (The message menu itself is drawn by MsgMenu, the quote by QuoteBox, the reactions under a bubble by Reacts.) */
  @media (pointer: coarse) {
    /* A long press opens the message menu (Copy is in it). iPhone and iPad have no
       contextmenu event to cancel, so without this Safari's own long press runs next
       to the menu: a word selected under the finger, the sheet of a photo or a link.
       A mouse (pointer: fine) keeps selecting text as in any page. */
    .log li {
      -webkit-touch-callout: none;
      user-select: none;
      -webkit-user-select: none;
    }
  }
  .menusep {
    border: 0;
    border-top: 1px solid var(--border);
    margin: 4px 6px;
    width: auto;
  }
  /* Delete's row: Delete takes the room, the star stands at the right end, a line and a gap away from it
     (two buttons side by side: a finger must not hit the wrong one). */
  .delrow {
    display: flex;
    align-items: stretch;
    gap: 4px;
    min-width: 0;
  }
  .delrow .danger {
    flex: 1;
  }
  .delrow .starbtn {
    flex: none;
    justify-content: center;
    min-width: 44px;
    padding: 6px 12px;
    color: var(--muted);
    border-left: 1px solid var(--border);
    border-radius: 0 6px 6px 0;
  }
  .delrow .starbtn.on {
    color: var(--yellow);
  }
  .hint {
    padding: 2px 8px 4px;
  }
  .empty {
    color: var(--muted);
    justify-content: center;
    padding: 24px 0;
  }
  /* Day separators stay in the flow. */
  .log li.day {
    justify-content: center;
    margin: 6px 0;
  }
  /* The one floating label: a sticky row of no height at the top of the log
     (it takes no room; the negative margin eats the list gap). It shows the
     day of the messages under it (updateFloatDay). The row lets clicks
     through, the pill doesn't. */
  .log li.floatday {
    position: sticky;
    top: 4px;
    z-index: 3;
    flex: none;
    height: 0;
    margin-bottom: -6px;
    justify-content: center;
    align-items: flex-start;
    pointer-events: none;
  }
  .day button:hover,
  .floatday button:hover {
    color: var(--text);
  }
  .day button,
  .floatday button {
    pointer-events: auto;
    border: 1px solid var(--border);
    box-shadow: var(--drop, 0 2px 8px rgba(0, 0, 0, 0.35));
    font-weight: 500;
    cursor: pointer;
    font-size: 0.75rem;
    color: var(--muted);
    background: var(--panel);
    border-radius: 999px;
    padding: 2px 10px;
  }
  .older {
    justify-content: center;
    padding: 2px 0;
  }
  .older button {
    font-size: 0.75rem;
    padding: 4px 10px;
  }
  .unread {
    justify-content: center;
    margin: 6px 0;
  }
  .unread span {
    font-size: 0.72rem;
    font-weight: 600;
    color: var(--accent-text);
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 2px 10px;
  }
  /* Group chats. A line about the group: centred, quiet, like the day label. */
  .log li.sysline {
    justify-content: center;
    margin: 4px 0;
  }
  .sysline span {
    font-size: 0.75rem;
    color: var(--muted);
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 2px 10px;
    text-align: center;
    overflow-wrap: anywhere;
  }
  /* Who wrote a message in a group: above the first bubble of their run. */
  .sender {
    font-size: 0.75rem;
    font-weight: 600;
    padding: 0 4px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* One colour per member, the same wherever their name shows (memberColour in lib/groups.ts). */
  .mc0 {
    color: var(--name0, var(--blue));
  }
  .mc1 {
    color: var(--name1, #ff8a80);
  }
  .mc2 {
    color: var(--name2, var(--green));
  }
  .mc3 {
    color: var(--name3, var(--yellow));
  }
  .mc4 {
    color: var(--name4, #c792ea);
  }
  .mc5 {
    color: var(--name5, #4dd0e1);
  }
  .mc6 {
    color: var(--name6, #ffb074);
  }
  .mc7 {
    color: var(--name7, #f48fb1);
  }

  /* The member list while typing "@". */
  .mpick {
    display: flex;
    flex-direction: column;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius-ctl);
    padding: 4px;
    max-height: 40vh;
    overflow-y: auto;
  }
  .mpick button {
    display: flex;
    align-items: center;
    gap: 8px;
    background: transparent;
    color: var(--text);
    text-align: left;
    font-weight: 500;
    padding: 8px 10px;
    border-radius: var(--radius-ctl);
  }
  .mpick button.sel,
  .mpick button:hover {
    background: var(--panel-2);
  }
  /* Group info: the member list. */
  .members {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .members li {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding: 4px 0;
    min-height: 40px;
  }
  .mname {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 100%;
  }
  .owner {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 0.75rem;
    color: var(--muted);
  }
  .mbtns {
    margin-left: auto;
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    justify-content: flex-end;
  }
  .chatmenu .mbtns button {
    padding: 5px 9px;
    font-size: 0.8rem;
  }
  .pick {
    display: flex;
    align-items: center;
    gap: 10px;
    cursor: pointer;
    font-weight: 500;
    font-size: 0.95rem;
    color: var(--text);
  }
  .pick input {
    width: auto;
    flex: none;
  }

  /* Photo, audio or file about to be sent: the picture (or a name) on a dark frame, a line of
     details, then the caption with Cancel and Send at its right end. */
  .preview {
    gap: 8px;
    padding: 10px;
  }
  .pframe {
    position: relative;
    display: flex;
    justify-content: center;
    background: var(--bg);
    border-radius: var(--radius-ctl);
    overflow: hidden;
  }
  /* "Edit" over a corner of the photo that waits to be sent. */
  .pedit {
    position: absolute;
    right: 6px;
    bottom: 6px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    font-size: 0.85rem;
    background: rgb(0 0 0 / 0.7);
    color: #fff;
    border: 1px solid rgb(255 255 255 / 0.3);
  }
  .pframe img,
  .pframe video {
    display: block;
    max-width: 100%;
    max-height: min(45vh, 420px);
    object-fit: contain;
  }
  .paudio {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 600;
    min-width: 0;
  }
  .pname {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .preview audio {
    width: 100%;
  }
  .pinfo {
    font-size: 0.72rem;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .pcap {
    display: flex;
    align-items: center;
    gap: 4px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 3px 3px 3px 14px;
  }
  .pcap:focus-within {
    border-color: var(--green);
  }
  .pcap input {
    flex: 1;
    min-width: 0;
    border: none;
    background: none;
    padding: 8px 0;
    outline: none;
    box-shadow: none;
  }
  .bar {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  .undo {
    display: flex;
    gap: 8px;
    align-items: center;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 6px 10px;
    font-size: 0.85rem;
  }
  .undo .grow {
    flex: 1;
    min-width: 0;
  }
  .search {
    display: flex;
    align-items: center;
    gap: 4px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    /* 45 px tall, the same as the chat list's search box. */
    padding: 1.5px 6px;
  }
  .search input {
    flex: 1;
    min-width: 0;
    border: none;
    background: none;
    /* Room between the text and the count / arrows. */
    padding: 4px 2px;
    margin: 0 4px 0 2px;
    padding-left: 4px;
    color: var(--text);
    font: inherit;
  }
  /* The bar shows the focus, not the field inside it (a ring there would sit right against the text). */
  .search input:focus {
    outline: none;
    box-shadow: none;
  }
  .search:focus-within {
    border-color: var(--accent);
  }
  /* The browser's own clear x sits inside the field, over a long word: ours is beside it. */
  .search input::-webkit-search-cancel-button {
    -webkit-appearance: none;
    appearance: none;
    display: none;
  }
  .search .icon-btn {
    /* Round: the hover circle is as wide as it is tall. */
    width: 36px;
    height: 36px;
  }
  .search .sclear {
    width: 28px;
    height: 28px;
    font-size: 0.8rem;
    color: var(--muted);
    background: var(--panel-2);
  }
  .search .count {
    margin-right: 4px;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .jump {
    align-self: center;
    z-index: 3;
    margin-top: -36px;
    margin-bottom: 2px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 12px;
    font-size: 0.78rem;
    font-weight: 600;
    border-radius: 999px;
    background: var(--panel);
    border: 1px solid var(--border);
    color: var(--text);
    box-shadow: var(--drop, 0 6px 18px rgba(0, 0, 0, 0.4));
  }
  .jump.new {
    background: var(--brand);
    border-color: var(--brand);
    color: var(--accent-ink);
  }
  .composer {
    display: flex;
    gap: 6px;
    align-items: flex-end;
  }
  /* View once, switched on: green and marked "1", so it can't be missed before sending. */
  .oncebtn {
    position: relative;
    color: var(--muted);
  }
  .oncebtn.on,
  .oncebtn.on:not(:disabled):hover {
    background: var(--green);
    color: var(--accent-ink);
  }
  .oncebtn .one {
    position: absolute;
    right: 2px;
    bottom: 1px;
    min-width: 14px;
    height: 14px;
    border-radius: 7px;
    background: var(--accent-ink);
    color: var(--green);
    font-size: 0.62rem;
    font-weight: 700;
    line-height: 14px;
    text-align: center;
  }
  .oncenote {
    color: var(--green);
  }
  /* A view-once bubble: what it is, never what it says. */
  .once {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 2px 2px;
    color: var(--muted);
    font-style: italic;
    background: none;
    border: 0;
    font-size: inherit;
    text-align: left;
  }
  .once.open {
    color: var(--green);
    font-style: normal;
    font-weight: 600;
    cursor: pointer;
  }
  .once.open:disabled {
    opacity: 0.6;
  }
  .composer textarea {
    border-radius: var(--radius-ctl);
    padding: 8px 12px;
    /* No scrollbar: on a phone a font a pixel taller than the box showed one,
       a grey bar over the box's right edge. A long text still scrolls by
       finger, wheel or keys. */
    scrollbar-width: none;
  }
  .composer textarea::-webkit-scrollbar {
    display: none;
  }
  /* The message box and the photo button laid over its right edge. */
  .boxwrap {
    position: relative;
    display: flex;
    flex: 1;
    min-width: 0;
  }
  .boxwrap.hasphoto textarea {
    padding-right: 40px;
  }
  /* Bottom right: level with the one line of an empty box, and with the last line if it has grown. */
  .photobtn {
    position: absolute;
    right: 5px;
    bottom: 5px;
    width: 32px;
    height: 32px;
    padding: 0;
    display: grid;
    place-items: center;
    border: 0;
    border-radius: 50%;
    background: none;
    color: var(--muted);
    font-size: 1.05rem;
    line-height: 1;
  }
  .photobtn:not(:disabled):hover {
    color: var(--text);
  }
  .composer.rec {
    align-items: center;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 6px 10px;
  }
  .rectime {
    flex: 1;
    font-variant-numeric: tabular-nums;
  }
  .dot-rec {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--danger);
    animation: blink 1s infinite;
  }
  @keyframes blink {
    50% {
      opacity: 0.2;
    }
  }
  /* The message box grows with its text up to a cap, then scrolls inside. The cap follows what is
     visible (--app-h: the visual viewport, lib/viewport.ts), so with the on-screen keyboard open
     the box and the line being typed stay above it. */
  textarea {
    resize: none;
    max-height: min(160px, calc(var(--app-h, 100dvh) * 0.3));
  }
</style>
