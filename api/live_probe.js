import {createHash,timingSafeEqual} from 'node:crypto';
const EXPECTED=Buffer.from('6ce8abc25758489ffec32c37575a7af0b269ad1989c247d67ab46ae2ce4fc794','hex');
const EXPIRES=1798478126000;
export default async function handler(req,res){
 res.setHeader('Cache-Control','no-store');
 const h=req.headers['x-probe-secret']||'';
 const got=createHash('sha256').update(String(h)).digest();
 if(req.method!=='POST'||Date.now()>EXPIRES||!timingSafeEqual(got,EXPECTED))return res.status(404).end();
 const keys=[];for(let i=1;i<=30;i++)if(process.env['GEMINI_KEY_'+i])keys.push(process.env['GEMINI_KEY_'+i]);
 if(!keys.length&&process.env.GEMINI_API_KEY)keys.push(process.env.GEMINI_API_KEY);
 for(const key of keys){try{let r=await fetch('https://generativelanguage.googleapis.com/v1beta/auth_tokens',{method:'POST',headers:{'x-goog-api-key':key,'Content-Type':'application/json'},body:JSON.stringify({uses:1,expireTime:new Date(Date.now()+240000).toISOString(),newSessionExpireTime:new Date(Date.now()+60000).toISOString(),bidiGenerateContentSetup:{model:'models/gemini-live-1',generationConfig:{responseModalities:['AUDIO']}}})});if(r.ok){let d=await r.json();if(d.name)return res.status(200).json({token:d.name});}}catch(e){}}
 return res.status(503).json({error:'unavailable'});
}
