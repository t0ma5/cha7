<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte';
  import { contactFragment, idleDevice, idleSnoozed, inviteProof, type IdleSnooze } from '@cha7/shared';
  import { clockNow } from '../lib/clock.ts';
  import { Chats } from '../lib/chats.svelte.ts';
  import type { Identity } from '../lib/identity.ts';
  import { createInvite, deleteAccount, deleteInvite, listInvites, listMembers, removeMember, serverConfig } from '../lib/api.ts';
  import { CONFIG_RANGES, MAX_BLOB_BYTES_PER_SENDER, MAX_BLOB_BYTES_TOTAL, cleanName, type ServerConfig } from '@cha7/shared';
  import { MEMBER_LABELS_KEY } from '../lib/backup.ts';
  import { AUTO_CLEAN_DAYS, displayName, type AutoDownload, type StorageUse } from '../lib/chats.svelte.ts';
  import { canPromptInstall, isIOS, isInstalled, onInstallChange, persistStorage, promptInstall } from '../lib/pwa.ts';
  import Backup from './Backup.svelte';
  import AutoBackup from './AutoBackup.svelte';
  import { allowAutoBackup, runAutoBackup, type AutoResult } from '../lib/autobackup-run.ts';
  import PasskeyBackup from './PasskeyBackup.svelte';
  import { loadPasskeyState, passkeyOk, passkeySupported, pkCreate, runPasskeyRefresh, type PasskeyState, type PkCreated } from '../lib/passkey.ts';
  import LinkCard from './LinkCard.svelte';
  import ChatList from './ChatList.svelte';
  import ChatView from './ChatView.svelte';
  import CallScreen from './CallScreen.svelte';
  import GroupCallScreen from './GroupCallScreen.svelte';
  import AddContact from './AddContact.svelte';
  import NewGroup from './NewGroup.svelte';
  import Icon from './Icon.svelte';
  import Avatar from './Avatar.svelte';
  import PhotoEditor from './PhotoEditor.svelte';
  import ShareTo from './ShareTo.svelte';
  import { takeShared, watchShellShares, type SharedIn } from '../lib/sharein.ts';
  import { fmtDur, isImageFile } from '../lib/media.ts';
  import { cancelVoiceRec, voiceRec } from '../lib/voicerec.svelte.ts';
  import Devices from './Devices.svelte';
  import LogOut from './LogOut.svelte';
  import LockSettings from './LockSettings.svelte';
  import Usage from './Usage.svelte';
  import Federation from './Federation.svelte';
  import { lock, lockNow, setLockBusy, willLock } from '../lib/lock.svelte.ts';
  import { watchCover } from '../lib/cover.ts';
  import { TTL_CHOICES } from '../lib/expire.ts';
  import { TEXT_SIZES, loadTextSize, setTextSize, type TextSize } from '../lib/textsize.ts';
  import { THEMES, loadTheme, setTheme, type Theme } from '../lib/theme.ts';
  import { applyUpdate, holdReload, isHeld, keepOpenChat, takeReopen, update } from '../lib/update.svelte.ts';
  import { pushSupported, pushWanted, setPushWanted, subscribePush, unsubscribePush } from '../lib/push.ts';
  import AlertChecks from './AlertChecks.svelte';
  import { inShell, onShellIdle, shellChecks, tellShell } from '../lib/shell.ts';
  import {
    loadNotifySettings,
    notifyPermission,
    notifySupported,
    onNotificationClick,
    requestNotifyPermission,
    saveNotifySettings,
    showNotification,
    type NotifySettings,
    CALL_TAG,
    clearNotifications,
  } from '../lib/notify.ts';
  import { kvDel, kvGet, kvSet, wipeLocal } from '../lib/db.ts';
  import { dropLayers, leaveLayers, popLayer } from '../lib/backstack.ts';

  let {
    me: initial,
    contactLink = null,
    inviter = null,
    newNote = false,
  }: {
    me: Identity;
    contactLink?: { pub: string; name: string; h?: string } | null;
    /** Just joined with an invite that named its sender: connect to them. */
    inviter?: { pub: string; name: string; token: string } | null;
    /** Opened by "New note" in the app icon's menu: Notes opens with an empty note. */
    newNote?: boolean;
  } = $props();

  // Props are read once on purpose: Home is remounted when the identity changes.
  // svelte-ignore state_referenced_locally
  let me = $state(initial);
  // svelte-ignore state_referenced_locally
  const chats = new Chats(initial);

  type View = 'list' | 'chat' | 'add' | 'me';
  // svelte-ignore state_referenced_locally
  let view = $state<View>(contactLink ? 'add' : 'list');
  // svelte-ignore state_referenced_locally
  let mePanel = $state<'link' | 'backup' | 'invite' | 'admin' | 'settings' | 'devices'>(initial.backedUpAt ? 'link' : 'backup');
  let pushOn = $state(false);
  let pushBusy = $state(false);
  let pushMsg = $state('');

  async function setPushOn(on: boolean) {
    pushMsg = '';
    pushBusy = true;
    try {
      if (on) {
        if (!(await requestNotifyPermission())) throw new Error('The browser blocked notifications. Allow them in the site settings.');
        if (!chats.vapid) throw new Error('Push is not set up on the server yet.');
        chats.setPush(await subscribePush(chats.vapid));
      } else {
        await unsubscribePush();
        chats.setPush(null);
      }
      await setPushWanted(on);
      pushOn = on;
    } catch (err) {
      pushMsg = err instanceof Error ? err.message : 'Could not change push.';
      pushOn = false;
    } finally {
      pushBusy = false;
    }
  }
  /** Days the server keeps a waiting file (admin setting, 1 to 30; known after the first connect). */
  /** File space of an inbox on the server (fixed in shared/src/blob.ts, not an admin setting). */
  const inboxMB = MAX_BLOB_BYTES_TOTAL / 1048576;
  const contactMB = MAX_BLOB_BYTES_PER_SENDER / 1048576;
  const keepDays = $derived(Math.max(1, Math.round(chats.retention / 86_400_000)));
  const AUTO_DL: { v: AutoDownload; label: string }[] = [
    { v: 'always', label: 'Always' },
    { v: 'small', label: 'Only up to 1 MB (most photos and voice notes)' },
    { v: 'never', label: 'Never: tap each one' },
  ];
  // ---------- Shared into cha7 from another app (lib/sharein.ts) ----------
  /** Files or text another app shared: "Send to…" is open until a chat is picked (or it is cancelled). */
  let shared = $state.raw<SharedIn | null>(null);
  async function sendSharedTo(pub: string) {
    const s = shared;
    shared = null;
    if (s) await handOver(pub, s.files, s.text);
  }
  /** Opens a chat with these files in its preview and this text in its message box. Nothing is sent before Send there. */
  async function handOver(pub: string, files: File[], text = '') {
    // The chat on screen takes files as if they were dropped on it: a reply or an edit begun there stays.
    if (!text && chatView && view === 'chat' && chats.active === pub) return chatView.giveFiles(files);
    if (chats.active === pub) chats.close(); // opened anew, so the chat view takes what was shared
    const given = { peer: pub, files, text };
    chats.shareIn = given;
    await openChat(pub);
    // Not taken (another chat was opened, or this one closed, meanwhile): it must not turn up there later.
    await tick();
    if (chats.shareIn === given) chats.shareIn = null;
  }
  let chatView = $state<ReturnType<typeof ChatView>>();

  // ---------- Profile photo ----------
  let avatarInput: HTMLInputElement | undefined = $state();
  /** The picture picked for a profile photo: the editor is open on it (a square part is chosen there). */
  let avatarFile = $state.raw<File | null>(null);
  let avatarBusy = $state(false);
  let avatarMsg = $state('');
  function pickAvatar(el: HTMLInputElement) {
    const f = el.files?.[0];
    el.value = '';
    avatarMsg = '';
    if (!f) return;
    if (!isImageFile(f)) {
      avatarMsg = 'Pick a photo or another picture.';
      return;
    }
    avatarFile = f;
  }
  /** `img`: the new photo (from the editor), or null to remove mine. */
  async function saveAvatar(img: string | null) {
    avatarFile = null;
    avatarMsg = '';
    avatarBusy = true;
    try {
      await chats.setAvatar(img);
    } catch (err) {
      avatarMsg = err instanceof Error ? err.message : 'Could not change the photo.';
    } finally {
      avatarBusy = false;
    }
  }

  // ---------- Theme (this device; lib/theme.ts) ----------
  let theme = $state<Theme>(loadTheme());
  function pickTheme(v: Theme) {
    theme = v;
    setTheme(v);
  }

  // ---------- Text size (this device; lib/textsize.ts) ----------
  let textSize = $state<TextSize>(loadTextSize());
  function pickTextSize(v: TextSize) {
    textSize = v;
    setTextSize(v);
  }

  // ---------- Old media and storage ----------
  /** A choice of "Remove local copies … older than" that waits for a yes (it removes files right away). */
  let cleanAsk = $state<number | null>(null);
  let cleanBusy = $state(false);
  let cleanMsg = $state('');
  async function pickAutoClean(days: number) {
    cleanMsg = '';
    if (days && days !== chats.autoClean) {
      cleanAsk = days;
      return;
    }
    cleanAsk = null;
    await chats.setAutoClean(days);
  }
  async function confirmAutoClean() {
    const days = cleanAsk;
    if (!days || cleanBusy) return;
    cleanBusy = true;
    try {
      await chats.setAutoClean(days);
      cleanAsk = null;
      if (storage) void loadStorage();
    } catch {
      cleanMsg = 'Could not clean up. Try again.';
    } finally {
      cleanBusy = false;
    }
  }
  /** The storage page: read when asked for, never by itself. */
  let storage = $state<(StorageUse & { usage?: number; quota?: number }) | null>(null);
  let storageBusy = $state(false);
  let storageMsg = $state('');
  async function loadStorage() {
    storageBusy = true;
    storageMsg = '';
    try {
      const use = await chats.storageUse();
      // What the browser counts for the whole app (database, cache, the app itself); not every browser tells.
      let est: StorageEstimate = {};
      try {
        est = (await navigator.storage?.estimate?.()) ?? {};
      } catch {
        // no estimate here: cha7's own numbers still show
      }
      storage = { ...use, usage: est.usage, quota: est.quota };
    } catch {
      storageMsg = 'Could not read what is stored.';
    } finally {
      storageBusy = false;
    }
  }
  const fmtSize = (n: number) =>
    n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`;
  /** A chat on the storage page: it opens on "Shared in this chat", with Clean up showing. */
  function openCleanUp(pub: string) {
    chats.cleanUpFor = pub;
    void openChat(pub);
  }

  /** "Hide cha7 in the app switcher": the choice made here, or (none made) on while the app lock is on. */
  const hideSwitcher = $derived(chats.hideSwitcher ?? lock.on);

  let notify = $state<NotifySettings>({ enabled: false, preview: false });
  let notifyMsg = $state('');
  let installDismissed = $state(true);
  // Backup reminder: only for an account with this one device (a second
  // device is a way back too), when no backup was saved in 30 days, or ever.
  // Dismissed, it stays away for 30 days.
  const BACKUP_NOTE_KEY = 'backupNoteHidden';
  const BACKUP_EVERY_MS = 30 * 24 * 3600_000;
  /** Until when the reminder is hidden (0: not hidden; null: not read yet, so nothing shows). */
  let backupHiddenUntil = $state<number | null>(null);
  /** The server's device list is in, and this device is the only one on it. */
  const oneDevice = $derived(chats.devices.length > 0 && !chats.devices.some((d) => d.id !== chats.deviceId));
  const backupDays = $derived(me.backedUpAt ? Math.floor((Date.now() - me.backedUpAt) / 86_400_000) : null);
  // ---------- Passkey backup (lib/passkey.ts) ----------
  /** What this device remembers of the passkey backup (null: none); undefined until read, so nothing shows before. */
  let pk = $state.raw<PasskeyState | null | undefined>(undefined);
  const pkCan = passkeySupported();
  /** A passkey being made from the reminder's button: the card in Settings › Backup takes it from there. */
  let pkFlow: Promise<PkCreated> | null = null;
  // While a passkey backup is on and its data is kept fresh, it is the way back: no reminder.
  const backupDue = $derived(
    oneDevice && backupHiddenUntil !== null && pk !== undefined && !passkeyOk(pk) && Date.now() >= backupHiddenUntil && (!me.backedUpAt || Date.now() - me.backedUpAt > BACKUP_EVERY_MS),
  );
  function hideBackupNote() {
    backupHiddenUntil = Date.now() + BACKUP_EVERY_MS;
    void kvSet(BACKUP_NOTE_KEY, backupHiddenUntil).catch(() => {});
  }
  /** The reminder's "Save to passkey": the passkey call is the first thing the tap does; the card shows the rest. */
  function pkFromNote() {
    const p = pkCreate(me.name);
    p.catch(() => {}); // the card shows why
    pkFlow = p;
    show('me');
    mePanel = 'backup';
  }
  /** Uploads the passkey backup's data again if it is on and due. Cheap when not. */
  const pkTick = () => {
    if (document.hidden || chats.status === 'removed') return;
    void runPasskeyRefresh(me).then((s) => (pk = s), () => {});
  };
  // ---------- Automatic backup to a folder (lib/autobackup.ts) ----------
  /** A backup is due and the browser wants a tap before cha7 writes to the folder again: the folder's name. */
  let autoAsk = $state<string | null>(null);
  /** The "Allow backups" note was put away (until the app is opened again). */
  let autoAskHidden = $state(false);
  function onAutoResult(r: AutoResult) {
    // A backup written by itself counts for the reminder like one saved by hand.
    if (r.st === 'done') me = { ...me, backedUpAt: r.at };
    if (r.st !== 'busy') autoAsk = r.st === 'ask' ? r.cfg.folder : null;
  }
  /** Writes a backup if automatic backups are on and one is due. Cheap when not. */
  const autoTick = () => {
    if (document.hidden || chats.status === 'removed') return;
    void runAutoBackup().then(onAutoResult, () => {});
  };
  async function allowAuto() {
    if (!(await allowAutoBackup())) return;
    autoAsk = null;
    onAutoResult(await runAutoBackup());
  }
  /** Just restored or linked: old devices still count until forgotten. */
  let askForget = $state(false);
  const meTabs = $derived([
    { id: 'settings' as const, icon: 'sliders' as const, label: 'General' },
    { id: 'devices' as const, icon: 'device' as const, label: 'Devices' },
    { id: 'invite' as const, icon: 'add-user' as const, label: 'Invite' },
    { id: 'link' as const, icon: 'qr' as const, label: 'My link' },
    { id: 'backup' as const, icon: 'key' as const, label: 'Backup' },
    ...(me.admin ? [{ id: 'admin' as const, icon: 'shield' as const, label: 'Admin' }] : []),
  ]);
  const oldDevices = $derived(askForget && chats.devices.some((d) => d.id !== chats.deviceId));

  // ---------- An idle device of mine: forget it? ----------
  // Every message to me stays on the server while one of my devices lacks it,
  // until the server forgets that device (the admin's days). I know sooner that
  // an old browser or phone is gone. From the device list of the connect
  // (`hello`), nothing else is asked. "Not now" is kept on this device.
  const IDLE_SNOOZE_KEY = 'idleSnooze';
  /** Until when the question about each device is hidden (null: not read yet, so nothing shows). */
  let idleSnooze = $state<IdleSnooze | null>(null);
  /** The device whose "Forget" was tapped once: the second tap forgets (as in Settings › Devices). */
  let idleConfirm = $state<string | null>(null);
  /** Forgotten from the question: gone from it at once, also while the frame still waits for a connection. */
  let idleDone = $state<string[]>([]);
  const idle = $derived(
    idleSnooze === null
      ? null
      : idleDevice(chats.devices.filter((d) => !idleDone.includes(d.id)), chats.deviceId, clockNow(), idleSnooze, chats.forgetDays),
  );
  function snoozeIdle(id: string) {
    idleSnooze = idleSnoozed(idleSnooze ?? {}, chats.devices, id, clockNow());
    idleConfirm = null;
    void kvSet(IDLE_SNOOZE_KEY, $state.snapshot(idleSnooze)).catch(() => {});
  }
  function forgetIdle(id: string) {
    chats.unlinkDevice(id);
    idleDone = [...idleDone, id];
    idleConfirm = null;
  }

  let members = $state<{ pub: string; joined: number; admin: boolean; invitedBy?: string }[] | null>(null);
  let membersError = $state('');
  let confirmRemove = $state<string | null>(null);

  let deleteText = $state('');
  let deleteBusy = $state(false);
  let deleteError = $state('');

  // ---------- Admin: four tabs, one job each ----------
  type AdminTab = 'overview' | 'people' | 'settings' | 'federation';
  let adminTab = $state<AdminTab>('overview');
  const adminTabs: { id: AdminTab; icon: 'server' | 'group' | 'sliders' | 'circle-nodes'; label: string }[] = [
    { id: 'overview', icon: 'server', label: 'Overview' },
    { id: 'people', icon: 'group', label: 'People' },
    { id: 'settings', icon: 'sliders', label: 'Settings' },
    { id: 'federation', icon: 'circle-nodes', label: 'Federation' },
  ];

  // ---------- Admin: server settings ----------
  let cfg = $state<ServerConfig | null>(null);
  let cfgDefaults = $state<ServerConfig | null>(null);
  /** Does the server have a TURN key (the relay of calls and P2P chats)? null: not known yet. */
  let relaySet = $state<boolean | null>(null);
  let cfgBusy = $state(false);
  let cfgMsg = $state('');
  type NumKey = keyof typeof CONFIG_RANGES;
  type Field = { key: NumKey; label: string; unit?: string; hint?: string } | { key: 'membersCanInvite' | 'joinsPaused'; label: string; bool: true; hint?: string };
  type CfgGroup = { title: string; fields: Field[] };
  /** The settings most admins change, shown first. */
  const cfgCommon: CfgGroup[] = [
    {
      title: 'Members and invites',
      fields: [
        { key: 'joinsPaused', label: 'Pause new members (invite links stop working)', bool: true },
        { key: 'membersCanInvite', label: 'Members can invite (off: only the admin)', bool: true },
        { key: 'inviteDays', label: 'Invite links stay valid for', unit: 'days' },
      ],
    },
    {
      title: 'Chats',
      fields: [
        {
          key: 'maxFileMB',
          label: 'File sharing limit (photo, video, audio, files)',
          unit: 'MB',
          hint: 'The largest one file can be. A lower limit means shorter videos. P2P chat has its own limit.',
        },
        { key: 'maxGroupSize', label: 'Max group size', unit: 'members', hint: 'Bigger groups cost more requests. Groups already bigger keep working.' },
        { key: 'retentionDays', label: 'Keep undelivered messages and files', unit: 'days', hint: 'Then they are deleted from the server.' },
      ],
    },
  ];
  /** Limits that keep the server inside the Free plan and keep members from flooding each other: folded away. */
  const cfgAdvanced: CfgGroup[] = [
    {
      title: 'Free-plan safety',
      fields: [
        {
          key: 'inboxDailyReads',
          label: 'Daily read limit per inbox',
          unit: 'rows',
          hint: 'Past it, that inbox pauses until 00:00 UTC, so one runaway inbox can never use up the Free plan for everyone (5,000,000 rows a day in total).',
        },
        {
          key: 'senderReadShare',
          label: 'Share of an inbox\'s daily reads one sender may use',
          unit: '%',
          hint: 'Past it, that sender is refused at that inbox until 00:00 UTC, so one member can\'t pause someone else\'s inbox. The owner\'s own devices are never limited.',
        },
        { key: 'registryDailyReads', label: 'Daily read limit for the registry', unit: 'rows', hint: 'Joins, invites, admin and device links. Settings always stay reachable.' },
        { key: 'connectsPerMinute', label: 'Connects per minute per inbox', hint: 'Each app open or reconnect counts.' },
        { key: 'sendsPerMinute', label: 'Messages per minute from one sender', hint: 'Per inbox. Receipts and sync copies count too.' },
      ],
    },
    {
      title: 'Strangers (message requests)',
      fields: [
        { key: 'strangerMessages', label: 'Messages a stranger can send before being accepted', hint: '0 = message requests are dropped.' },
        { key: 'strangerFileMB', label: 'File space for a stranger', unit: 'MB', hint: '0 = strangers can send no files.' },
      ],
    },
    {
      title: 'Invites per member',
      fields: [
        { key: 'memberOpenInvites', label: 'Open invites per member', hint: 'Unused, not expired invites at once.' },
        { key: 'memberInvitesPerDay', label: 'New invites per member per day' },
      ],
    },
    {
      title: 'Devices',
      fields: [{ key: 'deviceForgetDays', label: 'Forget a device not seen for', unit: 'days', hint: 'Messages are kept for every known device until then.' }],
    },
  ];
  /** A setting that differs from the default (the form shows "changed" and a reset). */
  const cfgChanged = (k: Field['key']): boolean => !!cfg && !!cfgDefaults && cfg[k] !== cfgDefaults[k];
  const advChanged = $derived(cfgAdvanced.flatMap((g) => g.fields).filter((f) => cfgChanged(f.key)).length);
  /** Input width class: as many characters as the largest allowed value has. */
  const widthOf = (k: NumKey) => `w${String(CONFIG_RANGES[k][1]).length}`;

  /** "Reset to defaults" was tapped: it asks once more before every setting is saved back to its default. */
  let confirmCfgReset = $state(false);

  async function loadCfg(set?: Partial<ServerConfig>) {
    confirmCfgReset = false;
    cfgBusy = true;
    cfgMsg = '';
    try {
      const r = await serverConfig(me, set);
      cfg = r.config;
      cfgDefaults = r.defaults;
      relaySet = r.relay;
      if (set) cfgMsg = 'Saved. Inboxes pick it up within a few minutes.';
    } catch (err) {
      cfgMsg = err instanceof Error ? err.message : 'Could not load the settings.';
    } finally {
      cfgBusy = false;
    }
  }

  /** Names I gave members (admin, this device and my backups only: the server never sees them). */
  let labels = $state<Record<string, string>>({});
  let renaming = $state<string | null>(null);
  let renameText = $state('');
  function startRename(pub: string) {
    renaming = pub;
    renameText = labels[pub] ?? '';
  }
  async function saveLabel(e: SubmitEvent, pub: string) {
    e.preventDefault();
    const n = cleanName(renameText);
    const next = { ...labels };
    if (n) next[pub] = n;
    else delete next[pub]; // empty: back to the contact name or the key
    labels = next;
    renaming = null;
    await kvSet(MEMBER_LABELS_KEY, next);
  }
  const shortKey = (pub: string) => `${pub.slice(0, 8)}…${pub.slice(-4)}`;

  // ---------- Admin: open invites ----------
  let invites = $state<{ id: string; created: number; exp: number; by: string | null }[] | null>(null);
  let invitesError = $state('');
  let confirmUninvite = $state<string | null>(null);
  async function loadInvites() {
    invitesError = '';
    try {
      invites = await listInvites(me);
    } catch (err) {
      invitesError = err instanceof Error ? err.message : 'Could not load invites.';
    }
  }
  async function doUninvite(id: string) {
    invitesError = '';
    try {
      await deleteInvite(me, id);
      confirmUninvite = null;
      invites = (invites ?? []).filter((i) => i.id !== id);
    } catch (err) {
      invitesError = err instanceof Error ? err.message : 'Could not delete the invite.';
    }
  }

  async function loadMembers() {
    membersError = '';
    void loadInvites();
    try {
      labels = (await kvGet<Record<string, string>>(MEMBER_LABELS_KEY)) ?? {};
      members = await listMembers(me);
    } catch (err) {
      membersError = err instanceof Error ? err.message : 'Could not load members.';
    }
  }

  async function doRemove(pub: string) {
    membersError = '';
    try {
      await removeMember(me, pub);
      confirmRemove = null;
      await loadMembers();
    } catch (err) {
      membersError = err instanceof Error ? err.message : 'Could not remove.';
    }
  }

  async function doDelete() {
    deleteBusy = true;
    deleteError = '';
    try {
      await deleteAccount(me);
      chats.stop();
      await wipeLocal();
      location.replace('/');
    } catch (err) {
      deleteError = err instanceof Error ? err.message : 'Could not delete.';
      deleteBusy = false;
    }
  }

  const memberName = (pub: string) => {
    if (pub === me.pub) return `${me.name} (you)`;
    if (labels[pub]) return labels[pub];
    const c = chats.contacts.find((x) => x.pub === pub);
    return c ? displayName(c) : shortKey(pub);
  };

  $effect(() => {
    if (view === 'me' && mePanel === 'admin' && me.admin && members === null) void loadMembers();
    if (view === 'me' && mePanel === 'admin' && me.admin && cfg === null) void loadCfg();
  });

  let installed = $state(isInstalled());
  let canInstall = $state(canPromptInstall());
  let persisted = $state<boolean | null>(null);

  let inviteLink = $state<{ link: string; exp: number } | null>(null);
  let inviteBusy = $state(false);
  let inviteError = $state('');

  // No automatic update reload (lib/update.svelte.ts) during a call or a P2P chat,
  // nor while a form is open, something shared waits for its chat, or a new invite link is on screen.
  $effect(() => {
    if (chats.inCall || chats.p2p.session !== null) return holdReload('call');
  });
  $effect(() => {
    if (view === 'add' || shared || avatarFile || inviteBusy || (inviteLink && view === 'me' && mePanel === 'invite')) return holdReload('home');
  });

  const myLink = $derived(`${location.origin}/#${contactFragment(me.pub, me.name, location.host)}`);

  type BadgeNavigator = Navigator & {
    setAppBadge?: (n?: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
  };

  // Pop-ups while hidden need the socket; otherwise it may rest until visible.
  $effect(() => {
    chats.keepAliveHidden = notify.enabled;
    chats.setVisible(!document.hidden); // also right at start (opened in a background tab)
  });

  $effect(() => {
    const n = chats.unreadTotal;
    document.title = n ? `(${n}) cha7` : 'cha7';
    // Installed apps show the count on their icon where the browser allows it.
    const nav = navigator as BadgeNavigator;
    if (n && nav.setAppBadge) void nav.setAppBadge(n).catch(() => {});
    else if (nav.clearAppBadge) void nav.clearAppBadge().catch(() => {});
  });

  const onVisible = () => {
    chats.setVisible(!document.hidden);
    if (!document.hidden) {
      void clearNotifications();
      chats.poke();
      if (view === 'chat') chats.markRead();
      autoTick();
    }
  };
  const onOnline = () => chats.poke();

  // ---------- Keyboard shortcuts (computers) ----------
  // Here: Alt+Up / Alt+Down (previous / next chat) and Esc out of Add, New
  // group and Settings. The open chat has its own (ChatView): Esc, Ctrl+F,
  // Ctrl+Enter. The lock screen is another page (Home isn't there then).
  const typing = (t: EventTarget | null) =>
    t instanceof HTMLElement && (t.isContentEditable || t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && !['checkbox', 'radio', 'button', 'file'].includes(t.type)));
  function onKeys(e: KeyboardEvent) {
    if (e.defaultPrevented || e.isComposing) return;
    // A page or sheet over the app (chat info, media, a photo, a call, a confirm in it): its own keys only.
    if (document.querySelector('[role="dialog"], [role="alertdialog"], .app-cover')) return;
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      // In a field with text in it, the keys stay the field's (on a Mac they move the cursor).
      const t = e.target;
      if (typing(t) && ((t as HTMLInputElement).value || (t as HTMLElement).isContentEditable)) return;
      const list = chats.sorted;
      if (!list.length) return;
      const at = list.findIndex((c) => c.pub === chats.active);
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const next = at < 0 ? (step > 0 ? 0 : list.length - 1) : at + step;
      if (next < 0 || next >= list.length) return;
      e.preventDefault();
      void openChat(list[next].pub);
      return;
    }
    if (e.key === 'Escape' && !e.altKey && !e.ctrlKey && !e.metaKey && view !== 'chat' && view !== 'list' && !typing(e.target)) {
      e.preventDefault();
      show('list');
    }
  }
  /** Closing or leaving the page: waiting receipts go out now. */
  const onHide = () => chats.setVisible(false);

  // ---------- Test notification ----------
  let testBusy = $state(false);
  let testLines = $state<{ text: string; bad: boolean }[]>([]);
  const serviceName = (host: string) =>
    /googleapis/.test(host) ? 'Google (Chrome, Brave, Edge on Android…)' : /apple/.test(host) ? 'Apple (Safari)' : /mozilla/.test(host) ? 'Mozilla (Firefox)' : /windows/.test(host) ? 'Microsoft (Edge on Windows)' : host;
  function explain(status: number): { text: string; bad: boolean } {
    if (status >= 200 && status < 300) return { text: 'sent: it should show within seconds', bad: false };
    if (status === 404 || status === 410) return { text: 'the subscription is gone: turn “Notify me when the app is closed” off and on there', bad: true };
    if (status === 401 || status === 403) return { text: `refused (${status}): the push service didn't accept the server's key; turn notifications off and on there`, bad: true };
    if (status === 429) return { text: 'the push service is limiting pushes right now (429): try later', bad: true };
    if (status === 0) return { text: "the push service couldn't be reached", bad: true };
    return { text: `refused (${status})`, bad: true };
  }
  async function runPushTest() {
    testBusy = true;
    testLines = [];
    try {
      const r = await chats.testPush();
      if (!r)
        testLines = [
          {
            text:
              chats.status === 'online'
                ? 'No answer from the server yet (the app was in the background): did the notification show?'
                : 'Not connected to the server: try again when online.',
            bad: true,
          },
        ];
      else if (r.s === 429) testLines = [{ text: 'Wait a minute before the next test.', bad: true }];
      else if (!r.results.length)
        testLines = [{ text: 'No device has “Notify me when the app is closed” on, so nothing was sent.', bad: true }];
      else
        testLines = r.results.map((x, i) => {
          const e = explain(x.status);
          const who = x.device === chats.deviceId ? 'This device' : `Other device ${i + 1}`;
          return { text: `${who} · ${serviceName(x.host)}: ${e.text}`, bad: e.bad };
        });
    } finally {
      testBusy = false;
    }
  }

  async function setNotify(next: NotifySettings) {
    notifyMsg = '';
    if (next.enabled && !(await requestNotifyPermission())) {
      next = { ...next, enabled: false };
      notifyMsg = 'The browser blocked notifications. Allow them in the site settings, then try again.';
    }
    notify = next;
    await saveNotifySettings(next);
  }

  chats.onNotify = (title, body, pub) => {
    if (!notify.enabled) return;
    const text = !body ? 'New message request' : notify.preview ? body.slice(0, 140) : 'New message';
    void showNotification(title, text, pub, openChat);
  };

  /** The Android app shows pop-ups itself (one from before it could doesn't answer, and gets no switch for them). */
  let shellPopups = $state(false);
  void shellChecks().then((c) => (shellPopups = c !== null));

  // A call ringing while the tab is hidden: a pop-up, if pop-ups are on.
  chats.onCallNotify = (name, pub) => {
    if (notify.enabled) void showNotification(name, 'Incoming call', pub, openChat, CALL_TAG);
  };

  // In a call (not while one only rings): the Android app keeps it going in the background.
  const talking = $derived([chats.calls.call, chats.gcalls.call].some((c) => c && c.state !== 'ringing'));
  $effect(() => tellShell({ t: 'call', on: talking }));

  // The Android app, some minutes in the background: this page may rest, unless it shows the names, or something is
  // under way (a call, also one that rings; a recording, a file, a form: what holds a reload off holds this off too).
  // With the app lock on it locks first, so the keys don't stay in memory for longer.
  onDestroy(onShellIdle(() => !notify.enabled && !willLock() && !isHeld() && !chats.moving && !chats.calls.call && !chats.gcalls.call));

  onMount(() => {
    addEventListener('popstate', onPop);
    // The app lock never cuts off a call or a P2P chat that runs in the background.
    setLockBusy(() => chats.inCall || chats.p2p.session !== null);
    chats.start();
    // Something shared into cha7 from another app waits for a chat to be picked. (Home is only
    // there once the app lock is open and this tab is the app: nothing of it shows before.)
    void takeShared().then((s) => (shared = s));
    const offShares = watchShellShares((s) => (shared = s));
    // Opened from an "Incoming call" notification, or anyway: the app is on screen now.
    if (!document.hidden) void clearNotifications();
    loadNotifySettings().then((s) => (notify = { ...s, enabled: s.enabled && notifyPermission() === 'granted' }));
    kvGet<boolean>('installDismissed').then((d) => (installDismissed = d === true));
    kvGet<number>(BACKUP_NOTE_KEY).then((t) => (backupHiddenUntil = typeof t === 'number' ? t : 0), () => (backupHiddenUntil = 0));
    loadPasskeyState().then((s) => (pk = s), () => (pk = null));
    kvGet<boolean>('askForgetDevices').then((v) => (askForget = v === true));
    kvGet<IdleSnooze>(IDLE_SNOOZE_KEY).then((s) => (idleSnooze = s && typeof s === 'object' ? s : {}), () => (idleSnooze = {}));
    pushWanted().then((w) => (pushOn = w && notifyPermission() === 'granted'));
    const offClick = onNotificationClick((pub) => void openChat(pub));
    persistStorage().then((p) => (persisted = p));
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pagehide', onHide);
    window.addEventListener('online', onOnline);
    window.addEventListener('keydown', onKeys);
    // "Hide cha7 in the app switcher": a cover over the app while it is in the background.
    const offCover = watchCover(() => hideSwitcher);
    const off = onInstallChange(() => {
      installed = isInstalled();
      canInstall = canPromptInstall();
    });
    // Automatic backups: a first look once the app has settled, then every half hour while it is open.
    // The passkey backup's data goes with them (at most one upload a day).
    const backupTick = () => {
      autoTick();
      pkTick();
    };
    const autoFirst = setTimeout(backupTick, 20_000);
    const autoEvery = setInterval(backupTick, 30 * 60_000);
    // No backup yet: the yellow card asks; using the app comes first.
    // svelte-ignore state_referenced_locally
    if (inviter) void connectInviter(inviter);
    return () => {
      removeEventListener('popstate', onPop);
      off();
      offClick();
      offCover();
      offShares();
      clearTimeout(autoFirst);
      clearInterval(autoEvery);
    };
  });
  onDestroy(() => {
    setLockBusy(() => false);
    chats.stop();
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('pagehide', onHide);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('keydown', onKeys);
  });

  /** One-link onboarding: add whoever invited me, say hello (their app adds me back), open the chat. */
  async function connectInviter(i: { pub: string; name: string; token: string }) {
    try {
      const pub = await chats.add(i.pub, i.name);
      await chats.sendHello(pub, await inviteProof(i.token));
      await openChat(pub);
    } catch {
      // Not fatal: they can still swap contact links by hand.
    }
  }

  async function openChat(pub: string) {
    await chats.open(pub);
    view = 'chat';
  }

  /** A message found by the search across all chats: its chat opens at that message (the chat view takes `chats.jump`). */
  async function openChatAt(pub: string, id: string) {
    chats.jump = { peer: pub, id };
    if (chats.active === pub && view === 'chat') return;
    await openChat(pub);
  }

  // An automatic update reload (lib/update.svelte.ts) brings back the chat that
  // was open, so the new version doesn't look like a reset; the chat keeps its
  // own scroll position. Opened once the chat list knows it.
  keepOpenChat(() => (view === 'chat' ? chats.active : null));
  let reopen = takeReopen();
  // Opened by "New note" in the app icon's menu (App.svelte): Notes opens with an empty note
  // (the chat view takes `chats.newNote`), once the chat list is in.
  // svelte-ignore state_referenced_locally
  let wantNote = newNote;
  $effect(() => {
    if (!wantNote || view !== 'list' || !chats.contacts.some((c) => c.pub === me.pub)) return;
    wantNote = false;
    reopen = null;
    chats.newNote = true;
    void openChat(me.pub);
  });
  $effect(() => {
    const pub = reopen;
    if (pub && view === 'list' && chats.contacts.some((c) => c.pub === pub)) {
      reopen = null;
      void openChat(pub);
    }
  });

  // A voice message is being recorded for a chat that is not the one on screen
  // (lib/voicerec.svelte.ts): a red bar says so on every screen, so the open
  // microphone is never hidden. A tap opens that chat.
  const recAway = $derived(voiceRec.live && voiceRec.pub !== null && !(view === 'chat' && chats.active === voiceRec.pub) ? voiceRec.pub : null);
  const recName = $derived.by(() => {
    const c = recAway ? chats.contacts.find((x) => x.pub === recAway) : undefined;
    return c ? displayName(c) : '';
  });
  // Its chat was deleted or blocked, I am out of that group, or the account
  // was removed: the recording is thrown away and the microphone goes off.
  $effect(() => {
    const pub = voiceRec.pub;
    if (!pub) return;
    const c = chats.contacts.find((x) => x.pub === pub);
    if (!c || c.status === 'blocked' || c.group?.out || chats.status === 'removed' || chats.status === 'unproven') cancelVoiceRec();
  });

  /** Switch screens. Leaving a chat by any route closes it, so new messages
   *  are not marked read while the user looks at something else. */
  function show(v: 'list' | 'add' | 'me') {
    // Pages open over the chat (a note, a photo…) go with it, and their history steps too.
    const n = dropLayers();
    if (v === 'list') layersToo += n;
    else leaveLayers(n);
    if (chats.active) chats.close();
    view = v;
  }

  function back() {
    layersToo += dropLayers();
    chats.close();
    view = 'list';
  }

  // Phone back gesture / back button: a chat, Add or Settings sits one step
  // above the chat list in the browser history, so "back" returns to the list
  // instead of leaving cha7.
  let inHistory = false;
  /** Our own history.back() is on its way (browsers run it a moment later). */
  let ownBack = false;
  /** History steps of pages that were open over the chat when it closed: the back to the list goes past them too. */
  let layersToo = 0;
  $effect(() => {
    const inner = view !== 'list';
    if (inner && !inHistory) {
      history.pushState({ cha7: 'inner' }, '');
      inHistory = true;
    } else if (!inner && inHistory) {
      inHistory = false;
      ownBack = true;
      const steps = 1 + layersToo;
      layersToo = 0;
      history.go(-steps); // left by the app's own back button: drop our entry (and those of pages that were open over the chat)
    }
  });
  const onPop = () => {
    // A page over the chat (a note, a photo…): back closes it, the chat stays (lib/backstack.ts).
    if (popLayer()) return;
    if (ownBack) {
      ownBack = false;
      // A chat opened before that back landed: it took our new entry with it,
      // so put one back (the chat stays open, the next back returns to the list).
      if (view !== 'list') {
        history.pushState({ cha7: 'inner' }, '');
        inHistory = true;
      }
      return;
    }
    if (!inHistory) return;
    inHistory = false;
    if (view !== 'list') back();
  };

  async function newInvite() {
    inviteBusy = true;
    inviteError = '';
    try {
      inviteLink = await createInvite(me);
    } catch (err) {
      inviteError = err instanceof Error ? err.message : 'Could not create invite.';
    } finally {
      inviteBusy = false;
    }
  }
