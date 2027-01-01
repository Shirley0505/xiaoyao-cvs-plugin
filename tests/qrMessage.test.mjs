import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
const src=fs.readFileSync(new URL('../apps/qrLogin.js',import.meta.url),'utf8')
const code=src.slice(src.indexOf('async function buildQrMessage('),src.indexOf('/**',src.indexOf('async function buildQrMessage(')))
for(const mode of ['http','pup'])for(const official of [false,true])for(const isGroup of [false,true])test(`二维码标准图片 ${mode} official=${official} group=${isGroup}`,async()=>{
 const bytes=Buffer.from('QR_FIXTURE'),calls=[]
 const factory={image:file=>{calls.push(file);return {type:'image',file,host:true}},at:qq=>({type:'at',qq})}
 const Common={render:async(_tpl,_data,{e})=>e.reply({type:'image',data:{file:bytes}})}
 const fallback=async(data,options)=>{if(mode==='pup')await options.renderPuppeteer(data);return {mode,...(mode==='http'?{image:bytes}:{})}}
 const build=new Function('renderQrWithFallback','createQrRenderData','Common','segment',code+';return buildQrMessage')(fallback,url=>({url}),Common,factory)
 const e={isGroup,user_id:'app:COMPLETE_OPENID',message_id:'passive',bot:{adapter:{id:official?'QQBot':'OneBotv11'},sdk:{}}},copy={...e}
 const out=await build(e,()=>{},'https://example.invalid/qr')
 const picture=official?out:out.at(-1)
 assert.equal(picture.type,'image');assert.equal(picture.host,true);assert.equal(picture.file,bytes);assert.deepEqual(calls,[bytes]);assert.deepEqual(e,copy)
 if(!official&&isGroup)assert.equal(out[0].qq,'app:COMPLETE_OPENID')
})
