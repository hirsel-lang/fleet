// KeyboardEvent.code → Linux evdev key code (linux/input-event-codes.h). Boat desktops receive
// these through XTest, so layout-independent physical codes travel and the guest applies its
// own keymap. Codes the guest cannot type are absent and never leave the page.
const LINUX = {
  Escape: 1, Minus: 12, Equal: 13, Backspace: 14, Tab: 15, BracketLeft: 26, BracketRight: 27,
  Enter: 28, ControlLeft: 29, Semicolon: 39, Quote: 40, Backquote: 41, ShiftLeft: 42,
  Backslash: 43, Comma: 51, Period: 52, Slash: 53, ShiftRight: 54, NumpadMultiply: 55,
  AltLeft: 56, Space: 57, CapsLock: 58, NumLock: 69, ScrollLock: 70, Numpad7: 71, Numpad8: 72,
  Numpad9: 73, NumpadSubtract: 74, Numpad4: 75, Numpad5: 76, Numpad6: 77, NumpadAdd: 78,
  Numpad1: 79, Numpad2: 80, Numpad3: 81, Numpad0: 82, NumpadDecimal: 83, IntlBackslash: 86,
  F11: 87, F12: 88, IntlRo: 89, NumpadEnter: 96, ControlRight: 97, NumpadDivide: 98,
  PrintScreen: 99, AltRight: 100, Home: 102, ArrowUp: 103, PageUp: 104, ArrowLeft: 105,
  ArrowRight: 106, End: 107, ArrowDown: 108, PageDown: 109, Insert: 110, Delete: 111,
  NumpadEqual: 117, Pause: 119, NumpadComma: 121, IntlYen: 124, MetaLeft: 125, MetaRight: 126,
  ContextMenu: 127,
};
'1234567890'.split('').forEach((d, i) => { LINUX['Digit' + d] = 2 + i; });
[['QWERTYUIOP', 16], ['ASDFGHJKL', 30], ['ZXCVBNM', 44]].forEach(([row, first]) =>
  row.split('').forEach((k, i) => { LINUX['Key' + k] = first + i; }));
for (let n = 1; n <= 10; n++) LINUX['F' + n] = 58 + n;
for (let n = 13; n <= 24; n++) LINUX['F' + n] = 170 + n;

export function domCodeToLinux(code) {
  return LINUX[code];
}

// Pointer buttons travel as the DOM `buttons` mask restricted to left, right and middle.
export function pointerButtons(buttons) {
  return buttons & 7;
}
