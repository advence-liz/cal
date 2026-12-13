const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ORIGIN='https://moyu-calendar.onrender.com';
const HOSTS=['moyu-calendar.onrender.com','advence-liz.github.io'];
const KEY='cal:analytics-visitor';
const privateMode=options=>['1','yes'].includes(String(options.doNotTrack).toLowerCase())||options.globalPrivacyControl===true;
function source(referrer,hostname){
  try{
    const url=new URL(referrer),host=url.hostname.toLowerCase();
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||HOSTS.includes(host)||host===hostname||/^[\d.]+$/.test(host)||!host.includes('.')||host.length>253||!host.split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))return '';
    return host;
  }catch{return '';}
}
// Best effort: two in-flight events, two attempts per immutable event, no queue.
export function createPageviewTracker(options){
  if(options.production!==true||privateMode(options)||/^(localhost|127\.|\[?::1\]?)/.test(options.hostname||''))return ()=>{};
  let visitor,lastPath=null,pending=0;
  const base=options.basePath||'/';
  return (pathname,{reentry=false}={})=>{
    if(typeof pathname!=='string'||!pathname.startsWith(base)){lastPath=null;return;}
    let path='/'+pathname.slice(base.length);if(path==='/index.html')path='/';
    if(!['/','/market.html','/guide.html'].includes(path)){lastPath=null;return;}
    if(path===lastPath&&!reentry)return;lastPath=path;
    if(pending>=2)return;
    let event;
    try{
      if(!visitor){
        let stored;try{stored=options.storage?.getItem(KEY);}catch{}
        visitor=UUID.test(stored||'')?stored:options.uuid();
        if(!UUID.test(visitor||'')){visitor=null;return;}
        try{options.storage?.setItem(KEY,visitor);}catch{}
      }
      const eventId=options.uuid();if(!UUID.test(eventId||''))return;
      event=Object.freeze({eventId,visitorId:visitor,path,referrer:source(options.referrer,options.hostname)});
    }catch{return;}
    pending++;
    void(async()=>{try{for(let attempt=0;attempt<2;attempt++){try{await options.send(event);break;}catch{}}}finally{pending--;}})();
  };
}
export async function bootstrapAnalytics(options){
  try{
    const page=new URL(options.url),script=new URL(options.scriptURL),base=new URL('./',script).pathname;
    if(page.protocol!=='https:'||!HOSTS.includes(page.hostname)||page.origin!==script.origin||base!==(page.hostname===HOSTS[1]?'/cal/':'/')||privateMode(options))return null;
    const get=async url=>{
      const response=await options.request(url,{credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',signal:AbortSignal.timeout(3000),cache:'no-store'});
      if(!response.ok)throw Error('unavailable');return response.json();
    };
    const account=await get(new URL('account-config.json',script));if(account.origin!==ORIGIN)return null;
    const config=await get(new URL('/api/analytics/config',ORIGIN));if(config.enabled!==true||config.collectionEnabled===false)return null;
    const track=createPageviewTracker({...options,production:true,hostname:page.hostname,basePath:base,send:async event=>{
      const response=await options.request(new URL('/api/analytics/pageview',ORIGIN),{method:'POST',credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',keepalive:true,signal:AbortSignal.timeout(3000),headers:{'Content-Type':'application/json'},body:JSON.stringify(event)});
      if(!response.ok)throw Error('unavailable');
    }});
    const current=()=>options.getPath?options.getPath():page.pathname;
    track(current());options.listen?.('popstate',()=>track(current()));options.listen?.('pageshow',event=>{if(event.persisted)track(current(),{reentry:true});});
    return track;
  }catch{return null;}
}
if(typeof window!=='undefined'&&typeof document!=='undefined'){
  void bootstrapAnalytics({url:location.href,scriptURL:import.meta.url,getPath:()=>location.pathname,referrer:document.referrer,doNotTrack:navigator.doNotTrack||window.doNotTrack,globalPrivacyControl:navigator.globalPrivacyControl,storage:{getItem:key=>localStorage.getItem(key),setItem:(key,value)=>localStorage.setItem(key,value)},uuid:()=>crypto.randomUUID(),request:(url,init)=>fetch(url,init),listen:(name,handler)=>window.addEventListener(name,handler)});
}
