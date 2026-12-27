const express=require('express');
const pino=require('pino');
const{default:makeWASocket,DisconnectReason,fetchLatestBaileysVersion}=require('@whiskeysockets/baileys');
const{fbGet,fbPut,useFirebaseAuthState,clearAuth}=require('./firebase');
const{responderCliente,limparHistorico}=require('./ai');
const{registrarPedido}=require('./pedidos');

const PORT=process.env.PORT||3000;
const APP_URL=(process.env.APP_URL||'https://bot-ia-whatsapp-swmr.onrender.com').replace(/\/+$/,'');
const ADMIN_KEY=process.env.ADMIN_KEY||'loja123';
const DONO=String(process.env.DONO_NUMERO||'').replace(/\D/g,'');
const DEFAULT_NUM=String(process.env.BOT_NUMERO||'5511918448331').replace(/\D/g,'');
const DEBOUNCE_MS=6000,PAUSA_HUMANO_MS=2*60*60*1000;

let sock=null,status='close',pairingCode=null,numero=DEFAULT_NUM,gen=0,manualClose=false;
const logs=[],buffers=new Map(),pausas=new Map(),botSent=new Set();
const log=(m)=>{const l=`[${new Date().toLocaleTimeString('pt-BR',{timeZone:'America/Sao_Paulo'})}] ${m}`;logs.unshift(l);if(logs.length>50)logs.pop();console.log(l);};

