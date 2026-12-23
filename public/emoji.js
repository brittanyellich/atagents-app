// A small emoji picker: a button that opens a searchable grid. The list is
// ours, so nothing is fetched and the characters come from the reader's fonts.

const COLUMNS = 8;

// Each line is a group; each entry is an emoji, its name, then search words
// after a slash.
const LIST = `
👍 thumbs up/yes agree ok approve|👎 thumbs down/no disagree|👌 OK hand/okay fine|🙏 folded hands/thanks please|👏 clapping hands/applause bravo|🙌 raised hands/hooray celebrate|👋 waving hand/hello hi bye|🤝 handshake/deal agree|💪 flexed arm/strong|✌️ victory hand/peace|🤞 crossed fingers/luck hope|👀 eyes/looking seen|🫡 saluting face/yes noted|🤷 person shrugging/dunno|🤦 person facepalming|👉 pointing right|👈 pointing left|👆 pointing up|👇 pointing down|🫶 heart hands/love
😀 grinning face/happy smile|😄 smiling face/happy|😁 beaming face/happy grin|😂 face with tears of joy/laugh lol|🤣 rolling on the floor laughing/lol rofl|🙂 slightly smiling face|😉 winking face|😊 smiling face with rosy cheeks/happy blush|😍 smiling face with heart eyes/love|🥰 smiling face with hearts/love|😘 face blowing a kiss|😎 smiling face with sunglasses/cool|🤩 star-struck/wow amazing|🥳 partying face/party celebrate|🤔 thinking face/hmm|🧐 face with monocle/inspect|😐 neutral face|😬 grimacing face/awkward|🙄 face with rolling eyes|😅 grinning face with sweat/phew|😌 relieved face|😴 sleeping face/tired|😮 surprised face/wow|🤯 exploding head/mind blown wow|😳 flushed face/embarrassed|🥺 pleading face/please|😢 crying face/sad|😭 loudly crying face/sad sob|😞 disappointed face/sad|😤 face with steam/frustrated|😡 angry face/mad|😱 screaming face/scared|🤗 hugging face/hug|🫠 melting face|🤖 robot/agent bot|👻 ghost|💀 skull/dead|💩 pile of poo
❤️ red heart/love|🧡 orange heart/love|💛 yellow heart/love|💚 green heart/love|💙 blue heart/love|💜 purple heart/love|🖤 black heart|🤍 white heart|💔 broken heart/sad|✨ sparkles/new magic|⭐ star/favorite|🔥 fire/hot lit|💯 hundred points/perfect|🎉 party popper/celebrate congratulations tada|🎊 confetti ball/celebrate|🎈 balloon/birthday|🎂 birthday cake|🎁 wrapped gift/present|🏆 trophy/win|🥇 gold medal/first win
✅ check mark/done yes complete|❌ cross mark/no wrong|⚠️ warning/caution|❓ question mark|❗ exclamation mark/important|⏳ hourglass/waiting|⏰ alarm clock/time|📅 calendar/date|📌 pushpin/pin|📎 paperclip/attach|📝 memo/note write|📣 megaphone/announce|🔔 bell/notify|💡 light bulb/idea|🔍 magnifying glass/search|🔗 link|🔒 locked/secure private|🔑 key|🛠️ tools/build fix|⚙️ gear/settings|🐛 bug|🧪 test tube/experiment|🚀 rocket/launch ship|🚧 construction/in progress|🛑 stop sign|📈 chart going up/growth|📉 chart going down|📦 package/release|💻 laptop/computer|📱 phone/mobile
☕ hot drink/coffee tea|🍵 tea|🍺 beer/drink|🍷 wine/drink|🥂 clinking glasses/cheers|🍕 pizza/food|🌮 taco/food|🍎 apple/food|🍪 cookie|🍿 popcorn|🌱 seedling/plant grow|🌳 tree|🌸 cherry blossom/flower|🌻 sunflower/flower|🍂 fallen leaves/autumn|❄️ snowflake/winter cold|☀️ sun/weather|🌧️ rain cloud/weather|🌈 rainbow|🌊 wave/ocean water|🌙 moon/night|🌍 globe/world earth|🐶 dog|🐱 cat|🐻 bear|🦊 fox|🐨 koala|🐧 penguin|🦉 owl|🦋 butterfly|🐢 turtle/slow|🦄 unicorn|🎵 musical note/song|🎨 artist palette/art|📚 books/read|🎮 video game/play|⚽ soccer ball/football sport|🚲 bicycle/bike|✈️ airplane/travel flight|🏠 house/home
`;

