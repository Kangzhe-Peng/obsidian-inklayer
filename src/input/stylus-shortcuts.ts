/** Pure classification for vivo Pencil/Android primary barrel-button events. */

/** BTN_STYLUS is exposed by Android Pointer Events as the secondary-button bit. */
export function isPrimaryStylusButtonPress(
  pointerType: string,
  button: number,
  buttons: number,
): boolean {
  return pointerType === "pen" && (button === 2 || (buttons & 2) !== 0);
}
