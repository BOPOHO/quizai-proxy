// Short-lived, model-restricted Gemini Live token for the teacher demo or an owned tutor lesson.
const BACKEND = 'https://quizai-backend-production.up.railway.app';
const ALLOWED_ORIGINS = new Set(['https://www.quigen.app', 'https://quigen.app']);

export default async function handler(req, res) {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.has(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(ALLOWED_ORIGINS.has(origin) ? 204 : 403).end();
  if (req.method !== 'POST') return res.status(405).json({error:'method_not_allowed'});
  if (!ALLOWED_ORIGINS.has(origin)) return res.status(403).json({error:'forbidden_origin'});
  const authorization = req.headers.authorization || '';
  if (!/^Bearer\s+\S+$/i.test(authorization)) return res.status(401).json({error:'unauthorized'});
  try {
    const lesson = req.body?.lesson;
    if (lesson !== undefined && (typeof lesson !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(lesson))) {
      return res.status(400).json({error:'invalid_lesson'});
    }
    // Separate scopes and quotas. A lesson must belong to the current Supabase user.
    const route = lesson ? '/tutor/voice/'+lesson : '/analytics/voice-test/authorize';
    const gate = await fetch(BACKEND+route, {
      method:'POST', headers:{Authorization:authorization}, signal:AbortSignal.timeout(12000)
    });
    if (!gate.ok) {
      const status=gate.status===429?429:gate.status===403?403:gate.status===401?401:503;
      return res.status(status).json({error:status===429?'rate_limited':status===503?'voice_unavailable':'unauthorized'});
    }
    const keys=[];
    for (let i=1;i<=30;i++) if(process.env['GEMINI_KEY_'+i]) keys.push(process.env['GEMINI_KEY_'+i]);
    if (!keys.length && process.env.GEMINI_API_KEY) keys.push(process.env.GEMINI_API_KEY);
    if (!keys.length) return res.status(503).json({error:'voice_unavailable'});
    const now=Date.now();
    const body={uses:1,expireTime:new Date(now+4*60*1000).toISOString(),
      newSessionExpireTime:new Date(now+60*1000).toISOString(),
      bidiGenerateContentSetup:{model:'models/gemini-live-1',generationConfig:{responseModalities:['AUDIO']}}};
    const offset=Number.isInteger(req.body?.attempt) ? Math.max(0,Math.min(29,req.body.attempt)) % keys.length : 0;
    keys.push(...keys.splice(0,offset));
    let limited=0;
    for(const key of keys) {
      const response=await fetch('https://generativelanguage.googleapis.com/v1beta/auth_tokens',{
        method:'POST',headers:{'x-goog-api-key':key,'Content-Type':'application/json'},
        body:JSON.stringify(body),signal:AbortSignal.timeout(15000)
      });
      if(response.status===429)limited++;
      if(response.ok){const data=await response.json();if(typeof data.name==='string' && data.name.startsWith('auth_tokens/'))return res.status(200).json({token:data.name,model:'gemini-live-1',max_seconds:120});}
    }
    if(limited===keys.length)return res.status(429).json({error:'gemini_limit'});
    return res.status(503).json({error:'voice_unavailable'});
  } catch(e) {
    console.error('[live-token] request failed:', e?.name || 'Error');
    return res.status(503).json({error:'voice_unavailable'});
  }
}
