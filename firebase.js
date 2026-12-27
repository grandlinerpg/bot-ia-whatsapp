const {initAuthCreds,BufferJSON,proto}=require('@whiskeysockets/baileys');
const FB_URL=(process.env.FIREBASE_DB_URL||'https://bot-ia-2961e-default-rtdb.firebaseio.com').replace(/\/+$/,'');
const u=(p)=>`${FB_URL}${p.startsWith('/')?p:'/'+p}.json`;
const safeKey=(s)=>Buffer.from(String(s)).toString('base64url');
async function fbGet(p){const r=await fetch(u(p));if(!r.ok)throw new Error(`FB GET ${p}: ${r.status}`);return r.json();}
async function fbPut(p,d){const r=await fetch(u(p),{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(d)});if(!r.ok)throw new Error(`FB PUT ${p}: ${r.status}`);return r.json();}
async function fbPatch(p,d){const r=await fetch(u(p),{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(d)});if(!r.ok)throw new Error(`FB PATCH ${p}: ${r.status}`);return r.json();}
async function fbPost(p,d){const r=await fetch(u(p),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(d)});if(!r.ok)throw new Error(`FB POST ${p}: ${r.status}`);return r.json();}
async function fbDel(p){const r=await fetch(u(p),{method:'DELETE'});if(!r.ok)throw new Error(`FB DEL ${p}: ${r.status}`);}
async function fbGetEtag(p){const r=await fetch(u(p),{headers:{'X-Firebase-ETag':'true'}});if(!r.ok)throw new Error(`FB ETAG ${p}: ${r.status}`);return{data:await r.json(),etag:r.headers.get('etag')};}
async function fbPutIfMatch(p,d,etag){const r=await fetch(u(p),{method:'PUT',headers:{'Content-Type':'application/json',...(etag?{'If-Match':etag}:{})},body:JSON.stringify(d)});if(r.status===412)return false;if(!r.ok)throw new Error(`FB PUT ${p}: ${r.status}`);return true;}
async function useFirebaseAuthState(){
  const rawCreds=await fbGet('/baileys_auth/creds/data');
  const creds=rawCreds?JSON.parse(rawCreds,BufferJSON.reviver):initAuthCreds();
  const rawKeys=(await fbGet('/baileys_auth/keys'))||{};
  const mem={};
  for(const[t,obj]of Object.entries(rawKeys)){mem[t]={};for(const[k,v]of Object.entries(obj||{}))mem[t][k]=typeof v==='string'?JSON.parse(v,BufferJSON.reviver):v;}
  const keys={
    get:async(type,ids)=>{const st=safeKey(type),res={};for(const id of ids){let v=mem[st]?.[safeKey(id)]??null;if(type==='app-state-sync-key'&&v)v=proto.Message.AppStateSyncKeyData.fromObject(v);res[id]=v;}return res;},
    set:async(data)=>{const patch={};for(const t of Object.keys(data)){const st=safeKey(t);mem[st]=mem[st]||{};for(const id of Object.keys(data[t])){const sid=safeKey(id),v=data[t][id];if(v){mem[st][sid]=v;patch[`${st}/${sid}`]=JSON.stringify(v,BufferJSON.replacer);}else{delete mem[st][sid];patch[`${st}/${sid}`]=null;}}}if(Object.keys(patch).length)await fbPatch('/baileys_auth/keys',patch);}
  };
  return{state:{creds,keys},saveCreds:()=>fbPut('/baileys_auth/creds/data',JSON.stringify(creds,BufferJSON.replacer))};
}
const clearAuth=()=>fbDel('/baileys_auth');
module.exports={fbGet,fbPut,fbPatch,fbPost,fbDel,fbGetEtag,fbPutIfMatch,useFirebaseAuthState,clearAuth};
