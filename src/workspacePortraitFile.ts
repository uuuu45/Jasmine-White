import { isCustomPortraitId, type CustomPortrait, type PortraitId, type PortraitImage } from './workspaceBackground'

export const portraitNameLimit = 80
const imageTypes = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp'],
])

function readDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(new Error('无法读取这张图片。'))
    reader.readAsDataURL(file)
  })
}

function alphaBounds(pixels: Uint8ClampedArray, width: number, height: number, threshold: number) {
  let left = width
  let top = height
  let right = 0
  let bottom = 0

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (pixels[(y * width + x) * 4 + 3] < threshold) continue
      left = Math.min(left, x)
      top = Math.min(top, y)
      right = Math.max(right, x + 1)
      bottom = y + 1
    }
  }
  return right > left ? { left, top, right, bottom } : null
}

async function inspectImage(image: string): Promise<PortraitImage> {
  const decoded = new Image()
  decoded.src = image
  try { await decoded.decode() } catch { throw new Error('图片无法打开，请检查文件是否完整。') }
  const { naturalWidth, naturalHeight } = decoded
  const factor = Math.min(1, 2048 / Math.max(naturalWidth, naturalHeight))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(naturalWidth * factor))
  canvas.height = Math.max(1, Math.round(naturalHeight * factor))
  const context = canvas.getContext('2d')
  if (!context) throw new Error('无法读取图片像素。')
  context.drawImage(decoded, 0, 0, canvas.width, canvas.height)
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
  // Ignore nearly invisible edge noise when aligning cutouts.
  const visible = alphaBounds(pixels, canvas.width, canvas.height, 8) ?? alphaBounds(pixels, canvas.width, canvas.height, 1)
  if (!visible) throw new Error('图片完全透明，请选择有可见内容的图片。')
  const scaleX = naturalWidth / canvas.width
  const scaleY = naturalHeight / canvas.height
  return {
    image,
    size: [naturalWidth, naturalHeight],
    bounds: [
      Math.floor(visible.left * scaleX), Math.floor(visible.top * scaleY),
      Math.min(naturalWidth, Math.ceil(visible.right * scaleX)),
      Math.min(naturalHeight, Math.ceil(visible.bottom * scaleY)),
    ],
  }
}

function openPortraitStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('jasmine-white.workspace-portraits', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('portraits')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function readCustomPortraits(): Promise<CustomPortrait[]> {
  const database = await openPortraitStore()
  try {
    return await new Promise((resolve, reject) => {
      const request = database.transaction('portraits').objectStore('portraits').getAll()
      request.onsuccess = () => resolve((request.result as CustomPortrait[])
        .filter(portrait => isCustomPortraitId(portrait?.id))
        .sort((left, right) => (left.importedAt ?? 0) - (right.importedAt ?? 0)))
      request.onerror = () => reject(request.error)
    })
  } finally {
    database.close()
  }
}

export async function importCustomPortrait(file: File): Promise<CustomPortrait> {
  const extension = file.name.split('.').at(-1)?.toLowerCase() ?? ''
  const mime = imageTypes.get(extension)
  if (!mime) throw new Error('请选择 PNG、JPG 或 WebP 图片。')
  if (file.size > 20 * 1024 * 1024) throw new Error('图片超过 20 MB，请选择较小的文件。')
  const image = await readDataUrl(file.slice(0, file.size, mime))
  const label = file.name.slice(0, -(extension.length + 1)).trim().slice(0, portraitNameLimit) || '自定义'
  const portrait: CustomPortrait = {
    ...await inspectImage(image), id: `custom-${crypto.randomUUID()}`, label, filename: file.name, importedAt: Date.now(),
  }

  try {
    const database = await openPortraitStore()
    try {
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction('portraits', 'readwrite')
        transaction.objectStore('portraits').add(portrait, portrait.id)
        transaction.oncomplete = () => resolve()
        transaction.onabort = () => reject(transaction.error)
      })
    } finally {
      database.close()
    }
  } catch {
    throw new Error('无法保存背景图片，请检查本机存储空间后重试。')
  }
  return portrait
}

export async function renameCustomPortrait(id: PortraitId, name: string): Promise<CustomPortrait> {
  if (!isCustomPortraitId(id)) throw new Error('只能重命名导入的立绘。')
  const label = name.trim()
  if (!label || label.length > portraitNameLimit) throw new Error(`请输入 1–${portraitNameLimit} 个字符的名称。`)

  const database = await openPortraitStore()
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction('portraits', 'readwrite')
      const store = transaction.objectStore('portraits')
      const request = store.get(id)
      let updated: CustomPortrait | undefined
      request.onsuccess = () => {
        if (!request.result) return
        updated = { ...request.result, label }
        store.put(updated, id)
      }
      transaction.oncomplete = () => updated ? resolve(updated) : reject(new Error('找不到这张立绘。'))
      transaction.onabort = () => reject(new Error('无法保存新名称，请重试。'))
    })
  } finally {
    database.close()
  }
}