const app=express();
app.use(express.json());
app.use((req,res,next)=>{res.setHeader('Access-Control-Allow-Origin','*');res.setHeader('Access-Control-Allow-Headers','Content-Type, x-admin-key');res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');if(req.method==='OPTIONS')return res.sendStatus(204);next();});
const auth=(req,res,next)=>req.headers['x-admin-key']===ADMIN_KEY?next():res.status(401).json({erro:'Senha admin inválida.'});

app.get('/',(req,res)=>res.send(`Bot IA Loja: ${status}`));
app.get('/api/bot/status',auth,(req,res)=>res.json({status,numero,pairingCode,logs}));
app.post('/api/bot/numero',auth,async(req,res)=>{const n=String(req.body?.numero||'').replace(/\D/g,'');if(n.length<10)return res.status(400).json({erro:'Número inválido.'});numero=n;await fbPut('/bot_config/numero',n);log(`Número salvo: ${n}`);res.json({mensagem:`Número ${n} salvo!`});});
app.post('/api/bot/parear',auth,async(req,res)=>{res.json({mensagem:'Gerando novo código...'});await fecharSocket();await clearAuth();pairingCode=null;iniciarBot(true).catch((e)=>log('Erro parear: '+e.message));});
app.post('/api/bot/reconectar',auth,async(req,res)=>{res.json({mensagem:'Reconectando...'});await fecharSocket();iniciarBot(false).catch((e)=>log('Erro reconectar: '+e.message));});
app.post('/api/bot/limpar',auth,async(req,res)=>{await fecharSocket();await clearAuth();pairingCode=null;status='close';log('Sessão apagada no Firebase.');res.json({mensagem:'Sessão limpa!'});});
app.listen(PORT,()=>log(`Servidor na porta ${PORT}`));
setInterval(()=>fetch(APP_URL).catch(()=>{}),10*60*1000);

async function fecharSocket(){manualClose=true;gen++;if(sock){try{sock.ev.removeAllListeners();sock.ws?.close();}catch(_){}sock=null;}status='close';}
async function enviar(jid,text){const s=await sock.sendMessage(jid,{text});if(s?.key?.id){botSent.add(s.key.id);setTimeout(()=>botSent.delete(s.key.id),60000);}}
async function processarBuffer(jid){
  const b=buffers.get(jid);buffers.delete(jid);
  if(!b||!sock||status!=='open')return;
  const texto=b.textos.join('\n').trim();if(!texto)return;
  try{
    const ia=await responderCliente(jid,texto);
    if(ia.pedido_confirmado&&ia.pedido){
      const wpp=jid.split('@')[0].replace(/\D/g,'');
      const r=await registrarPedido(ia.pedido,wpp);
      if(r.ok){
        const p=r.pedido,linhas=p.itens.map((i)=>`${i.qtd}x ${i.nome}${i.variacao?` (${i.variacao})`:''}`).join(', ');
        await enviar(jid,`${ia.resposta}\n\n✅ Pedido *${p.codigo}* registrado!\nItens: ${linhas}\nTotal: R$ ${p.total.toFixed(2).replace('.',',')}`);
        limparHistorico(jid);log(`Pedido ${p.codigo} criado (${p.cliente}).`);
        if(DONO)await enviar(`${DONO}@s.whatsapp.net`,`🛒 *Novo Pedido ${p.codigo}*\nCliente: ${p.cliente} (${p.whatsapp})\nItens: ${linhas}\nTotal: R$ ${p.total.toFixed(2).replace('.',',')}\nPgto: ${p.pagamento}\nEnd.: ${p.endereco} - CEP ${p.cep}`).catch(()=>{});
      }else{await enviar(jid,`Não consegui finalizar ainda: ${r.erro}`);log(`Pedido barrado: ${r.erro}`);}
    }else await enviar(jid,ia.resposta);
  }catch(e){log('Erro atendimento: '+e.message);await enviar(jid,'Tive um problema rápido aqui, pode tentar de novo em instantes?').catch(()=>{});}
}

async function iniciarBot(pedirCodigo=false){
  const myGen=++gen;manualClose=false;status='connecting';
  try{const n=await fbGet('/bot_config/numero');if(n)numero=String(n).replace(/\D/g,'');}catch(_){}
  const{state,saveCreds}=await useFirebaseAuthState();
  const{version}=await fetchLatestBaileysVersion();
  const s=makeWASocket({version,auth:state,logger:pino({level:'silent'}),browser:['Ubuntu','Chrome','20.0.04'],printQRInTerminal:false});
  sock=s;
  s.ev.on('creds.update',saveCreds);
  if(pedirCodigo&&!s.authState.creds.registered){
    status='pairing';
    setTimeout(async()=>{if(myGen!==gen)return;try{const c=await s.requestPairingCode(numero);pairingCode=c?.match(/.{1,4}/g)?.join('-')||c;log(`Código gerado: ${pairingCode}`);}catch(e){status='close';log('Erro código: '+e.message);}},3000);
  }
  s.ev.on('connection.update',({connection,lastDisconnect})=>{
    if(myGen!==gen)return;
    if(connection==='open'){status='open';pairingCode=null;log('WhatsApp conectado!');}
    if(connection==='close'){
      status='close';
      const code=lastDisconnect?.error?.output?.statusCode;
      if(!manualClose&&code!==DisconnectReason.loggedOut&&!pedirCodigo){log('Conexão caiu, tentando reconectar...');setTimeout(()=>{if(myGen===gen)iniciarBot(false).catch((e)=>log(e.message));},4000);}
      else if(code===DisconnectReason.loggedOut)log('Sessão deslogada no celular. Clique em Nova Conexão.');
    }
  });
  s.ev.on('messages.upsert',({messages,type})=>{
    if(myGen!==gen||type!=='notify')return;
    for(const m of messages){
      const jid=m.key?.remoteJid;
      if(!m.message||!jid||(!jid.endsWith('@s.whatsapp.net')&&!jid.endsWith('@lid')))continue;
      const texto=(m.message.conversation||m.message.extendedTextMessage?.text||'').trim();
      if(m.key.fromMe){
        if(botSent.has(m.key.id))continue;
        if(texto.toLowerCase()==='!ia'){pausas.delete(jid);log(`IA reativada em ${jid}`);}
        else{pausas.set(jid,Date.now()+PAUSA_HUMANO_MS);log(`Pausa humana (2h) em ${jid}`);}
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

(async()=>{
  try{
    const c=await fbGet('/baileys_auth/creds/data');
    if(c){log('Sessão encontrada no Firebase. Conectando...');await iniciarBot(false);}
    else log('Sem sessão salva. Clique em Nova Conexão no bot.html.');
  }catch(e){log('Erro inicial: '+e.message);}
})();