export const EMOJI = LIST.trim()
  .split(/[\n|]/)
  .map((entry) => {
    const space = entry.indexOf(" ");
    const [name, words = ""] = entry.slice(space + 1).split("/");
    return { emoji: entry.slice(0, space), name, words };
  });

/** Every word typed must start a word of the name or search words. */
export function findEmoji(query) {
  const typed = query.toLowerCase().split(/\s+/).filter(Boolean);
  return EMOJI.filter(({ name, words }) => {
    const have = (name + " " + words).toLowerCase().split(/[\s-]+/);
    return typed.every((t) => have.some((word) => word.startsWith(t)));
  });
}

/** Where an arrow, Home or End key goes in the grid, or undefined. */
export function moveInGrid(key, index, count) {
  const to = {
    ArrowRight: index + 1,
    ArrowLeft: index - 1,
    ArrowDown: index + COLUMNS,
    ArrowUp: index - COLUMNS,
    Home: 0,
    End: count - 1,
  }[key];
  return to >= 0 && to < count ? to : undefined;
}

/**
 * @param {{ button: HTMLButtonElement, panel: HTMLElement }} elements
 *   `panel` holds an input, a `.emoji-grid` and a `.emoji-none` status.
 * @param {(emoji: string) => void} onPick Called after the panel has closed.
 * @returns {{ toggle: Function }} `toggle(button, onPick)` opens the same panel
 *   from another button, for another use.
 */
export function emojiPicker({ button, panel }, onPick) {
  const search = panel.querySelector("input");
  const grid = panel.querySelector(".emoji-grid");
  const none = panel.querySelector(".emoji-none");

  let opener = button;
  let picked = onPick;

  function show(query) {
    const found = findEmoji(query);
    grid.replaceChildren(
      ...found.map(({ emoji, name }, i) => {
        const choice = document.createElement("button");
        choice.type = "button";
        choice.textContent = emoji;
        choice.title = name;
        choice.setAttribute("aria-label", name);
        // One Tab stop for the whole grid; arrow keys move inside it.
        choice.tabIndex = i ? -1 : 0;
        return choice;
      }),
    );
    none.textContent = found.length ? "" : "No emoji found.";
  }

  function close() {
    panel.hidden = true;
    opener.setAttribute("aria-expanded", "false");
  }
  function open() {
    search.value = "";
    show("");
    panel.hidden = false;
    opener.setAttribute("aria-expanded", "true");
    grid.scrollTop = 0;
    // On a touch screen, focusing the search box would raise the keyboard.
    const touch = matchMedia("(pointer: coarse)").matches;
    (touch ? grid.firstElementChild : search).focus();
  }
  function pick(choice) {
    close();
    picked(choice.textContent);
  }
  function toggle(from, then) {
    const again = !panel.hidden && opener === from;
    if (!panel.hidden) close();
    if (again) return;
    opener = from;
    picked = then;
    open();
  }

  button.addEventListener("click", () => toggle(button, onPick));
  search.addEventListener("input", () => show(search.value));
  grid.addEventListener("click", (event) => {
    const choice = event.target.closest("button");
    if (choice) pick(choice);
  });
  panel.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      opener.focus();
    } else if (event.target === search) {
      // Enter here must never send the message.
      if (event.key === "Enter") {
        event.preventDefault();
        const first = grid.firstElementChild;
        if (first && search.value.trim()) pick(first);
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        grid.firstElementChild?.focus();
      }
    } else if (event.target.parentElement === grid) {
      const choices = [...grid.children];
      const from = choices.indexOf(event.target);
      if (event.key === "ArrowUp" && from < COLUMNS) {
        event.preventDefault();
        search.focus();
        return;
      }
      const to = moveInGrid(event.key, from, choices.length);
      if (to === undefined) return;
      event.preventDefault();
      choices[from].tabIndex = -1;
      choices[to].tabIndex = 0;
      choices[to].focus();
    }
  });
  const outside = (target) =>
    target && !panel.contains(target) && !opener.contains(target);
  document.addEventListener("pointerdown", (event) => {
    if (outside(event.target)) close();
  });
  panel.addEventListener("focusout", (event) => {
    if (outside(event.relatedTarget)) close();
  });

  return { toggle };
}
