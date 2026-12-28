import {
	isV3
} from '../components/Changelog.js'
import MysQrLogin from "../model/qrLogin.js"
import Common from "../components/Common.js";
import utils from '../model/mys/utils.js';
import User from '../model/user.js';
import {
	Cfg,
} from "../components/index.js";
import { pathToFileURL } from 'node:url'
import { createQrRenderData } from '../model/qrTheme.js'
import { renderQrWithFallback } from '../model/qrImage.js'
import { switchScannedUidToMain } from '../model/uidSwitch.js'
const _path = process.cwd();

export const rule = {
	qrCodeLogin: {
		reg: `^#(扫码|二维码|辅助)(登录|绑定|登陆)$`,
		describe: "扫码登录"
	},
}

/**
 * 扫码登录：出二维码 → 轮询扫码状态 → 拿到 stoken/ck → 落盘 + 交给 genshin 绑定
 */
export async function qrCodeLogin(e, { render }) {
	let power = Cfg.get("mhy.qrcode", 0)
	if (power === 3) {
		return false;
	} else {
		if (power == 2 && !e.isPrivate) {
			return false;
		}
		if (power == 1 && !e.isGroup) {
			return false;
		}
	}
	const login = new MysQrLogin(e)
	const credentials = await login.login(url => buildQrMessage(e, render, url))
	if (credentials) await bindSkCK(e, credentials)
	return true
}

async function buildQrMessage(e, render, url) {
	let image
	const result = await renderQrWithFallback(createQrRenderData(url), {
		onFallback: () => logger.warn('[扫码登录] 本地出图失败，回退 Puppeteer'),
		renderPuppeteer: async data => {
			// 仅收集渲染结果，不能覆盖原事件的被动回复上下文。
			const capture = { reply: msg => { image = msg } }
			await Common.render('qrCode/index', data, { e: capture, render, scale: 1.2 })
			if (!image) throw new Error('二维码渲染无结果')
		}
	})
	const tip = '请在2分钟内扫码，5分钟内确认登录。重新发送【#扫码登录】可换新码。'
	const official = [e.bot?.adapter, e.adapter, e.bot?.version].some(adapter =>
		[adapter?.id, adapter?.name, adapter].some(id => typeof id === 'string' && id.toLowerCase() === 'qqbot'))
	if (official && e.bot?.sdk) {
		const file = result.mode === 'http' ? result.image : image?.file ?? image?.data?.file ?? image
		return { type: 'raw', data: [{ type: 'image', file }, { type: 'text', text: tip }] }
	}
	if (result.mode === 'http') image = segment.image(result.image)
	const message = [image, tip]
	return e.isGroup ? [segment.at(e.user_id), '\n', ...message] : message
}

/**
 * 扫码成功后把 sk 存进插件自己的 yaml、把 ck 交给 genshin 插件
 */
export async function bindSkCK(e, res) {
	e.msg = res?.stoken, e.raw_message = res?.stoken
	e.isPrivate = true
	await saveStoken(e, '1')
	e.ck = res?.cookie, e.msg = res.cookie, e.raw_message = res.cookie;
	if (isV3) {
		// Windows 上手拼 file:// 不是合法 URL，必须走 pathToFileURL
		let genshinUser = `${_path}/plugins/genshin/model/user.js`
		let userck = (await import(pathToFileURL(genshinUser).href)).default
		await (new userck(e)).bing()
		try {
			const switched = await switchScannedUidToMain(e, res?.cookie || res?.stoken)
			if (switched.length) {
				const gameName = { gs: '原神', sr: '星穹铁道', zzz: '绝区零' }
				logger.mark(`[扫码登录] 已切换当前UID：${switched.map(item => `${gameName[item.game] || item.game} ${item.uid}`).join('，')}`)
			}
		} catch (error) {
			logger.warn(`[扫码登录] 自动切换当前UID失败：${error?.message || '未知错误'}`)
		}
	} else {
		let {
			bingCookie
		} = (await import(pathToFileURL(`${_path}/lib/app/dailyNote.js`).href))
		await bingCookie(e)
	}
}

/**
 * 用一段 stoken 串换出 cookie_token 并记录该账号下的所有 uid
 * @param {*} e
 * @param {string} uid 传 '1' 表示先用默认区服探测，失败再按海外服重试
 */
export async function saveStoken(e, uid = '') {
	let msg = e.msg;
	let user = new User(e);
	e.uid = uid || e.uid
	e.region = utils.getServer(e.uid)
	e.cks = msg.replace(/;/g, '&').replace(/stuid/, "uid")
	e.sk = await utils.getCookieMap(msg)
	let res = await user.getData("bbsGetCookie", { cookies: e.cks }, false)
	if (!res?.data) {
		e.uid = "64"
		e.region = utils.getServer(e.uid)
		res = await user.getData("bbsGetCookie", { cookies: e.cks, method: 'post' }, false)
		if (!res?.data) {
			logger.error(`[扫码登录] stoken 换 ck 失败：${res?.message}`)
			await e.reply(`绑定失败，请重新扫码~`)
			return true;
		}
	}
	await user.seachUid(res);
	return true;
}
