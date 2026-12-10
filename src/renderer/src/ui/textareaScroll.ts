/** Return the bounded scroll amount, or zero when the textarea cannot scroll in that direction. */
export function textareaWheelDelta(el: HTMLTextAreaElement, event: WheelEvent): number {
  if (event.ctrlKey || !event.deltaY || el.scrollHeight <= el.clientHeight) return 0
  const style = getComputedStyle(el)
  const lineHeight = parseFloat(style.lineHeight) || (parseFloat(style.fontSize) || 16) * 1.2
  const deltaPx = event.deltaMode === 1 ? event.deltaY * lineHeight
    : event.deltaMode === 2 ? event.deltaY * el.clientHeight : event.deltaY
  const largeStep = event.deltaMode !== 0 || Math.abs(event.deltaY) >= 40
  const distance = largeStep
    ? Math.min(lineHeight * 2.2, Math.max(lineHeight * 1.1, Math.abs(deltaPx) * 0.42))
    : Math.abs(deltaPx) * 0.65
  const maxScroll = el.scrollHeight - el.clientHeight
  if (deltaPx < 0 && el.scrollTop <= 0) return 0
  if (deltaPx > 0 && el.scrollTop >= maxScroll - 0.5) return 0
  return Math.sign(deltaPx) * distance
}
