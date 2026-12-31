import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { qrLayout } from './qrTheme.js'

const resources = fileURLToPath(new URL('../resources/', import.meta.url))

/** HTTP 已取得的登录地址在本地编码、合成；不联网上传票据，也不启动浏览器。 */
export async function renderQrImage(data) {
  const url = JSON.parse(data.qrUrlJson)
  if (typeof url !== 'string' || !url.trim() || url.length > 4096) throw new TypeError('二维码地址无效')
  const [{ default: sharp }, qrModule] = await Promise.all([import('sharp'), import('qrcode')])
  const QRCode = qrModule.default || qrModule
  const { width, height, left, top, size, radius, inset, code } = data.layout || qrLayout(data.theme)
  const background = data.theme?.files?.background
  const layers = []
  let base
  if (background) {
    if (!/^assets\/[a-z0-9-]+\.(?:jpg|png|webp)$/.test(background)) throw new TypeError('背景路径无效')
    base = sharp(path.join(resources, 'qrCode', background)).resize(width, height, { fit: 'contain', background: '#fff' })
  } else {
    base = sharp({ create: { width, height, channels: 3, background: '#eaf3ff' } })
    const fontfile = path.join(resources, 'common/font/HYWH-65W.ttf')
    const labels = [
      ['打开米游社 App 扫一扫', 30, 46],
      ['扫一扫  ›  确认登录  ›  绑定完成', 22, 541],
      ['仅扫描自己发起的二维码 · 请勿转发或代扫', 18, 580],
    ]
    for (const [text, fontSize, y] of labels) {
      const label = await sharp({ text: {
        text: `<span foreground="#1553ae">${text}</span>`,
        font: `HYWenHei ${fontSize}`, fontfile, dpi: 72, rgba: true,
      } }).png().toBuffer({ resolveWithObject: true })
      layers.push({ input: label.data, left: Math.round((width - label.info.width) / 2), top: Math.round(y - label.info.height / 2) })
    }
  }
  const panel = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">
    <rect width="100%" height="100%" rx="${radius}" fill="white"/></svg>`)
  const qr = await QRCode.toBuffer(url, { type: 'png', errorCorrectionLevel: 'M', margin: 4, width: code })
  layers.push({ input: panel, left, top }, { input: qr, left: left + inset, top: top + inset })
  return base.composite(layers).toColourspace('srgb').jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer()
}

/** 仅本地出图失败时回退；发送/扫码/授权失败不会换一张新码。 */
export async function renderQrWithFallback(data, { renderDirect = renderQrImage, renderPuppeteer, onFallback = () => {} }) {
  try {
    const image = await renderDirect(data)
    if (!Buffer.isBuffer(image) || !image.length) throw new Error('本地出图无结果')
    return { mode: 'http', image }
  } catch {
    onFallback()
    return { mode: 'pup', image: await renderPuppeteer(data) }
  }
}
