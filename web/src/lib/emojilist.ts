// The reaction picker's list: common emoji by group, a plain list. Any other
// emoji can be typed into the picker's field. Loaded only when the picker
// opens (a dynamic import in components/EmojiPick.svelte).
// Each is one emoji in its one spelling (shared/src/emoji.ts); scripts/emoji-test.ts checks that.

export interface EmojiGroup {
  name: string;
  list: string[];
}

/** One string per group, cut at the spaces: easy to read and to change. */
const g = (name: string, list: string): EmojiGroup => ({ name, list: list.split(/\s+/).filter(Boolean) });

export const EMOJI_GROUPS: EmojiGroup[] = [
  g(
    'Smileys',
    `😀 😃 😄 😁 😆 😅 🤣 😂 🙂 🙃 🫠 😉 😊 😇 🥰 😍 🤩 😘 😚 🥲 😋 😛 😜 🤪 😝 🤑 🤗 🤭 🫢 🫣 🤫 🤔 🫡 🤐 🤨 😐 😑 😶 🫥 😏 😒 🙄 😬 🤥 🫨
     😌 😔 😪 🤤 😴 😷 🤒 🤕 🤢 🤮 🤧 🥵 🥶 🥴 😵 🤯 🤠 🥳 🥸 😎 🤓 🧐 😕 🫤 😟 🙁 😮 😲 😳 🥺 🥹 😨 😰 😥 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱
     😤 😡 🤬 😈 💀 💩 🤡 👻 👽 🤖 😺 😹 😻 🙀 😿 🙈 🙉 🙊`,
  ),
  g('Hearts', `❤️ 🧡 💛 💚 💙 🩵 💜 🤎 🖤 🩶 🤍 🩷 💔 ❤️‍🔥 ❤️‍🩹 💕 💞 💓 💗 💖 💘 💝 💌 💋 💯 💢 💥 💫 💦 💨 💤`),
  g(
    'Hands and people',
    `👍 👎 👌 🤌 🤏 ✌️ 🤞 🫰 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ 🫵 👋 🤚 ✋ 🖖 👏 🙌 🫶 👐 🤲 🤝 🙏 ✍️ 💅 🤳 💪 ✊ 👊 🖕
     👀 👂 👃 🧠 👅 👄 👶 🧒 🧑 👨 👩 🧓 🙅 🙆 💁 🙋 🙇 🤦 🤷 👮 🕵️ 👷 🤴 👸 🧑‍🚀 🧑‍💻 🧑‍🍳 🧑‍🎓 🎅 🦸 🧙 🧟 💃 🕺 🚶 🏃 👫 👭 👬 💏 💑 👪 👣`,
  ),
  g(
    'Animals and nature',
    `🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🐔 🐧 🐦 🐤 🦆 🦅 🦉 🦇 🐺 🐴 🦄 🐝 🐛 🦋 🐌 🐞 🐜 🕷️ 🐢 🐍 🦖 🐙 🦀 🐠 🐟 🐬 🐳 🦈 🐊 🐘 🦒 🐄 🐖 🐑 🐕 🐈 🐈‍⬛ 🐓 🕊️ 🐇 🐿️ 🦔 🐾 🐉
     🌵 🎄 🌲 🌳 🌴 🌱 🌿 🍀 🍃 🍂 🍁 🍄 🌾 💐 🌷 🌹 🥀 🌺 🌸 🌼 🌻 🌞 🌝 🌚 🌙 ⭐ 🌟 ✨ ⚡ 🔥 🌈 ☀️ ⛅ ☁️ 🌧️ ⛈️ ❄️ ⛄ 💧 🌊`,
  ),
  g(
    'Food and drink',
    `🍏 🍎 🍐 🍊 🍋 🍌 🍉 🍇 🍓 🫐 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🍆 🥑 🥦 🥒 🌶️ 🌽 🥕 🧄 🧅 🥔 🥐 🍞 🥖 🥨 🧀 🥚 🍳 🥞 🥓 🥩 🍗 🌭 🍔 🍟 🍕
     🥪 🌮 🌯 🥗 🍝 🍜 🍲 🍛 🍣 🍱 🥟 🍤 🍙 🍚 🍦 🧁 🍰 🎂 🍭 🍬 🍫 🍿 🍩 🍪 🥜 🍯 🥛 ☕ 🍵 🧃 🥤 🧋 🍺 🍻 🥂 🍷 🥃 🍸 🍹 🍾 🧊 🍴`,
  ),
  g(
    'Activities',
    `⚽ 🏀 🏈 ⚾ 🎾 🏐 🏉 🎱 🏓 🏸 🏒 ⛳ 🏹 🎣 🥊 🥋 🛹 ⛸️ 🎿 🏂 🏋️ 🤸 🧘 🏄 🏊 🚣 🧗 🚵 🚴 🏆 🥇 🥈 🥉 🏅
     🎫 🎪 🎭 🎨 🎬 🎤 🎧 🎹 🥁 🎷 🎺 🎸 🎻 🎲 ♟️ 🎯 🎳 🎮 🧩 🎉 🎊 🎈 🎁 🎀 🎃 🎆 🎇`,
  ),
  g(
    'Travel and places',
    `🚗 🚕 🚌 🏎️ 🚓 🚑 🚒 🚚 🚜 🛴 🚲 🛵 🏍️ 🚨 🚃 🚄 🚂 🚇 ✈️ 🛫 🛬 🚀 🛸 🚁 ⛵ 🚤 🚢 ⚓ ⛽ 🚧 🚦 🗺️ 🗽 🗼 🏰
     🎡 🎢 ⛱️ 🏖️ 🏝️ 🏜️ 🌋 ⛰️ 🏔️ 🏕️ ⛺ 🏠 🏡 🏢 🏥 🏦 🏨 🏫 ⛪ 🕌 🌃 🏙️ 🌄 🌅 🌇 🌉 🌌 🌠 🌍 🌎 🌏 🧭`,
  ),
  g(
    'Objects',
    `⌚ 📱 💻 ⌨️ 🖥️ 🖨️ 💾 📷 📹 🎥 📞 📺 📻 ⏰ ⏳ 📡 🔋 🔌 💡 🔦 🕯️ 💸 💵 💰 💳 💎 ⚖️ 🔧 🔨 🛠️ ⚙️ 🧲 💣 🔪 🛡️
     🔮 🔭 🔬 🩹 💊 💉 🧬 🌡️ 🧹 🧻 🚽 🚿 🛁 🧼 🔑 🚪 🛏️ 🧸 🛒 🎒 👓 🕶️ 👕 👖 👗 👟 👠 👑 🎩 💍 💄 ☂️
     ✉️ 📧 📦 📄 📊 📈 📉 📅 🗑️ 📁 📰 📚 📖 🔖 🔗 📎 📌 📍 ✂️ ✏️ 📝 🔍 🔒 🔓`,
  ),
  g(
    'Symbols',
    `✅ ☑️ ✔️ ❌ ➕ ➖ ❓ ❗ ‼️ ⁉️ ⚠️ 🚫 ⛔ 🔞 ♻️ 🆗 🆒 🆕 🆘 🔝 🔜 ⬆️ ⬇️ ⬅️ ➡️ ↗️ ↘️ ↙️ ↖️ 🔄 ▶️ ⏸️ ⏹️ ⏩ ⏪ 🔊 🔇 🔔 🔕 📣 💬 💭
     ♾️ 💲 ©️ ®️ ™️ 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪ 🟥 🟩 🟦 ⬛ ⬜ 🔶 🔷 🔺 🔻 ♠️ ♣️ ♥️ ♦️ 🎵 🎶 ☮️ ☯️
     0️⃣ 1️⃣ 2️⃣ 3️⃣ 4️⃣ 5️⃣ 6️⃣ 7️⃣ 8️⃣ 9️⃣ 🔟 #️⃣ 🏁 🚩 🏳️ 🏳️‍🌈 🏳️‍⚧️ 🏴‍☠️`,
  ),
];
