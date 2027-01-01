<script lang="ts">
  // The round picture of a chat or a person: their profile photo if this
  // device holds one (an accepted contact's, or my own), else a coloured
  // circle with their initial (a group: its icon). Decoration only: the name
  // always stands next to it.
  import type { Chats } from '../lib/chats.svelte.ts';
  import type { IconName } from '../lib/icons.ts';
  import Icon from './Icon.svelte';

  let {
    chats,
    pub,
    name,
    size = 44,
    icon,
    photo = true,
    blocked = false,
  }: {
    chats: Chats;
    /** The person's account key (or a group's id: the colour comes from it). */
    pub: string;
    /** The name whose first letter stands in for a photo. */
    name: string;
    /** Side in px: 28 (lists inside a chat), 32 (the chat's header), 44 (the chat list) or 72 (a profile). */
    size?: 28 | 32 | 44 | 72;
    /** Shown instead of the initial (a group chat). */
    icon?: IconName;
    /** false: never the photo (a group, my notes chat). */
    photo?: boolean;
    blocked?: boolean;
  } = $props();

  const url = $derived(photo && !icon && !blocked ? chats.avatarUrl(pub) : null);
</script>

<span class="avatar s{size} t{chats.tint(pub)}" class:blocked class:pic={!!url} aria-hidden="true">
  {#if url}
    <img src={url} alt="" draggable="false" />
  {:else if icon}
    <Icon name={icon} />
  {:else}
    {[...name][0]?.toUpperCase() ?? '?'}
  {/if}
</span>

<style>
  .avatar {
    width: 44px;
    height: 44px;
    border-radius: 50%;
    background: var(--panel-2);
    color: var(--text);
    font-size: 1.05rem;
    display: grid;
    place-items: center;
    font-weight: 700;
    flex-shrink: 0;
    overflow: hidden;
    user-select: none;
    -webkit-user-select: none;
  }
  .s28 {
    width: 28px;
    height: 28px;
    font-size: 0.75rem;
  }
  .s32 {
    width: 32px;
    height: 32px;
    font-size: 0.85rem;
  }
  .s72 {
    width: 72px;
    height: 72px;
    font-size: 1.7rem;
  }
  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  /* The logo's four colours, then four more, solid, letter in a readable ink. */
  .t0 {
    background: var(--av0, var(--blue));
    color: #0b0d12;
  }
  .t1 {
    background: var(--av1, var(--red));
    color: var(--av-ink, #fff);
  }
  .t2 {
    background: var(--av2, var(--green));
    color: #0b0d12;
  }
  .t3 {
    background: var(--av3, var(--yellow));
    color: #0b0d12;
  }
  .t4 {
    background: var(--av4, #f08c3c);
    color: #0b0d12;
  }
  .t5 {
    background: var(--av5, #a98bf0);
    color: #0b0d12;
  }
  .t6 {
    background: var(--av6, #9bc53d);
    color: #0b0d12;
  }
  .t7 {
    background: var(--av7, #2f8f86);
    color: var(--av-ink, #fff);
  }
  .avatar.pic {
    background: var(--panel-2);
  }
  .avatar.blocked {
    background: var(--panel-2);
    color: var(--danger);
  }
</style>
