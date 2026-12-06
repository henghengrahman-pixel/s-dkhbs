'use strict';
const http = require('node:http'), crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const sessions = new Map();
const random = () => crypto.randomBytes(32).toString('hex');
const TTL = 120000, MAX = 3600000;
function prune(){const now=Date.now();for(const [k,s] of sessions) if(now-s.seen>TTL || now-s.created>MAX) sessions.delete(k);}
const timer=setInterval(prune,10000);timer.unref();
function send(res,status,obj){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(obj));}
async function body(req,max){let n=0;const chunks=[];for await(const b of req){n+=b.length;if(n>max) throw Object.assign(new Error('Payload too large'),{status:413});chunks.push(b);}return Buffer.concat(chunks);}
function json(b){try{return JSON.parse(b.toString());}catch{throw Object.assign(new Error('Invalid JSON'),{status:400});}}
function bearer(req){return (req.headers.authorization||'').match(/^Bearer ([a-f0-9]{64})$/)?.[1];}
function valid(c){if(!c||typeof c!=='object')return false;const xy=(v)=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=1;return (c.type==='tap'&&xy(c.x)&&xy(c.y))||(c.type==='swipe'&&[c.x,c.y,c.x2,c.y2].every(xy))||(['back','home','recent'].includes(c.type))||(c.type==='text'&&typeof c.text==='string'&&c.text.length>0&&c.text.length<=300);}
const server=http.createServer(async(req,res)=>{try{
 res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' blob:; connect-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'");
 const u=new URL(req.url,'http://localhost'), p=u.pathname, m=req.method;prune();
 if(m==='GET'&&['/','/app.js','/style.css'].includes(p)){const f=p==='/'?'index.html':p.slice(1);res.writeHead(200,{'Content-Type':f.endsWith('.js')?'text/javascript':f.endsWith('.css')?'text/css':'text/html; charset=utf-8','Cache-Control':'no-store'});return res.end(fs.readFileSync(path.join(__dirname,'public',f)));}
 if(m==='GET'&&p==='/health')return send(res,200,{ok:true});
 if(m==='POST'&&p==='/api/session'){if(sessions.size>=100)return send(res,503,{error:'Capacity'});const data=json(await body(req,2048));const key=process.env.ENROLLMENT_KEY;if(!key||key.length<32)return send(res,503,{error:'Enrollment not configured'});if(typeof data.key!=='string'||data.key.length!==key.length||!crypto.timingSafeEqual(crypto.createHash('sha256').update(data.key).digest(),crypto.createHash('sha256').update(key).digest()))return send(res,403,{error:'Enrollment denied'});const id=random(), device=random(), operator=random();sessions.set(id,{device,operator,name:String(data.name||'Android').slice(0,80),created:Date.now(),seen:Date.now(),frame:null,commands:[],control:data.control===true});return send(res,201,{id,device,operator});}
 const match=p.match(/^\/api\/session\/([a-f0-9]{64})\/(frame|commands|status|stop)$/);if(!match)return send(res,404,{error:'Not found'});
 const s=sessions.get(match[1]), token=bearer(req), action=match[2];if(!s||!token||(token!==s.device&&token!==s.operator))return send(res,401,{error:'Session unavailable'});const isDevice=token===s.device;
 if(isDevice)s.seen=Date.now();
 if(action==='stop'&&m==='POST'&&isDevice){sessions.delete(match[1]);return send(res,200,{ok:true});}
 if(action==='status'&&m==='GET')return send(res,200,{name:s.name,control:s.control,online:Date.now()-s.seen<15000,hasFrame:!!s.frame});
 if(action==='frame'&&m==='POST'&&isDevice){const b=await body(req,1500000);if(b.length<4||b[0]!==255||b[1]!==216||b.at(-2)!==255||b.at(-1)!==217)return send(res,400,{error:'Invalid JPEG'});s.frame=b;return send(res,200,{ok:true});}
 if(action==='frame'&&m==='GET'&&!isDevice){if(!s.frame){res.writeHead(204,{'Cache-Control':'no-store'});return res.end();}res.writeHead(200,{'Content-Type':'image/jpeg','Cache-Control':'no-store'});return res.end(s.frame);}
 if(action==='commands'&&m==='POST'&&!isDevice){if(!s.control)return send(res,403,{error:'View only'});const c=json(await body(req,2048));if(!valid(c))return send(res,400,{error:'Invalid command'});if(s.commands.length>=20)return send(res,429,{error:'Queue full'});s.commands.push({command:c,at:Date.now()});return send(res,202,{ok:true});}
 if(action==='commands'&&m==='GET'&&isDevice){const commands=s.commands.splice(0).filter(x=>Date.now()-x.at<2000).map(x=>x.command);return send(res,200,{commands});}
 return send(res,405,{error:'Not allowed'});
 }catch(e){if(!res.headersSent)send(res,e.status||500,{error:e.status?e.message:'Server error'});else res.end();}});
if(require.main===module)server.listen(Number(process.env.PORT)||8080,'0.0.0.0');module.exports={server,sessions};
