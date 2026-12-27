const express=require('express');
const pino=require('pino');
const{default:makeWASocket,DisconnectReason,fetchLatestBaileysVersion,BufferJSON,initAuthCreds,proto}=require('@whiskeysockets/baileys');
const{responderCliente,limparHistorico}=require('./ai');
const{registrarPedido}=require('./pedidos');

const PORT=process.env.PORT||3000;
const FIREBASE_URL=(process.env.FIREBASE_URL||'https://bot-ia-2961e-default-rtdb.firebaseio.com').replace(/\/+$/,'');
const APP_URL=(process.env.APP_URL||'https://bot-ia-whatsapp-swmr.onrender.com').replace(/\/+$/,'');
const ADMIN_KEY=process.env.ADMIN_KEY||'loja123';
const DONO=String(process.env.DONO_NUMERO||'').replace(/\D/g,'');
const DEBOUNCE_MS=6000,PAUSA_HUMANO_MS=2*60*60*1000,MAX_TENTATIVAS_RECONEXAO=5;

let NUMERO_BOT=String(process.env.BOT_NUMERO||'').replace(/\D/g,'');
let sockAtual=null,pairingRequested=false,permitirPareamento=false;
let reconnectTimer=null,tentativasReconexao=0,conflitosSeguidos=0,ultimoConflito=0;
const painelBot={status:'close',pairingCode:null,logs:[]};
const buffers=new Map(),pausas=new Map(),botSent=new Set();

const delay=(ms)=>new Promise((r)=>setTimeout(r,ms));
function logPainel(msg){
  const h=new Date().toLocaleTimeString('pt-BR',{timeZone:'America/Sao_Paulo'});
  painelBot.logs.unshift(`[${h}] ${msg}`);
  if(painelBot.logs.length>30)painelBot.logs.pop();
  console.log(msg);
}

function cancelarReconexao(){if(reconnectTimer){clearTimeout(reconnectTimer);reconnectTimer=null;}}
function proximoDelayBackoff(){tentativasReconexao++;return Math.min(5000*Math.pow(2,Math.min(tentativasReconexao-1,4)),60000);}
function agendarReconexao(ms){
  if(reconnectTimer)return;
  reconnectTimer=setTimeout(()=>{
    reconnectTimer=null;
    connectToWhatsApp(false).catch((err)=>{
      logPainel('[Conexão] Falha ao reconectar: '+(err?.message||err));
      if(tentativasReconexao<MAX_TENTATIVAS_RECONEXAO)agendarReconexao(proximoDelayBackoff());
      else{painelBot.status='close';logPainel('[Conexão] Limite de tentativas atingido. Reconexão automática pausada.');}
    });
  },ms);
}

process.on('unhandledRejection',(r)=>{if(r?.message!=='bad-request')console.error('[Processo] unhandledRejection:',r?.message||r);});
process.on('uncaughtException',(e)=>console.error('[Processo] uncaughtException:',e?.message||e));
process.on('SIGTERM',()=>{cancelarReconexao();try{if(sockAtual){sockAtual.ev.removeAllListeners();sockAtual.end(undefined);}}catch(_){}setTimeout(()=>process.exit(0),500);});

