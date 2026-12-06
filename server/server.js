'use strict';
const http = require('node:http'), crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const sessions = new Map(), logins = new Map();
const VERSION='0.3.1';
function enrollmentLog(result, mode){console.info(JSON.stringify({event:'enrollment',result,mode,version:VERSION}));}
const attempts = new Map();
const digest = v => crypto.createHash('sha256').update(String(v)).digest();
const equal = (a,b) => crypto.timingSafeEqual(digest(a),digest(b));
function configured(){return !!process.env.ADMIN_ID && (process.env.ADMIN_PASSWORD||'').length>=12 && (process.env.SESSION_SECRET||'').length>=32 && (process.env.ENROLLMENT_KEY||'').length>=32;}
function loginToken(req){return (req.headers.cookie||'').match(/(?:^|;\s*)toge_session=([a-f0-9]{64}\.[a-f0-9]{64})(?:;|$)/)?.[1];}
function signature(id){return crypto.createHmac('sha256',process.env.SESSION_SECRET||'').update(id).digest('hex');}
function authenticated(req){if(!configured())return false;const token=loginToken(req);if(!token)return false;const [id,sig]=token.split('.');return equal(sig,signature(id)) && (logins.get(id)||0)>Date.now();}
function cookie(value,age){return `toge_session=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`;}
function allowedAttempt(){const now=Date.now();const bucket=Math.floor(now/60000);const n=attempts.get(bucket)||0;attempts.clear();attempts.set(bucket,n+1);return n<30;}

