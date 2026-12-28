import User from './user.js'
import utils from './mys/utils.js'

const IMAGE_MS = 2 * 60 * 1000
const CONFIRM_MS = 5 * 60 * 1000
const POLL_MS = 5000
// 同一用户跨群/私聊只保留最后一次请求，保留原事件用来撤回原会话的消息。
const pending = new Map()

function replyLimited(receipt) {
	return [receipt, receipt?.error, receipt?.errors].flat().some(error =>
		[error?.code, error?.err_code, error?.detail?.code].some(code => String(code) === '40034128'))
}

export default class MysQrLogin {
	constructor(e, user = new User(e)) {
		this.e = e
		this.key = String(e.user_id)
		this.user = user
		this.device = utils.randomString(16)
	}

	get current() {
		return pending.get(this.key) === this
	}

	withdraw() {
		clearTimeout(this.imageTimer)
		const receipt = this.receipt
		this.receipt = null
		if (receipt) void utils.recallMsg(this.e, receipt)
	}

	stop() {
		this.withdraw()
		this.controller?.abort()
		this.wake?.()
	}

	// 请求超时只跳过这次查询；重新出码则同时停止旧请求和轮询等待。
	async request(type, ticket) {
		const controller = new AbortController()
		this.controller = controller
		const timeout = setTimeout(() => controller.abort(), 10000)
		try {
			return await this.user.getData(type, { device: this.device, ticket, signal: controller.signal }, false)
		} catch {
			if (this.current && !this.expired) logger.warn('[扫码登录] 米游社请求异常')
			return false
		} finally {
			clearTimeout(timeout)
			this.controller = null
		}
	}

	async login(buildMessage) {
		const previous = pending.get(this.key)
		pending.set(this.key, this)
		previous?.stop()
		try {
			const result = await this.request('qrCodeLogin')
			if (!this.current) return false
			const url = result?.data?.url
			const ticket = result?.data?.ticket || url?.split('ticket=')[1]?.split('&')[0]
			if (!url || !ticket) {
				await this.e.reply('二维码获取失败，请重新发送【#扫码登录】', true)
				return false
			}
			let message
			try {
				message = await buildMessage(url)
			} catch {
				logger.error('[扫码登录] 二维码图片生成失败')
				if (this.current) await this.e.reply('二维码图片生成失败，请稍后重试~', true)
				return false
			}
			if (!this.current) return false
			let receipt
			try {
				receipt = await this.e.reply(message)
			} catch {
				logger.warn('[扫码登录] 二维码发送失败')
				return false
			}
			const id = receipt?.message_id
			const hasId = Array.isArray(id) ? id.length > 0 : Boolean(id)
			if (!hasId && (receipt === false || receipt?.ok === false || receipt?.error || Array.isArray(id) || replyLimited(receipt))) {
				logger.warn('[扫码登录] 未发送二维码，停止本次登录')
				return false
			}
			// 发送过程中被取代的消息也走 finally 撤回，绝不启动旧码轮询。
			this.receipt = receipt
			if (!this.current) return false
			this.imageTimer = setTimeout(() => this.withdraw(), IMAGE_MS)
			const confirmed = await this.waitForConfirmation(ticket)
			if (!this.current || !confirmed) return false
			const credentials = await this.exchange(confirmed)
			return this.current && credentials
		} finally {
			this.stop()
			if (this.current) pending.delete(this.key)
		}
	}

	async waitForConfirmation(ticket) {
		const e = this.e
		const end = Date.now() + CONFIRM_MS
		let scanned = false
		let timeoutMessage = '登录确认已超时，请重新发送【#扫码登录】'
		const deadline = setTimeout(() => {
			this.expired = true
			this.stop()
		}, CONFIRM_MS)
		try {
			while (this.current && !this.expired && Date.now() < end) {
				await new Promise(resolve => {
					const timer = setTimeout(resolve, POLL_MS)
					this.wake = () => { clearTimeout(timer); resolve() }
				})
				this.wake = null
				if (!this.current || this.expired || Date.now() >= end) break
				const res = await this.request('qrCodeQuery', ticket)
				if (!this.current || this.expired || Date.now() >= end) break
				if (res?.retcode === -3501 || res?.data?.status === 'Expired') {
					// 失效后不再查旧码。撤图由两分钟定时器负责，等原五分钟截止或换码唤醒。
					timeoutMessage = '二维码已失效，请重新发送【#扫码登录】'
					await new Promise(resolve => { this.wake = resolve })
					this.wake = null
					break
				}
				if (res?.retcode !== 0) continue
				if (res.data?.status === 'Confirmed') {
					this.withdraw()
					logger.mark('[扫码登录] 用户已确认登录')
					return res
				}
				if (res.data?.status === 'Scanned' && !scanned) {
					scanned = true
					logger.mark('[扫码登录] 二维码已扫描')
					try {
						const notice = await e.reply('二维码已扫描，请确认登录', true)
						if (replyLimited(notice)) return false
					} catch (error) {
						if (replyLimited(error)) return false
						logger.warn('[扫码登录] 扫码提示发送失败，继续等待确认')
					}
				}
			}
			if (this.current && Date.now() >= end) await e.reply(timeoutMessage, true)
			return false
		} finally {
			clearTimeout(deadline)
		}
	}

	async exchange(res) {
		const e = this.e
		if (!Array.isArray(res.data.tokens) || !res.data.user_info) {
			await e.reply('登录凭证不完整，请重新扫码~', true)
			return false
		}
		const uid = res.data.user_info.aid || res.data.user_info.uid || res.data.user_info.account_id
		const mid = res.data.user_info.mid
		let token = (res.data.tokens.find(i => i.name === "stoken" || i.name === "stoken_v2") || res.data.tokens[0])?.token
		if (!(uid && token && mid)) {
			await e.reply('登录凭证不完整，请重新扫码~', true)
			return false
		}
		let UserData = await this.user.getData("bbsGetCookie", { cookies: `stoken=${token}&uid=${uid}&mid=${mid}` }, false)
		if (!this.current) return false
		if (!UserData?.data?.cookie_token) {
			await this.e.reply('登录凭证换取失败，请稍后重新扫码~', true)
			return false
		}
		let stoken = `stoken=${token};stuid=${uid};mid=${mid}`
		return {
			cookie: `ltoken=${token};ltuid=${uid};cookie_token=${UserData.data?.cookie_token}`,
			stoken
		}
	}
}
