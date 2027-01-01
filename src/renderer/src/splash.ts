/** 开机动画层（index.html 静态 #splash）的收场控制。
 *  两条触发路径共用一个幂等 dismiss：React 侧数据就绪快路径（App.tsx）与
 *  bundle 顶层兜底（main.tsx，10s）——后者必须在 React 树之外：渲染崩溃
 *  （如桥接缺失导致整树 throw）时 effect 不会执行，兜底不能跟着陪葬。
 *  就绪早于片头结束时等片头播完再淡出（等待以片头时长为上限），点击或按键立即跳过 */
const SPLASH_ID = 'splash'
const DISMISSED_FLAG = 'done'
const DISMISSED_CLASS = 'splash-done'

export function dismissSplash(): void {
  const el = document.getElementById(SPLASH_ID)
  if (!el || el.dataset[DISMISSED_FLAG]) return
  el.dataset[DISMISSED_FLAG] = '1'
  const video = el.querySelector('video')

  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    window.clearTimeout(timer)
    window.removeEventListener('pointerdown', close, true)
    window.removeEventListener('keydown', close, true)
    video?.pause()
    el.classList.add(DISMISSED_CLASS)
    // 过渡 600ms（index.html 内联样式），留一拍再摘除节点并释放视频解码器
    window.setTimeout(() => {
      if (video) {
        video.removeAttribute('src')
        video.load()
      }
      el.remove()
      window.dispatchEvent(new Event('agentdeck:splash-closed'))
    }, 700)
  }
  const introLeft = video && !video.paused && !video.error ? Number(video.dataset.intro) - video.currentTime : 0
  const timer = window.setTimeout(close, Math.max(0, introLeft) * 1000)
  window.addEventListener('pointerdown', close, true)
  window.addEventListener('keydown', close, true)
}