const random = () => crypto.randomBytes(32).toString('hex');
const TTL = 120000, MAX = 3600000;
function prune(){const now=Date.now();for(const [k,expiry] of logins)if(expiry<=now)logins.delete(k);for(const [k,s] of sessions) if(now-s.seen>TTL || now-s.created>MAX) sessions.delete(k);}
const timer=setInterval(prune,10000);timer.unref();
function send(res,status,obj){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(obj));}
async function body(req,max){let n=0;const chunks=[];for await(const b of req){n+=b.length;if(n>max) throw Object.assign(new Error('Payload too large'),{status:413});chunks.push(b);}return Buffer.concat(chunks);}
function json(b){try{return JSON.parse(b.toString());}catch{throw Object.assign(new Error('Invalid JSON'),{status:400});}}
function bearer(req){return (req.headers.authorization||'').match(/^Bearer ([a-f0-9]{64})$/)?.[1];}
function valid(c){if(!c||typeof c!=='object')return false;const xy=(v)=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=1;return (c.type==='tap'&&xy(c.x)&&xy(c.y))||(c.type==='swipe'&&[c.x,c.y,c.x2,c.y2].every(xy))||(['back','home','recent'].includes(c.type))||(c.type==='text'&&typeof c.text==='string'&&c.text.length>0&&c.text.length<=300);}
const server=http.createServer(async(req,res)=>{try{
 res.setHeader('X-TOGE-Version',VERSION);res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' blob:; connect-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'");
 const u=new URL(req.url,'http://localhost'), p=u.pathname, m=req.method;prune();
 if(m==='GET'&&['/','/app.js','/style.css','/login.js','/device','/device.js'].includes(p)){if(p==='/device'&&!authenticated(req)){res.writeHead(302,{Location:'/', 'Cache-Control':'no-store'});return res.end();}const f=p==='/device'?'device.html':p==='/'?(authenticated(req)?'index.html':'login.html'):p.slice(1);res.writeHead(200,{'Content-Type':f.endsWith('.js')?'text/javascript':f.endsWith('.css')?'text/css':'text/html; charset=utf-8','Cache-Control':'no-store'});return res.end(fs.readFileSync(path.join(__dirname,'public',f)));}
 if(m==='GET'&&p==='/health')return send(res,configured()?200:503,{ok:configured(),version:VERSION});
 if(m==='POST'&&p==='/api/login'){
 if(!configured())return send(res,503,{error:'Admin ENV belum lengkap'});
 if(req.headers['content-type']!=='application/json'||req.headers['x-toge-request']!=='1')return send(res,400,{error:'Invalid request'});
 if(!allowedAttempt())return send(res,429,{error:'Terlalu banyak percobaan. Coba lagi nanti.'});
 const d=json(await body(req,2048));if(!d||typeof d.id!=='string'||typeof d.password!=='string')return send(res,400,{error:'Invalid credentials'});
 const idOk=equal(d.id,process.env.ADMIN_ID), passOk=equal(d.password,process.env.ADMIN_PASSWORD);if(!idOk||!passOk)return send(res,401,{error:'ID atau password salah'});
 const old=loginToken(req);if(old)logins.delete(old.split('.')[0]);if(logins.size>=1000)return send(res,503,{error:'Capacity'});
 const id=random();logins.set(id,Date.now()+28800000);res.setHeader('Set-Cookie',cookie(id+'.'+signature(id),28800));return send(res,200,{ok:true});}
 if(m==='POST'&&p==='/api/logout'){if(req.headers['x-toge-request']!=='1')return send(res,400,{error:'Invalid request'});const token=loginToken(req);if(token)logins.delete(token.split('.')[0]);res.setHeader('Set-Cookie',cookie('',0));return send(res,200,{ok:true});}

 if(m==='POST'&&p==='/api/session'){
 const data=json(await body(req,2048));const key=process.env.ENROLLMENT_KEY;
 const mode=data?.control===true?'control':'view';
 if(!key||key.length<32){enrollmentLog('not_configured',mode);return send(res,503,{error:'Enrollment not configured',code:'ENROLLMENT_NOT_CONFIGURED'});}
 if(!data||typeof data.key!=='string'||!equal(data.key,key)){enrollmentLog('denied',mode);return send(res,403,{error:'Enrollment denied',code:'ENROLLMENT_DENIED'});}
 if(sessions.size>=100){enrollmentLog('capacity',mode);return send(res,503,{error:'Capacity',code:'CAPACITY'});}
 const id=random(), device=random(), operator=random();sessions.set(id,{device,operator,name:String(data.name||'Android').slice(0,80),created:Date.now(),seen:Date.now(),frame:null,frameAt:0,frameCount:0,inputReady:false,darkFrame:false,readyAt:0,commands:[],control:data.control===true});enrollmentLog('accepted',mode);return send(res,201,{id,device,operator});}

 const match=p.match(/^\/api\/session\/([a-f0-9]{64})\/(frame|commands|status|stop|readiness)$/);if(!match)return send(res,404,{error:'Not found'});
 const s=sessions.get(match[1]), token=bearer(req), action=match[2];if(!s||!token||(token!==s.device&&token!==s.operator))return send(res,401,{error:'Session unavailable'});const isDevice=token===s.device;if(!isDevice&&!authenticated(req))return send(res,401,{error:"Login required"});
 if(isDevice)s.seen=Date.now();
 if(action==='stop'&&m==='POST'&&isDevice){sessions.delete(match[1]);return send(res,200,{ok:true});}
 const ready=()=>s.control&&s.inputReady&&!s.darkFrame&&Date.now()-s.readyAt<3000&&Date.now()-s.frameAt<3000;
 if(action==='readiness'&&m==='POST'&&isDevice){const d=json(await body(req,512));if(!d||typeof d.inputReady!=='boolean'||typeof d.darkFrame!=='boolean')return send(res,400,{error:'Invalid readiness'});s.darkFrame=d.darkFrame;s.inputReady=s.control&&d.inputReady&&!d.darkFrame;s.readyAt=Date.now();if(!s.inputReady)s.commands=[];return send(res,200,{ok:true});}
 if(action==='status'&&m==='GET')return send(res,200,{name:s.name,control:s.control,inputReady:ready(),darkFrame:s.darkFrame,online:Date.now()-s.seen<15000,hasFrame:!!s.frame,frameCount:s.frameCount,frameAgeMs:s.frameAt?Date.now()-s.frameAt:null});
 if(action==='frame'&&m==='POST'&&isDevice){const b=await body(req,1500000);if(b.length<4||b[0]!==255||b[1]!==216||b.at(-2)!==255||b.at(-1)!==217)return send(res,400,{error:'Invalid JPEG'});s.frame=b;s.frameAt=Date.now();s.frameCount++;return send(res,200,{ok:true});}
 if(action==='frame'&&m==='GET'&&!isDevice){if(!s.frame){res.writeHead(204,{'Cache-Control':'no-store'});return res.end();}res.writeHead(200,{'Content-Type':'image/jpeg','Cache-Control':'no-store'});return res.end(s.frame);}
 if(action==='commands'&&m==='POST'&&!isDevice){if(!s.control)return send(res,403,{error:'View only'});const c=json(await body(req,2048));if(!valid(c))return send(res,400,{error:'Invalid command'});if(!ready())return send(res,409,{error:'Input unavailable'});if(s.commands.length>=20)return send(res,429,{error:'Queue full'});s.commands.push({command:c,at:Date.now()});return send(res,202,{ok:true});}
 if(action==='commands'&&m==='GET'&&isDevice){const commands=s.commands.splice(0).filter(x=>ready()).filter(x=>Date.now()-x.at<2000).map(x=>x.command);return send(res,200,{commands});}
 return send(res,405,{error:'Not allowed'});
 }catch(e){if(!res.headersSent)send(res,e.status||500,{error:e.status?e.message:'Server error'});else res.end();}});
if(require.main===module&&!configured()){console.error('Missing or weak ADMIN_ID, ADMIN_PASSWORD, SESSION_SECRET or ENROLLMENT_KEY');process.exit(1);}
if(require.main===module)server.listen(Number(process.env.PORT)||8080,'0.0.0.0');module.exports={server,sessions};