// PERSISTÊNCIA DE SESSÃO NO FIREBASE RTDB (/baileys_auth e /bot_config)
const sanitizeRtdbKey=(k)=>String(k??'').replace(/[.#$[\]/%]/g,'_');
const buildAuthUrl=(sub)=>`${FIREBASE_URL}/baileys_auth/${String(sub||'').replace(/^\/+/,'')}.json`;

async function comRetry(fn,tentativas=4){
  let err;
  for(let i=0;i<tentativas;i++){
    try{return await fn();}catch(e){
      err=e;
      if(e.status&&e.status>=400&&e.status<500&&e.status!==429&&e.status!==408)throw e;
      await delay(500*Math.pow(2,i));
    }
  }
  throw err;
}

async function fbFetch(url,opts={}){
  const ctrl=new AbortController();
  const t=setTimeout(()=>ctrl.abort(),15000);
  try{
    const res=await fetch(url,{...opts,signal:ctrl.signal});
    if(!res.ok){const e=new Error(`HTTP ${res.status}`);e.status=res.status;throw e;}
    return await res.json().catch(()=>null);
  }finally{clearTimeout(t);}
}

async function carregarNumeroFirebase(){
  try{
    const n=await fbFetch(`${FIREBASE_URL}/bot_config/numero.json`);
    if(n)NUMERO_BOT=String(n).replace(/\D/g,'');
  }catch(_){}
  return NUMERO_BOT;
}

async function fbGetSerialized(subPath){
  try{
    const data=await comRetry(()=>fbFetch(buildAuthUrl(subPath)));
    const raw=data?.data;
    if(typeof raw!=='string'||!raw.length)return null;
    return JSON.parse(raw,BufferJSON.reviver);
  }catch(e){
    if(e.status===404)return null;
    console.error(`[Firebase Auth GET] ${subPath}:`,e.message);
    throw e;
  }
}

async function fbPutSerialized(subPath,value){
  if(value===null||value===undefined)return fbDeletePath(subPath);
  try{
    const serialized=JSON.stringify(value,BufferJSON.replacer);
    if(typeof serialized!=='string'||!serialized.length)return;
    await comRetry(()=>fbFetch(buildAuthUrl(subPath),{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({data:serialized})}));
  }catch(e){if(e.status!==404)console.error(`[Firebase Auth PUT] ${subPath}:`,e.message);}
}

async function fbDeletePath(subPath){
  try{await comRetry(()=>fbFetch(buildAuthUrl(subPath),{method:'DELETE'}));}
  catch(e){if(e.status!==404)console.error(`[Firebase Auth DELETE] ${subPath}:`,e.message);}
}

function normalizeSessionValue(val){
  if(!val||typeof val!=='object')return val;
  if(val._sessions&&typeof val._sessions==='object'){
    for(const[k,entry]of Object.entries(val._sessions)){
      if(!entry||typeof entry!=='object'){delete val._sessions[k];continue;}
      entry.chains=entry.chains&&typeof entry.chains==='object'?entry.chains:{};
    }
  }
  if('chains' in val&&(!val.chains||typeof val.chains!=='object'))val.chains={};
  return val;
}

function convertAppStateSyncKey(val){
  if(!val||typeof val!=='object')return val;
  const KeyModel=proto?.Message?.AppStateSyncKeyData||proto?.Message?.AppSyncKeyData;
  if(KeyModel&&typeof KeyModel.fromObject==='function'){try{return KeyModel.fromObject(val);}catch(_){return val;}}
  return val;
}

const CACHE_MAX=5000,AUSENTE_TTL=20000;
const keysCache=new Map(),chavesAusentes=new Map();
function guardarNoCache(p,v){keysCache.delete(p);keysCache.set(p,v);chavesAusentes.delete(p);if(keysCache.size>CACHE_MAX)keysCache.delete(keysCache.keys().next().value);}
function limparCacheKeys(){keysCache.clear();chavesAusentes.clear();}

async function lerChaveComCache(subPath){
  if(keysCache.has(subPath))return keysCache.get(subPath);
  const ate=chavesAusentes.get(subPath);
  if(ate&&ate>Date.now())return null;
  const val=await fbGetSerialized(subPath);
  if(val!==null&&val!==undefined)guardarNoCache(subPath,val);
  else chavesAusentes.set(subPath,Date.now()+AUSENTE_TTL);
  return val;
}

async function clearFirebaseAuthSession(){limparCacheKeys();await fbDeletePath('creds');await fbDeletePath('keys');}

async function useFirebaseAuthState(){
  let creds=null,ok=false;
  for(let i=0;i<5&&!ok;i++){try{creds=await fbGetSerialized('creds');ok=true;}catch(_){await delay(2000*(i+1));}}
  if(!ok)throw new Error('Não foi possível ler as credenciais do Firebase.');
  if(!creds||!creds.noiseKey||!creds.signedIdentityKey){creds=initAuthCreds();await fbPutSerialized('creds',creds);}

  const keys={
    get:async(type,ids)=>{
      const safeType=sanitizeRtdbKey(type),data={};
      await Promise.all((ids||[]).map(async(id)=>{
        try{
          let v=await lerChaveComCache(`keys/${safeType}/${sanitizeRtdbKey(id)}`);
          if(v!==null&&v!==undefined){
            if(type==='session')v=normalizeSessionValue(v);
            else if(type==='app-state-sync-key')v=convertAppStateSyncKey(v);
            data[id]=v;
          }
        }catch(_){}
      }));
      return data;
    },
    set:async(data)=>{
      if(!data||typeof data!=='object')return;
      const tarefas=[];
      for(const[cat,map]of Object.entries(data)){
        if(!map||typeof map!=='object')continue;
        const safeCat=sanitizeRtdbKey(cat);
        for(const[id,val]of Object.entries(map)){
          const sub=`keys/${safeCat}/${sanitizeRtdbKey(id)}`;
          if(val===null||val===undefined){keysCache.delete(sub);chavesAusentes.delete(sub);tarefas.push(fbDeletePath(sub));}
          else{guardarNoCache(sub,val);tarefas.push(fbPutSerialized(sub,val));}
        }
      }
      for(let i=0;i<tarefas.length;i+=10)await Promise.all(tarefas.slice(i,i+10));
    }
  };

  let salvando=false,pendente=false;
  const saveCreds=async()=>{
    if(salvando){pendente=true;return;}
    salvando=true;
    try{do{pendente=false;await fbPutSerialized('creds',creds);}while(pendente);}
    finally{salvando=false;}
  };
  return{state:{creds,keys},saveCreds};
}

// ATENDIMENTO IA
async function enviar(jid,text){
  const s=await sockAtual.sendMessage(jid,{text});
  if(s?.key?.id){botSent.add(s.key.id);setTimeout(()=>botSent.delete(s.key.id),60000);}
}

async function processarBuffer(jid){
  const b=buffers.get(jid);buffers.delete(jid);
  if(!b||!sockAtual||painelBot.status!=='open')return;
  const texto=b.textos.join('\n').trim();if(!texto)return;
  try{
    const ia=await responderCliente(jid,texto);
    if(ia.pedido_confirmado&&ia.pedido){
      const wpp=jid.split('@')[0].replace(/\D/g,'');
      const r=await registrarPedido(ia.pedido,wpp);
      if(r.ok){
        const p=r.pedido,linhas=p.itens.map((i)=>`${i.qtd}x ${i.nome}${i.variacao?` (${i.variacao})`:''}`).join(', ');
        await enviar(jid,`${ia.resposta}\n\n✅ Pedido *${p.codigo}* registrado!\nItens: ${linhas}\nTotal: R$ ${p.total.toFixed(2).replace('.',',')}`);
        limparHistorico(jid);logPainel(`Pedido ${p.codigo} criado (${p.cliente}).`);
        if(DONO)await enviar(`${DONO}@s.whatsapp.net`,`🛒 *Novo Pedido ${p.codigo}*\nCliente: ${p.cliente} (${p.whatsapp})\nItens: ${linhas}\nTotal: R$ ${p.total.toFixed(2).replace('.',',')}\nPgto: ${p.pagamento}\nEnd.: ${p.endereco} - CEP ${p.cep}`).catch(()=>{});
      }else{await enviar(jid,`Não consegui finalizar ainda: ${r.erro}`);logPainel(`Pedido barrado: ${r.erro}`);}
    }else await enviar(jid,ia.resposta);
  }catch(e){logPainel('Erro atendimento: '+e.message);await enviar(jid,'Tive um problema rápido aqui, pode tentar de novo em instantes?').catch(()=>{});}
}

// CONEXÃO WHATSAPP
async function connectToWhatsApp(comPareamento=false){
  cancelarReconexao();
  if(sockAtual){try{sockAtual.ev.removeAllListeners();sockAtual.end(undefined);}catch(_){}sockAtual=null;}
  await carregarNumeroFirebase();
  permitirPareamento=comPareamento;
  painelBot.status=comPareamento?'pairing':'connecting';

  const{state,saveCreds}=await useFirebaseAuthState();
  if(!state.creds?.registered&&!permitirPareamento){
    painelBot.status='close';
    logPainel('[Conexão] Nenhuma sessão ativa. Clique em Nova Conexão no painel.');
    return;
  }

  let version;
  try{({version}=await fetchLatestBaileysVersion());}catch(_){}

  const sock=makeWASocket({
    ...(version?{version}:{}),
    auth:state,
    printQRInTerminal:false,
    browser:['Ubuntu','Chrome','22.04.4'],
    logger:pino({level:'warn'}),
    markOnlineOnConnect:false,
    syncFullHistory:false,
    connectTimeoutMs:60000,
    defaultQueryTimeoutMs:60000,
    keepAliveIntervalMs:25000,
    retryRequestDelayMs:500,
    emitOwnEvents:false,
    getMessage:async()=>undefined
  });

  sockAtual=sock;
  sock.ev.on('creds.update',saveCreds);

  sock.ev.on('connection.update',async(update)=>{
    if(sock!==sockAtual)return;
    const{connection,lastDisconnect,qr}=update;

    if((qr||connection==='connecting')&&!sock.authState.creds.registered&&permitirPareamento&&!pairingRequested){
      if(!NUMERO_BOT||NUMERO_BOT.length<10){logPainel('[Pareamento] Número não configurado no painel.');return;}
      pairingRequested=true;
      setTimeout(async()=>{
        try{
          const code=await sock.requestPairingCode(NUMERO_BOT);
          painelBot.pairingCode=code?.match(/.{1,4}/g)?.join('-')||code;
          painelBot.status='pairing';
          logPainel(`🔑 CÓDIGO DE PAREAMENTO: ${painelBot.pairingCode}`);
        }catch(err){pairingRequested=false;logPainel('[Pareamento] Erro: '+err.message);}
      },3000);
    }

    if(connection==='close'){
      pairingRequested=false;
      const err=lastDisconnect?.error;
      const statusCode=err?.output?.statusCode;
      const errMsg=String(err?.message||err?.output?.payload?.message||'').toLowerCase();
      const isConflict=statusCode===DisconnectReason.connectionReplaced||errMsg.includes('conflict')||errMsg.includes('replaced');
      try{sock.ev.removeAllListeners();}catch(_){}
      if(sockAtual===sock)sockAtual=null;

      if(statusCode===DisconnectReason.restartRequired){
        logPainel('[Conexão] Reinício solicitado pelo WhatsApp (restartRequired)...');
        agendarReconexao(1500);
        return;
      }

      painelBot.pairingCode=null;
      permitirPareamento=false;

      const sessaoPerdida=statusCode===DisconnectReason.loggedOut||statusCode===DisconnectReason.badSession||statusCode===DisconnectReason.multideviceMismatch||statusCode===403;
      if(sessaoPerdida||!sock.authState.creds?.registered){
        painelBot.status='close';
        cancelarReconexao();
        logPainel(`[Conexão] Sessão encerrada (código ${statusCode??'desconhecido'}). Limpando sessão e pausando reconexão.`);
        await clearFirebaseAuthSession();
        return;
      }

      if(tentativasReconexao>=MAX_TENTATIVAS_RECONEXAO){
        painelBot.status='close';
        cancelarReconexao();
        logPainel(`[Conexão] ${MAX_TENTATIVAS_RECONEXAO} falhas seguidas. Reconexão automática pausada. Use o painel para reconectar.`);
        return;
      }

      if(isConflict){
        const agora=Date.now();
        if(agora-ultimoConflito>5*60*1000)conflitosSeguidos=0;
        ultimoConflito=agora;
        conflitosSeguidos++;
        tentativasReconexao++;
        const esperaConflito=Math.min(25000*Math.pow(2,conflitosSeguidos-1),120000);
        painelBot.status='connecting';
        logPainel(`[Conexão] Conflito de sessão. Tentativa ${tentativasReconexao}/${MAX_TENTATIVAS_RECONEXAO} em ${Math.round(esperaConflito/1000)}s...`);
        agendarReconexao(esperaConflito);
        return;
      }

      const espera=proximoDelayBackoff();
      painelBot.status='connecting';
      logPainel(`[Conexão] Queda (código ${statusCode??'desconhecido'}). Tentativa ${tentativasReconexao}/${MAX_TENTATIVAS_RECONEXAO} em ${Math.round(espera/1000)}s...`);
      agendarReconexao(espera);
    }else if(connection==='open'){
      pairingRequested=false;
      permitirPareamento=false;
      tentativasReconexao=0;
      conflitosSeguidos=0;
      painelBot.status='open';
      painelBot.pairingCode=null;
      logPainel('✅ [WhatsApp] Bot conectado!');
    }
  });

  sock.ev.on('messages.upsert',({messages,type})=>{
    if(sock!==sockAtual||type!=='notify')return;
    for(const m of(messages||[])){
      const jid=m.key?.remoteJid;
      if(!m.message||!jid||(!jid.endsWith('@s.whatsapp.net')&&!jid.endsWith('@lid')))continue;
      const texto=(m.message.conversation||m.message.extendedTextMessage?.text||'').trim();
      if(m.key.fromMe){
        if(botSent.has(m.key.id))continue;
        if(texto.toLowerCase()==='!ia'){pausas.delete(jid);logPainel(`IA reativada em ${jid}`);}
        else{pausas.set(jid,Date.now()+PAUSA_HUMANO_MS);logPainel(`Pausa humana (2h) em ${jid}`);}
        continue;
      }
      if(!texto)continue;
      if((pausas.get(jid)||0)>Date.now())continue;
      const b=buffers.get(jid)||{textos:[],timer:null};
      b.textos.push(texto);
      if(b.timer)clearTimeout(b.timer);
      b.timer=setTimeout(()=>processarBuffer(jid),DEBOUNCE_MS);
      buffers.set(jid,b);
    }
  });
}

// SERVIDOR WEB + API DO PAINEL + AUTO-PING
const app=express();
app.use(express.json());
app.use((req,res,next)=>{
  res.setHeader('Access-Control-Allow-Origin','*');
  res.setHeader('Access-Control-Allow-Methods','GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers','Content-Type,x-admin-key');
  if(req.method==='OPTIONS')return res.sendStatus(200);
  next();
});
const auth=(req,res,next)=>req.headers['x-admin-key']===ADMIN_KEY?next():res.status(401).json({erro:'Senha admin incorreta.'});

app.get('/',(req,res)=>res.send(`Bot IA Loja: ${painelBot.status}`));
app.get('/api/bot/status',auth,(req,res)=>res.json({status:painelBot.status,numero:NUMERO_BOT,pairingCode:painelBot.pairingCode,logs:painelBot.logs}));
app.post('/api/bot/numero',auth,async(req,res)=>{
  const limpo=String(req.body?.numero||'').replace(/\D/g,'');
  if(limpo.length<10)return res.status(400).json({erro:'Número inválido.'});
  NUMERO_BOT=limpo;
  try{await fbFetch(`${FIREBASE_URL}/bot_config/numero.json`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(NUMERO_BOT)});}catch(_){}
  logPainel(`[Painel] Número salvo: ${NUMERO_BOT}`);
  res.json({ok:true,mensagem:`Número ${NUMERO_BOT} salvo!`});
});
app.post('/api/bot/parear',auth,async(req,res)=>{
  await carregarNumeroFirebase();
  if(!NUMERO_BOT||NUMERO_BOT.length<10)return res.status(400).json({erro:'Salve o número do bot antes de gerar o código.'});
  logPainel(`[Painel] Nova conexão solicitada para ${NUMERO_BOT}...`);
  cancelarReconexao();
  await clearFirebaseAuthSession();
  pairingRequested=false;
  tentativasReconexao=0;
  painelBot.pairingCode=null;
  connectToWhatsApp(true).catch((e)=>logPainel('[Erro] '+e.message));
  res.json({ok:true,mensagem:'Gerando código! Aguarde alguns segundos...'});
});
app.post('/api/bot/reconectar',auth,(req,res)=>{
  logPainel('[Painel] Reconexão manual solicitada...');
  cancelarReconexao();
  pairingRequested=false;
  tentativasReconexao=0;
  connectToWhatsApp(false).catch((e)=>logPainel('[Erro] '+e.message));
  res.json({ok:true,mensagem:'Tentando reconectar com a sessão salva...'});
});
app.post('/api/bot/limpar',auth,async(req,res)=>{
  logPainel('[Painel] Limpando sessão no Firebase...');
  cancelarReconexao();
  try{if(sockAtual){sockAtual.ev.removeAllListeners();sockAtual.end(undefined);sockAtual=null;}}catch(_){}
  await clearFirebaseAuthSession();
  pairingRequested=false;
  permitirPareamento=false;
  tentativasReconexao=0;
  painelBot.pairingCode=null;
  painelBot.status='close';
  res.json({ok:true,mensagem:'Sessão limpa! Clique em Nova Conexão quando quiser parear.'});
});

app.listen(PORT,()=>{
  console.log(`[Web] Servidor ativo na porta ${PORT}`);
  setInterval(()=>fetch(APP_URL).catch(()=>{}),10*60*1000);
});

connectToWhatsApp(false).catch((e)=>logPainel('[Conexão] Falha inicial: '+(e?.message||e)));
