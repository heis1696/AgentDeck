import { loadAvatars } from './avatar'

// Packaged Electron uses file://. Chromium fetch has no file scheme handler.
export async function openLibrary() {
  const url = new URL('./avatar-assets/office-avatar.glb', import.meta.url)
  if (url.protocol === 'file:') {
    const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
      const request = new XMLHttpRequest()
      request.open('GET', url.href)
      request.responseType = 'arraybuffer'
      request.onload = () => request.response?.byteLength ? resolve(request.response) : reject(Error('员工模型为空'))
      request.onerror = () => reject(Error('无法读取本地员工模型'))
      request.send()
    })
    return loadAvatars(bytes)
  }
  const response = await fetch(url)
  if (!response.ok) throw Error('无法读取员工模型')
  return loadAvatars(await response.arrayBuffer())
}
