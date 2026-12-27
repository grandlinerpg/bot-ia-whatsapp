const FIREBASE_URL=(process.env.FIREBASE_URL||'https://bot-ia-2961e-default-rtdb.firebaseio.com').replace(/\/+$/,'');
const GEMINI_MODEL=process.env.GEMINI_MODEL||'gemini-3.5-flash-lite';
const NOME_LOJA=process.env.NOME_LOJA||'nossa loja';
const historicos=new Map();

function limparHistorico(jid){historicos.delete(jid);}

async function carregarEstoque(){
  try{
    const res=await fetch(`${FIREBASE_URL}/estoque.json`);
    const data=await res.json();
    if(!data||typeof data!=='object')return 'Estoque vazio no momento.';
    const lista=Object.entries(data).map(([id,p])=>{
      if(!p||typeof p!=='object')return null;
      const nome=p.nome||id;
      const preco=Number(p.preco||0).toFixed(2).replace('.',',');
      const qtd=p.quantidade??p.qtd??p.estoque??0;
      const variacao=p.variacao?` | Variação: ${p.variacao}`:'';
      return `- [ID: ${id}] ${nome}${variacao} | R$ ${preco} | Disponível: ${qtd}`;
    }).filter(Boolean);
    return lista.length?lista.join('\n'):'Estoque vazio no momento.';
  }catch(_){return 'Não foi possível consultar o estoque agora.';}
}

async function perguntarIA(prompt,systemInstruction=null,jsonMode=false){
  const key=process.env.GEMINI_API_KEY;
  if(!key)throw new Error('GEMINI_API_KEY não configurada');
  const url=`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${key}`;
  const body={
    contents:Array.isArray(prompt)?prompt:[{role:'user',parts:[{text:prompt}]}],
    ...(systemInstruction?{systemInstruction:{parts:[{text:systemInstruction}]}}:{}),
    ...(jsonMode?{generationConfig:{responseMimeType:'application/json'}}:{})
  };
  const res=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data=await res.json();
  if(!res.ok)throw new Error(data.error?.message||'Erro na API Gemini');
  return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim()||'';
}

async function responderCliente(jid,texto){
  const estoque=await carregarEstoque();
  const hist=historicos.get(jid)||[];
  hist.push({role:'user',parts:[{text:texto}]});
  if(hist.length>20)hist.splice(0,hist.length-20);

  const instrucao=`Você é o atendente virtual da ${NOME_LOJA} no WhatsApp. Seja educado, direto e natural.
ESTOQUE ATUAL:
${estoque}

REGRAS:
- Só venda produtos que existam no estoque e com quantidade disponível.
- Para fechar um pedido, colete: nome do cliente, itens (com quantidade e variação se houver), forma de pagamento, endereço completo e CEP.
- Só marque "pedido_confirmado": true quando o cliente confirmar todos os dados acima.
- Responda SEMPRE em JSON válido neste formato exato:
{"resposta":"sua mensagem para o cliente","pedido_confirmado":false,"pedido":null}

Quando confirmar o pedido, preencha "pedido" assim:
{"cliente":"Nome","pagamento":"Pix/Cartão/Dinheiro","endereco":"Rua, nº, bairro, cidade","cep":"00000-000","itens":[{"id":"id_do_estoque","nome":"Nome do produto","variacao":"","qtd":1}]}`;

  const raw=await perguntarIA(hist,instrucao,true);
  let parsed;
  try{
    parsed=JSON.parse(raw.replace(/^```json\s*|\s*```$/g,'').trim());
  }catch(_){
    parsed={resposta:raw||'Pode repetir, por favor?',pedido_confirmado:false,pedido:null};
  }

  const resposta=String(parsed.resposta||'Pode repetir, por favor?').trim();
  hist.push({role:'model',parts:[{text:resposta}]});
  historicos.set(jid,hist);

  return{
    resposta,
    pedido_confirmado:Boolean(parsed.pedido_confirmado&&parsed.pedido),
    pedido:parsed.pedido||null
  };
}

module.exports={perguntarIA,responderCliente,limparHistorico};