</script>

<CallScreen {chats} />
<GroupCallScreen {chats} myPub={me.pub} />
{#if shared}
  <ShareTo {chats} {shared} onPick={(pub) => void sendSharedTo(pub)} onCancel={() => (shared = null)} />
{/if}
{#if avatarFile}
  <PhotoEditor src={avatarFile} avatar onAvatar={(img) => void saveAvatar(img)} onCancel={() => (avatarFile = null)} />
{/if}

{#snippet recBar(pub: string)}
  <button type="button" class="recbar" aria-label="Recording a voice message{recName ? ` for ${recName}` : ''}. Open the chat" onclick={() => void openChat(pub)}>
    <span class="dot-rec" aria-hidden="true"></span>
    <span class="recbar-text">Recording{recName ? ` · ${recName}` : ''}</span>
    <span class="recbar-time">{fmtDur(voiceRec.seconds)}</span>
    <Icon name="mic" />
  </button>
{/snippet}

<div class="shell" class:pane-open={view !== 'list'} class:in-chat={view === 'chat'}>
  <aside class="side">
    <header class="top">
      <div class="brand"><span class="logo" aria-hidden="true"></span>cha7</div>
      <div class="status {chats.status}" aria-live="polite"><span class="dot"></span>{chats.status}</div>
      <div class="side-actions">
        {#if lock.on}
          <button type="button" class="icon-btn" aria-label="Lock now" title="Lock now" onclick={lockNow}><Icon name="lock" /></button>
        {/if}
        <!-- Wide screens only: phones have Add and Settings in the tab bar. New group is on the Add page. -->
        <button type="button" class="icon-btn wide-only" aria-label="Add contact" title="Add contact" aria-pressed={view === 'add'} onclick={() => show('add')}><Icon name="add-user" /></button>
        <button type="button" class="icon-btn wide-only" aria-label="Settings" title="Settings" aria-pressed={view === 'me'} onclick={() => show('me')}><Icon name="gear" /></button>
      </div>
    </header>

    {#if recAway}{@render recBar(recAway)}{/if}

    {#if backupDue && view !== 'me' && chats.status !== 'removed'}
      <!-- One device, no passkey backup and no (recent) backup file: a short reminder that can be put away for 30 days. -->
      <div class="note warn" class:two={pkCan} role="status">
        <span>
          {#if me.backedUpAt}
            Last backup {backupDays} days ago. Contacts added since aren't in it.
          {:else}
            No backup yet. Lose this browser, lose the account.
          {/if}
        </span>
        {#if pkCan}<button type="button" onclick={pkFromNote}>Save to passkey</button>{/if}
        <button type="button" class={pkCan ? 'ghost' : ''} onclick={() => (show('me'), (mePanel = 'backup'))}>Backup file</button>
        <button type="button" class="x" aria-label="Dismiss for 30 days" title="Dismiss for 30 days" onclick={hideBackupNote}><Icon name="close" /></button>
      </div>
    {/if}

    {#if autoAsk && !autoAskHidden && view !== 'me' && chats.status !== 'removed'}
      <!-- An automatic backup is due, and the browser asks before it lets a site write to the folder again. -->
      <div class="note warn" role="status">
        <span>An automatic backup is due.</span>
        <button type="button" onclick={allowAuto}>Allow backups to {autoAsk}</button>
        <button type="button" class="x" aria-label="Not now" title="Not now" onclick={() => (autoAskHidden = true)}><Icon name="close" /></button>
      </div>
    {/if}

    {#if oldDevices}
      <div class="note" role="status">
        <span>Restored here. If your old phone or browser is gone, forget it in Devices: until then messages are kept for it.</span>
        <button type="button" onclick={() => (show('me'), (mePanel = 'devices'))}>Devices</button>
        <button
          type="button"
          class="x"
          aria-label="Dismiss"
          onclick={() => {
            askForget = false;
            void kvDel('askForgetDevices');
          }}><Icon name="close" /></button>
      </div>
    {/if}

    {#if idle && !oldDevices && view !== 'me' && chats.status !== 'removed'}
      <!-- A device of mine that hasn't connected for 3 days or more: every message to me waits on the server for it. -->
      <div class="note two" role="status">
        {#if idleConfirm === idle.id}
          <span>Forget {chats.deviceName(idle.id)}? The next time it opens cha7, everything on it is wiped and it can't connect again.</span>
          <button type="button" class="ghost danger" onclick={() => forgetIdle(idle.id)}>Forget</button>
          <button type="button" class="ghost" onclick={() => (idleConfirm = null)}>Keep</button>
        {:else}
          <span>{chats.deviceName(idle.id)} last connected {idle.days} days ago. Messages wait on the server for it. Forget it?</span>
          <button type="button" class="ghost" onclick={() => (idleConfirm = idle.id)}>Forget</button>
          <button type="button" class="ghost" onclick={() => snoozeIdle(idle.id)}>Not now</button>
        {/if}
      </div>
    {/if}

    {#if update.ready}
      <p class="note" role="status">
        <span>A new version of cha7 is ready.</span>
        <button type="button" onclick={applyUpdate}>Reload</button>
      </p>
    {/if}

    {#if chats.status === 'removed'}
      <p class="note danger" role="alert">
        <span>Account removed, sorry.</span>
      </p>
    {:else if chats.status === 'unproven'}
      <p class="note danger" role="alert">
        <span>The server says this device was removed from your account, but couldn't prove it. Nothing was deleted here, and this device stays offline. If you didn't forget it from another device, save a backup and link or restore again.</span>
      </p>
    {/if}

    <!-- App-wide problems (wrong device clock, a message from a newer cha7):
         here too, not only inside an open chat. An open chat shows them itself. -->
    {#if chats.error && !chats.errorPeer && !chats.active}
      <div class="note warn" role="alert">
        <span><Icon name="warn" /> {chats.error}</span>
        <button type="button" class="x" aria-label="Dismiss" onclick={() => (chats.error = '')}><Icon name="close" /></button>
      </div>
    {/if}

    {#if chats.refusedNote}
      <!-- The server keeps turning this device away (a wrong clock that can't be corrected, most often):
           the app stopped trying by itself, so it costs no requests. A tap tries once. -->
      <p class="note warn" role="alert">
        <span><Icon name="warn" /> {chats.refusedNote}{chats.queued ? ` ${chats.queued} waiting to send.` : ''}</span>
        <button type="button" onclick={() => chats.poke()}>Try again</button>
      </p>
    {:else if chats.unreachable && chats.status !== 'online'}
      <!-- Online, but for minutes nothing got to the server: a network that blocks it. -->
      <p class="note warn" role="alert">
        <span><Icon name="warn" /> Can't reach the server. Try another network or VPN.{chats.queued ? ` ${chats.queued} waiting to send.` : ''}</span>
      </p>
    {:else if chats.status === 'offline' && chats.queued}
      <!-- Plain offline is the red dot at the top; this only says what waits. -->
      <p class="note" role="status">
        <span>Offline · {chats.queued} waiting to send</span>
      </p>
    {/if}

    {#if !installed && !installDismissed && (canInstall || isIOS())}
      <div class="note">
        {#if canInstall}
          <span>Install the app so your data stays safe.</span>
          <button type="button" onclick={() => promptInstall()}>Install</button>
        {:else}
          <span>
            Tap Share, then “Add to Home Screen”. The Home Screen app starts empty (iPhone keeps its data apart
            from Safari): there, paste a device link from here (Settings › Devices › Show link and QR, Copy).
          </span>
        {/if}
        <button
          type="button"
          class="x"
          aria-label="Dismiss"
          onclick={() => {
            installDismissed = true;
            void kvSet('installDismissed', true);
          }}><Icon name="close" /></button>
      </div>
    {/if}
    <div class="listcol">
      <ChatList {chats} onOpen={openChat} onOpenAt={openChatAt} onLeave={back} onFiles={(pub, files) => void handOver(pub, files)} />
    </div>
  </aside>

  <main class="pane">
  <!-- Phones show one screen at a time: the bar is here too (another chat, Add, Settings). Wide screens have it above the chat list. -->
  {#if recAway}<div class="recbar-pane">{@render recBar(recAway)}</div>{/if}
  {#if view === 'list'}
    <div class="welcome-pane">
      <span class="logo big" aria-hidden="true"></span>
      <p class="muted">Pick a chat on the left, or add a contact.</p>
      <p class="muted small"><Icon name="lock" /> End-to-end encrypted. The server only sees ciphertext.</p>
    </div>
  {:else if view === 'chat'}
    {#key chats.active}<ChatView bind:this={chatView} {chats} myPub={me.pub} onBack={back} onOpenChat={openChat} backedUpAt={me.backedUpAt} onBackup={() => (show('me'), (mePanel = 'backup'))} />{/key}
  {:else if view === 'add'}
    <!-- Add page: a contact, and below it a new group (the cards have no title of their own: the one above says it). -->
    <div class="scroll col">
      <header class="pane-head"><h1>Add contact</h1></header>
      <AddContact {chats} initial={contactLink} onAdded={openChat} onCancel={() => (view = 'list')} />
      <header class="pane-head"><h1>New group</h1></header>
      <NewGroup {chats} onCreated={openChat} onCancel={() => (view = 'list')} />
    </div>
  {:else if view === 'me'}
    <div class="scroll col">
      <header class="pane-head">
        <Avatar {chats} pub={me.pub} name={me.name} />
        <h1>{me.name}</h1>{#if me.admin}<span class="tag">admin</span>{/if}
      </header>
      <div class="seg">
        {#each meTabs as t (t.id)}
          <button type="button" aria-pressed={mePanel === t.id} onclick={() => (mePanel = t.id)}><Icon name={t.icon} /> {t.label}</button>
        {/each}
      </div>

      {#if mePanel === 'link'}
        <section class="panel">
          <h2><Icon name="link" /> My contact link</h2>
          <LinkCard
            link={myLink}
            label="My contact link"
            note="Let friends scan it with their phone camera, or send it over a channel you trust. Only members can message you."
          />
          <p class="muted small storage">
            Storage: {persisted === null ? 'checking…' : persisted ? 'persistent' : 'may be cleared by the browser — install the app and keep a backup'}
            {#if me.backedUpAt}· Last backup {new Date(me.backedUpAt).toLocaleDateString()}{/if}
          </p>
        </section>
      {:else if mePanel === 'backup'}
        <section class="panel">
          <p class="small">
            Your account exists only on this device. If this browser's data is cleared or the device is lost, a backup is the only way back. Save
            one, ideally both: a passkey in your password manager, and a file.
          </p>
        </section>
        <PasskeyBackup
          {me}
          takeFlow={() => {
            const p = pkFlow;
            pkFlow = null;
            return p;
          }}
          onState={(s) => (pk = s)}
        />
        <Backup
          {me}
          onDone={(id) => {
            me = id;
            mePanel = 'link';
          }}
        />
        <AutoBackup name={me.name} lockOn={lock.on} onResult={onAutoResult} />
      {:else if mePanel === 'devices'}
        <Devices {chats} {me} />
        <LogOut {chats} {me} onBackup={() => (mePanel = 'backup')} />
        <section class="panel">
          <h2><Icon name="user-xmark" /> Delete my account</h2>
          {#if me.admin}
            <p class="muted small">The admin account can't be deleted: nobody could invite new members after that.</p>
          {:else}
            <p class="small">
              Ends your membership, wipes your inbox on the server, and erases your account and all chats from this
              browser. Contacts can't message you any more. This can't be undone; a backup file won't bring the account back.
            </p>
            <label for="del">Type DELETE to confirm</label>
            <input id="del" bind:value={deleteText} autocomplete="off" />
            <button type="button" class="ghost danger" disabled={deleteText !== 'DELETE' || deleteBusy} onclick={doDelete}>
              {deleteBusy ? 'Deleting…' : 'Delete my account'}
            </button>
            {#if deleteError}<p class="error small">{deleteError}</p>{/if}
          {/if}
        </section>
      {:else if mePanel === 'settings'}
        {#if chats.clockNote}
          <!-- A wrong device clock: cha7 works (it signs with the server's time), but times shown here follow the server. -->
          <p class="note warn" role="status">
            <span><Icon name="warn" /> {chats.clockNote}</span>
          </p>
        {/if}
        <section class="panel">
          <h2><Icon name="contact" /> Profile photo</h2>
          <div class="myphoto">
            <Avatar {chats} pub={me.pub} name={me.name} size={72} />
            <div class="myphoto-btns">
              <button type="button" class="ghost" disabled={avatarBusy || chats.status === 'removed'} onclick={() => avatarInput?.click()}>
                {avatarBusy ? 'Saving…' : chats.hasAvatar ? 'Change photo' : 'Choose photo'}
              </button>
              {#if chats.hasAvatar}
                <button type="button" class="ghost danger" disabled={avatarBusy} onclick={() => void saveAvatar(null)}>Remove</button>
              {/if}
            </div>
          </div>
          <input bind:this={avatarInput} type="file" accept="image/*" hidden onchange={(e) => pickAvatar(e.currentTarget)} />
          {#if avatarMsg}<p class="error small" role="alert">{avatarMsg}</p>{/if}
          <p class="muted small">
            Shared only with your contacts, end-to-end encrypted, like a message; the server never sees it.
          </p>
        </section>
        <section class="panel">
          <h2><Icon name="bell" /> Notifications</h2>
          <label class="check">
            <input
              type="checkbox"
              checked={pushOn}
              disabled={pushBusy || !pushSupported()}
              onchange={async (e) => {
                const el = e.currentTarget;
                await setPushOn(el.checked);
                el.checked = pushOn;
              }}
            />
            Notify me when the app is closed
          </label>
          {#if !pushSupported()}
            <p class="muted small">
              {isIOS() && !installed ? 'On iPhone/iPad: add cha7 to the Home Screen first, then open it from there.' : "This browser can't do push here."}
            </p>
          {:else}
            <p class="muted small">
              Shows only “New message” or “Incoming call”: no name, no text. The push goes through {inShell ? "Google's (without Google on the phone: Mozilla's)" : "your browser maker's"} push service:
              it sees when you get messages or a call, never what or from whom.
            </p>
          {/if}
          {#if pushMsg}<p class="error small">{pushMsg}</p>{/if}
          {#if pushSupported()}
            <div class="pushtest">
              <button type="button" class="ghost" disabled={testBusy} onclick={runPushTest}>
                {testBusy ? 'Sending in 5 s… leave the app now' : 'Send a test notification'}
              </button>
              <p class="muted small">
                Sends “New message” to each of your devices with “Notify me when the app is closed” on, 5 seconds after
                you tap. Leave the app or switch tab right away: a device with cha7 in front shows nothing.
              </p>
              {#if testLines.length}
                <ul class="testres">
                  {#each testLines as l, i (i)}<li class:bad={l.bad}>{l.text}</li>{/each}
                </ul>
              {/if}
            </div>
          {/if}
          {#if inShell}<AlertChecks {pushOn} />{/if}
          {#if inShell ? shellPopups : notifySupported()}
            <label class="check">
              <input
                type="checkbox"
                checked={notify.enabled}
                onchange={async (e) => {
                  const el = e.currentTarget;
                  await setNotify({ ...notify, enabled: el.checked });
                  el.checked = notify.enabled; // the browser may have refused
                }}
              />
              {inShell ? 'Show who wrote or calls, while cha7 still runs in the background' : 'Pop-ups while the app is open in the background'}
            </label>
            <label class="check">
              <input
                type="checkbox"
                checked={notify.preview}
                disabled={!notify.enabled}
                onchange={(e) => setNotify({ ...notify, preview: e.currentTarget.checked })}
              />
              Show message text in notifications
            </label>
            <p class="muted small">
              {#if inShell}
                Names also show on the lock screen, if yours shows notifications. cha7 itself puts them there; no push
                service sees them. Once Android has closed cha7 it is “New message” or “Incoming call” again.
              {:else}
                Works while cha7 is open (also minimized or in a background tab). When the app is fully closed,
                nothing arrives until you open it. Text preview is off by default.
              {/if}
            </p>
            {#if notifyMsg}<p class="error small">{notifyMsg}</p>{/if}
          {:else if !inShell}
            <p class="muted small">This browser doesn't support notifications.</p>
          {/if}
        </section>
        <section class="panel">
          <h2><Icon name="eye" /> Privacy</h2>
          <label class="check">
            <input type="checkbox" checked={chats.blurPhotos} onchange={(e) => void chats.setBlurPhotos(e.currentTarget.checked)} />
            Blur photos
          </label>
          <p class="muted small">
            On: photos in chats and in "Shared in this chat" stay blurred until you tap one, so nobody sees them over
            your shoulder. Kept on this device.
          </p>
          <label class="check">
            <input type="checkbox" checked={chats.readReceipts} onchange={(e) => void chats.setReadReceipts(e.currentTarget.checked)} />
            Send read receipts
          </label>
          <p class="muted small">
            Off: contacts see your messages as delivered, never as read, and you don't see when they read yours
            either. Kept on this device.
          </p>
          <label class="check">
            <input
              type="checkbox"
              checked={chats.readReceipts && chats.groupReadReceipts}
              disabled={!chats.readReceipts}
              onchange={(e) => void chats.setGroupReadReceipts(e.currentTarget.checked)}
            />
            Read receipts in groups
          </label>
          <p class="muted small">
            Off: group members see your messages as delivered, not as read, and you don't see when they read yours.
            Saves requests on the server. Kept on this device.
          </p>
          <label class="check">
            <input type="checkbox" checked={chats.p2p.relayOnly} onchange={(e) => void chats.setP2pRelayOnly(e.currentTarget.checked)} />
            P2P chat and calls: relay only
          </label>
          <p class="muted small">
            On: P2P chats and calls always go through a relay, so contacts never see your IP address. A
            little slower, and none starts while the relay is unavailable. Turning it on ends an open P2P chat or
            call. Kept on this device.
          </p>
          <label class="check">
            <input type="checkbox" checked={chats.hidePreviews} onchange={(e) => void chats.setHidePreviews(e.currentTarget.checked)} />
            Hide message previews in the chat list
          </label>
          <p class="muted small">
            On: the chat list shows names, “New message” and unread counts only: no text, no “Photo”, no file names.
            Kept on this device.
          </p>
          <label class="check">
            <input type="checkbox" checked={hideSwitcher} onchange={(e) => void chats.setHideSwitcher(e.currentTarget.checked)} />
            Hide cha7 in the app switcher
          </label>
          <p class="muted small">
            On: while cha7 is in the background, a plain cover with the logo hides your chats, so the picture in the
            app switcher shows nothing of them. On by itself while the app lock is on, until you choose here. An iPhone
            may take its picture before the cover is up. Kept on this device.
          </p>
          <h3 class="sub"><Icon name="timer" /> Disappearing messages</h3>
          <p class="small">New chats start with this timer:</p>
          <div class="choices" role="radiogroup" aria-label="Timer for new chats">
            {#each TTL_CHOICES as o (o.ttl)}
              <label class="check">
                <input type="radio" name="defttl" checked={chats.defaultTtl === o.ttl} onchange={() => void chats.setDefaultTtl(o.ttl)} />
                {o.label}
              </label>
            {/each}
          </div>
          <p class="muted small">
            For chats that start from now on: a contact you add or accept, someone who joins with your invite, a group
            you make. The other side sees the usual notice and can change it. Chats you already have keep their timer.
            Kept on this device.
          </p>
          <LockSettings {me} {chats} />
        </section>
        <section class="panel">
          <h2><Icon name="image" /> Photos, videos, audio and files</h2>
          <p class="small">Download received files by themselves:</p>
          {#each AUTO_DL as o (o.v)}
            <label class="check">
              <input
                type="radio"
                name="autodl"
                checked={chats.autoDownload === o.v}
                onchange={() => void chats.setAutoDownload(o.v)} />
              {o.label}
            </label>
          {/each}
          <p class="muted small">
            Files that wait show their size; tap to load them. Useful on mobile data: browsers on iPhone can't tell
            Wi-Fi from mobile data, so this is a choice, not automatic. A waiting file stays on the server for up
            to {keepDays} {keepDays === 1 ? 'day' : 'days'} and uses your inbox's space ({inboxMB} MB in all, {contactMB} MB per contact; when it's full, contacts
            can't send you files). After that it's gone.
          </p>
          <p class="small">Remove local copies of photos, videos, audio and files older than:</p>
          <div class="choices" role="radiogroup" aria-label="Remove local copies older than">
            {#each AUTO_CLEAN_DAYS as o (o.days)}
              <label class="check">
                <input
                  type="radio"
                  name="autoclean"
                  checked={(cleanAsk ?? chats.autoClean) === o.days}
                  disabled={cleanBusy}
                  onchange={() => void pickAutoClean(o.days)} />
                {o.label}
              </label>
            {/each}
          </div>
          {#if cleanAsk}
            <p class="small">
              Remove every photo, video, audio and file older than {cleanAsk} days from this device now, and keep doing so?
              This can't be undone here.
            </p>
            <div class="row-actions">
              <button type="button" class="ghost danger" disabled={cleanBusy} onclick={confirmAutoClean}>{cleanBusy ? 'Removing…' : 'Yes, remove'}</button>
              <button type="button" class="ghost" disabled={cleanBusy} onclick={() => (cleanAsk = null)}>Keep</button>
            </div>
          {/if}
          {#if cleanMsg}<p class="error small" role="alert">{cleanMsg}</p>{/if}
          <p class="muted small">
            Like Clean up in a chat's media, for all chats except Notes, by itself: the messages stay and say “Removed from this
            device”. View once messages, files still being sent and starred messages keep theirs. Only this device:
            nothing is deleted for anyone else.
          </p>
          <h3 class="sub"><Icon name="storage" /> Storage</h3>
          {#if storage}
            {#if storage.usage !== undefined}
              <p class="small">
                cha7 on this device: {fmtSize(storage.usage)}{#if storage.quota} of {fmtSize(storage.quota)} the browser allows{/if}
              </p>
            {/if}
            <p class="small">
              Photos, videos, audio and files: {fmtSize(storage.bytes)} in {storage.files === 1 ? '1 file' : `${storage.files.toLocaleString()} files`}
            </p>
            {#if storage.top.length}
              <p class="muted small">Chats that use the most. Tap one to clean up its photos, videos, audio or files.</p>
              <ul class="usage">
                {#each storage.top as t (t.pub)}
                  <li>
                    <button type="button" class="ghost" onclick={() => openCleanUp(t.pub)}>
                      <span class="uname">{t.name}</span>
                      <span class="usize">{fmtSize(t.bytes)}</span>
                    </button>
                  </li>
                {/each}
              </ul>
            {/if}
            <button type="button" class="link" disabled={storageBusy} onclick={loadStorage}>{storageBusy ? 'Reading…' : 'Refresh'}</button>
          {:else}
            <p class="muted small">How much room cha7 takes on this device, and which chats hold the most photos, videos, audio and files.</p>
            <button type="button" class="ghost" disabled={storageBusy} onclick={loadStorage}>{storageBusy ? 'Reading…' : 'Show storage'}</button>
          {/if}
          {#if storageMsg}<p class="error small" role="alert">{storageMsg}</p>{/if}
        </section>
        <section class="panel">
          <h2><Icon name="theme" /> Theme</h2>
          <div class="seg">
            {#each THEMES as t (t.id)}
              <button type="button" aria-pressed={theme === t.id} onclick={() => pickTheme(t.id)}>{t.label}</button>
            {/each}
          </div>
          <p class="muted small">Minimal is plain black and gray with square corners. Kept on this device.</p>
        </section>
        <section class="panel">
          <h2><Icon name="text-size" /> Text size</h2>
          <!-- Each choice is written at the size it gives, whatever size is on now. -->
          <div class="seg sizes">
            {#each TEXT_SIZES as t (t.id)}
              <button type="button" class="sz-{t.id}" aria-pressed={textSize === t.id} onclick={() => pickTextSize(t.id)}>{t.label}</button>
            {/each}
          </div>
          <p class="muted small">The size of text in the whole app. Kept on this device.</p>
        </section>
      {:else if mePanel === 'invite'}
        <section class="panel">
          <h2><Icon name="add-user" /> Invite someone</h2>
          <p class="small">
            One link does it all: it creates their account and connects you two. Each link works once and expires
            in 7 days. Send it privately to one person.{#if !me.admin} You can have 3 open invites, 5 a day; the admin
            sees who invited whom.{/if}
          </p>
          {#if inviteLink}
            <LinkCard
              link={inviteLink.link}
              label="Invite link"
              note={`Expires ${new Date(inviteLink.exp).toLocaleString()}. It is not stored anywhere else: copy it now.`}
            />
          {/if}
          <button type="button" onclick={newInvite} disabled={inviteBusy}>
            {inviteBusy ? 'Creating…' : inviteLink ? 'Create another' : 'Create invite link'}
          </button>
          {#if inviteError}<p class="error">{inviteError}</p>{/if}
        </section>
      {:else if mePanel === 'admin' && me.admin}
        <!-- Overview (usage, what needs setting up), People (members, invites), Settings, Federation. -->
        <div class="seg admintabs" role="group" aria-label="Admin">
          {#each adminTabs as t (t.id)}
            <button type="button" aria-pressed={adminTab === t.id} onclick={() => (adminTab = t.id)}
              ><Icon name={t.icon} /> {t.label}</button>
          {/each}
        </div>
        {#if adminTab === 'overview'}
        <Usage {me} nameOf={memberName} />
        {#if relaySet === false}
          <!-- No TURN key on this server (the Deploy button can't make one): say what that means and where the how-to is. -->
          <section class="panel">
            <h2>Call relay: not set up</h2>
            <p class="muted small">
              Calls and P2P chats only connect when the two devices can reach each other directly, which often fails on mobile
              data or strict Wi-Fi, and "Relay only" can't be used. Cloudflare's relay is free up to 1,000 GB a month and needs no
              card. <a href="https://github.com/t0ma5/cha7/blob/main/DOCS.md#turn-relay" target="_blank" rel="noopener noreferrer">How to set it up</a> (about 5 minutes).
            </p>
          </section>
        {/if}
        {:else if adminTab === 'federation'}
        <Federation {me} />
        {:else if adminTab === 'settings'}
        <section class="panel">
          <h2>Server settings</h2>
          {#if cfg}
            <form
              class="cfg"
              onsubmit={(e) => {
                e.preventDefault();
                void loadCfg($state.snapshot(cfg) as ServerConfig);
              }}>
              {#snippet group(g: CfgGroup, c: ServerConfig)}
                <fieldset class="group">
                  <legend>{g.title}</legend>
                  {#each g.fields as f (f.key)}
                    {#if 'bool' in f}
                      <label class="check">
                        <input type="checkbox" bind:checked={c[f.key]} />
                        {f.label}
                      </label>
                      {@render changed(f.key, c)}
                    {:else}
                      <label class="field">
                        <span class="fl">{f.label}</span>
                        <span class="inrow">
                          <input
                            class={widthOf(f.key)}
                            type="number"
                            inputmode="numeric"
                            min={CONFIG_RANGES[f.key][0]}
                            max={CONFIG_RANGES[f.key][1]}
                            title={`${CONFIG_RANGES[f.key][0].toLocaleString()} to ${CONFIG_RANGES[f.key][1].toLocaleString()}`}
                            bind:value={c[f.key]} />
                          {#if f.unit}<span class="unit">{f.unit}</span>{/if}
                        </span>
                        {#if f.hint}<span class="muted small">{f.hint}</span>{/if}
                      </label>
                      {@render changed(f.key, c)}
                    {/if}
                  {/each}
                </fieldset>
              {/snippet}
              <!-- Only a setting that differs from the default says so, with its default and a reset (the range is on the field's tooltip). -->
              {#snippet changed(k: Field['key'], c: ServerConfig)}
                {#if cfgDefaults && c[k] !== cfgDefaults[k]}
                  {@const d = cfgDefaults[k]}
                  <span class="changed small">
                    Changed · default {typeof d === 'boolean' ? (d ? 'on' : 'off') : d.toLocaleString()}
                    <button type="button" class="link" onclick={() => ((c[k] as unknown) = d)}>Reset</button>
                  </span>
                {/if}
              {/snippet}
              {#each cfgCommon as g (g.title)}{@render group(g, cfg)}{/each}
              <details class="advanced">
                <summary>Advanced: free-plan safety and limits{advChanged ? ` · ${advChanged} changed` : ''}</summary>
                <p class="muted small">Limits that keep this server inside Cloudflare's Free plan and stop one member from flooding others. The defaults suit a small server.</p>
                {#each cfgAdvanced as g (g.title)}{@render group(g, cfg)}{/each}
              </details>
              <div class="row-actions">
                <button type="submit" disabled={cfgBusy}>{cfgBusy ? 'Saving…' : 'Save settings'}</button>
                {#if cfgDefaults}
                  {#if confirmCfgReset}
                    <span class="muted small">Put every setting back to its default?</span>
                    <button type="button" class="ghost danger" disabled={cfgBusy} onclick={() => void loadCfg($state.snapshot(cfgDefaults) as ServerConfig)}>Yes, reset</button>
                    <button type="button" class="ghost" onclick={() => (confirmCfgReset = false)}>Keep</button>
                  {:else}
                    <button type="button" class="link" disabled={cfgBusy} onclick={() => (confirmCfgReset = true)}>Reset to defaults</button>
                  {/if}
                {/if}
              </div>
            </form>
          {:else if !cfgMsg}
            <p class="muted small">Loading…</p>
          {/if}
          {#if cfgMsg}<p class="small" class:error={!cfgMsg.startsWith('Saved')}>{cfgMsg}</p>{/if}
        </section>
        {:else}
        <section class="panel">
          <h2>Members {members ? `(${members.length})` : ''}</h2>
          <p class="muted small">
            The server only knows keys, not names. Names come from your contacts, or from Rename: those stay on this
            device and in your backups.
          </p>
          {#if members}
            <ul class="members">
              {#each members as m (m.pub)}
                <li>
                  <div class="minfo">
                  {#if renaming === m.pub}
                    <form class="rename" onsubmit={(e) => saveLabel(e, m.pub)}>
                      <!-- svelte-ignore a11y_autofocus -->
                      <input
                        bind:value={renameText}
                        maxlength="64"
                        placeholder={shortKey(m.pub)}
                        aria-label="Name for this member"
                        autofocus
                        onkeydown={(e) => e.key === 'Escape' && (renaming = null)}
                      />
                      <button type="submit" class="ghost">Save</button>
                      <button type="button" class="ghost" onclick={() => (renaming = null)}>Cancel</button>
                    </form>
                  {:else}
                    <span class="mname">{memberName(m.pub)}{#if m.admin}&nbsp;<span class="tag">admin</span>{/if}</span>
                  {/if}
                  <span class="muted small mmeta">
                    {#if memberName(m.pub) !== shortKey(m.pub)}<code>{shortKey(m.pub)}</code>{' · '}{/if}joined {new Date(m.joined).toLocaleDateString()}{#if m.invitedBy}{' · '}invited by {memberName(m.invitedBy)}{/if}
                  </span>
                  </div>
                  <div class="mbtns">
                  {#if m.pub !== me.pub && renaming !== m.pub}
                    <button type="button" class="ghost" onclick={() => startRename(m.pub)}>Rename</button>
                  {/if}
                  {#if !m.admin}
                    {#if confirmRemove === m.pub}
                      <button type="button" class="ghost danger" onclick={() => doRemove(m.pub)}>Yes, remove</button>
                      <button type="button" class="ghost" onclick={() => (confirmRemove = null)}>Keep</button>
                    {:else}
                      <button type="button" class="ghost danger" onclick={() => (confirmRemove = m.pub)}>Remove</button>
                    {/if}
                  {/if}
                  </div>
                </li>
              {/each}
            </ul>
            <p class="muted small">Removing wipes their server inbox and stops their messages within about 2 minutes. It can't be undone; they'd need a new invite and a new account.</p>
          {/if}
          <button type="button" class="ghost" onclick={loadMembers}>Refresh</button>
          {#if membersError}<p class="error small">{membersError}</p>{/if}
        </section>
        <section class="panel">
          <h2>Pending invites {invites ? `(${invites.length})` : ''}</h2>
          <p class="muted small">Invite links not used yet. Deleting one makes its link stop working at once.</p>
          {#if invites?.length}
            <ul class="members">
              {#each invites as inv (inv.id)}
                <li>
                  <div class="minfo">
                    <span class="mname">by {inv.by ? memberName(inv.by) : 'the admin'}</span>
                    <span class="muted small mmeta">
                      made {new Date(inv.created).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}{' · '}expires {new Date(inv.exp).toLocaleDateString()}
                    </span>
                  </div>
                  <div class="mbtns">
                    {#if confirmUninvite === inv.id}
                      <button type="button" class="ghost danger" onclick={() => doUninvite(inv.id)}>Yes, delete</button>
                      <button type="button" class="ghost" onclick={() => (confirmUninvite = null)}>Keep</button>
                    {:else}
                      <button type="button" class="ghost danger" onclick={() => (confirmUninvite = inv.id)}>Delete</button>
                    {/if}
                  </div>
                </li>
              {/each}
            </ul>
          {:else if invites}
            <p class="muted small">No pending invites.</p>
          {:else if !invitesError}
            <p class="muted small">Loading…</p>
          {/if}
          <button type="button" class="ghost" onclick={loadInvites}>Refresh</button>
          {#if invitesError}<p class="error small">{invitesError}</p>{/if}
        </section>
        {/if}
      {/if}
    </div>
  {/if}
  </main>

  <nav class="tabbar" aria-label="Main">
    <!-- Icons only: the names are for screen readers and long presses. -->
    <button type="button" aria-label="Chats" title="Chats" aria-pressed={view === 'list'} onclick={() => show('list')}>
      <span class="ti"><Icon name="chats" />{#if chats.unreadTotal}<span class="count">{chats.unreadTotal}</span>{/if}</span>
    </button>
    <button type="button" aria-label="Add" title="Add" aria-pressed={view === 'add'} onclick={() => show('add')}><span class="ti"><Icon name="add-user" /></span></button>
    <button type="button" aria-label="Settings" title="Settings" aria-pressed={view === 'me'} onclick={() => show('me')}><span class="ti"><Icon name="gear" /></span></button>
  </nav>
</div>

<style>
  .shell {
    height: 100%;
    display: flex;
    flex-direction: column;
    /* --callbar: room for the bar of a running call (see CallScreen). */
    padding-top: calc(env(safe-area-inset-top) + var(--callbar, 0px));
  }
  .side,
  .pane {
    min-height: 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
    /* Side padding, also read by the chat log (its scrollbar goes to the edge). */
    --pane-x: 12px;
    padding: 10px var(--pane-x);
  }
  .side {
    flex: 1;
  }
  .pane {
    display: none;
  }
  /* Phone: one screen at a time, tab bar at the bottom (hidden inside a chat). */
  .shell.pane-open .side {
    display: none;
  }
  .shell.pane-open .pane {
    display: flex;
    flex: 1;
  }
  .shell.in-chat .pane {
    padding-bottom: max(10px, env(safe-area-inset-bottom));
  }
  .shell.in-chat .tabbar {
    display: none;
  }
  .tabbar {
    display: flex;
    border-top: 1px solid var(--border);
    background: var(--panel);
    padding: 2px 8px max(2px, env(safe-area-inset-bottom));
  }
  .tabbar button {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    background: none;
    color: var(--muted);
    /* Same height as when the names were under the icons (50 px). */
    padding: 4px 0;
  }
  .tabbar button[aria-pressed='true'] {
    color: var(--text);
  }
  .ti {
    position: relative;
    display: grid;
    place-items: center;
    width: 72px;
    height: 42px;
    border-radius: 12px;
    font-size: 1.3rem;
    transition: background-color 0.15s ease;
  }
  .tabbar button[aria-pressed='true'] .ti {
    background: var(--panel-2);
    color: var(--green);
  }
  .ti .count {
    position: absolute;
    top: 0;
    right: 8px;
  }

  /* A voice message is being recorded for a chat that is not on screen: tap to open it. */
  .recbar {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-height: 44px;
    padding: 6px 12px;
    border-radius: var(--radius-ctl);
    border: 1px solid color-mix(in srgb, var(--danger) 55%, transparent);
    background: color-mix(in srgb, var(--danger) 12%, var(--panel));
    color: var(--danger);
    font-size: 0.85rem;
    font-weight: 600;
    text-align: left;
  }
  .recbar-text {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .recbar-time {
    font-variant-numeric: tabular-nums;
  }
  .recbar-pane {
    display: flex;
    flex: none;
  }
  .dot-rec {
    flex: none;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--danger);
    animation: recblink 1s infinite;
  }
  @keyframes recblink {
    50% {
      opacity: 0.2;
    }
  }

  /* Wide screens: chat list on the left, the open chat (or Add / Me) on the right. */
  @media (min-width: 880px) {
    .recbar-pane {
      display: none;
    }
    .shell {
      display: grid;
      grid-template-columns: minmax(300px, 360px) 1fr;
      grid-template-rows: minmax(0, 1fr);
      padding-top: 0;
    }
    .side,
    .shell.pane-open .side {
      display: flex;
      border-right: 1px solid var(--border);
      background: var(--panel);
      padding: 14px 12px;
    }
    .side :global(.filter) {
      background: var(--bg);
    }
    .pane,
    .shell.pane-open .pane {
      display: flex;
      --pane-x: 24px;
      padding: 14px var(--pane-x) 16px;
    }
    .shell:not(.in-chat) .pane > :global(*) {
      width: 100%;
      max-width: 680px;
      margin-inline: auto;
    }
    .tabbar {
      display: none;
    }
    /* No "back" inside the chat: the list is right there. */
    .pane :global(.chat > header:not(.selhead) > .icon-btn:first-child) {
      display: none;
    }
  }
  /* Phones: Add and Settings are in the tab bar;
     "Lock now" stays up here. (After the base .side-actions rule would win
     over it, so the hiding is per button.) */
  @media (max-width: 879px) {
    .side-actions .wide-only {
      display: none;
    }
  }

  header,
  .pane-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .top {
    min-height: 40px;
  }
  .side-actions {
    display: flex;
    gap: 2px;
  }
  .pane-head {
    padding: 4px 0 2px;
  }
  /* Settings > General: my profile photo and its buttons. */
  .myphoto {
    display: flex;
    align-items: center;
    gap: 14px;
  }
  .myphoto-btns {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .pane-head h1 {
    font-size: 1.5rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* Settings and the other full pages: the page scrolls. */
  .scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
  }
  /* The chat list column: the search and tabs on top, only the chats scroll below them (ChatList's .lists). */
  .listcol {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  /* Text size choices at their real size: message text is 1rem = 16px x the scale (app.css: 0.9, 1, 1.15), in px so the current choice doesn't change them. */
  .sizes button {
    align-items: center;
  }
  .sizes .sz-small {
    font-size: 14.4px;
  }
  .sizes .sz-normal {
    font-size: 16px;
  }
  .sizes .sz-large {
    font-size: 18.4px;
  }
  .col {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 750;
    font-size: 1.2rem;
    letter-spacing: -0.03em;
    margin-right: auto;
  }
  .cfg {
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .group {
    margin: 0;
    padding: 12px 14px 14px;
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .group legend {
    padding: 0 6px;
    font-size: 0.72rem;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--muted);
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  /* A setting that differs from the default: said under it, with a reset. */
  .changed {
    margin-top: -10px;
    color: var(--accent-text);
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .changed .link {
    padding: 0;
    font: inherit;
    line-height: inherit;
    text-decoration: underline;
  }
  /* Advanced settings: folded under one line until opened. */
  .advanced {
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .advanced[open] > summary {
    margin-bottom: 12px;
  }
  .advanced > summary {
    cursor: pointer;
    font-weight: 600;
    font-size: 0.92rem;
    padding: 10px 2px;
  }
  .advanced > p,
  .advanced > fieldset {
    margin-bottom: 18px;
  }
  .fl {
    color: var(--text);
    font-size: 0.9rem;
    font-weight: 500;
  }
  .inrow {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .field input {
    padding-block: 11px;
    font-variant-numeric: tabular-nums;
  }
  .unit {
    color: var(--muted);
    font-size: 0.85rem;
  }
  /* Number fields as wide as their largest value (digits + padding + spinner). */
  .field input.w1 { width: calc(1ch + 52px); }
  .field input.w2 { width: calc(2ch + 52px); }
  .field input.w3 { width: calc(3ch + 52px); }
  .field input.w4 { width: calc(4ch + 52px); }
  .field input.w5 { width: calc(5ch + 52px); }
  .field input.w6 { width: calc(6ch + 52px); }
  .field input.w7 { width: calc(7ch + 52px); }
  .row-actions {
    display: flex;
    align-items: center;
    gap: 16px;
    flex-wrap: wrap;
  }
  .storage {
    align-self: stretch;
    text-align: center;
  }
  .welcome-pane {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    text-align: center;
  }
  .welcome-pane p {
    margin: 0;
  }
  .count {
    background: var(--unread, var(--attn));
    color: var(--unread-ink, var(--attn-ink));
    border-radius: 999px;
    font-size: 0.68rem;
    font-weight: 700;
    line-height: 1.4;
    padding: 0 5px;
    min-width: 18px;
    text-align: center;
  }
  .status {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--muted);
    font-size: 0.8rem;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--muted);
  }
  .status.online .dot {
    background: var(--ok);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok) 25%, transparent);
  }
  .status.offline .dot {
    background: var(--danger);
  }
  /* A section inside a card: a line above its title (the same as the App lock section's). */
  h3.sub {
    font-size: 0.95rem;
    margin: 10px 0 0;
    padding-top: 12px;
    border-top: 1px solid var(--border);
  }
  /* Storage: one row per chat, name left, size right. */
  .usage {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .usage button {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 12px;
    text-align: left;
  }
  .uname {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .usize {
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
  }
  .pushtest {
    display: flex;
    flex-direction: column;
    gap: 6px;
    align-items: flex-start;
  }
  .testres {
    margin: 0;
    padding-left: 18px;
    font-size: 0.85rem;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .testres .bad {
    color: var(--danger);
  }
  .members {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0;
  }
  .members li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 8px 0;
  }
  .members li + li {
    border-top: 1px solid var(--border);
  }
  .mbtns {
    display: flex;
    gap: 6px;
    margin-left: auto;
  }
  .minfo {
    flex: 1 1 200px;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .rename {
    display: flex;
    gap: 8px;
  }
  .rename input {
    flex: 1;
    min-width: 0;
  }
  .mmeta code {
    font-size: 0.95em;
  }
  .mname {
    min-width: 0;
    white-space: nowrap;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .danger {
    color: var(--danger) !important;
  }
</style>
