const{fbPost}=require('./firebase');
const{alterarQtd}=require('./estoque');
async function registrarPedido(raw,whatsapp){
  const cliente=String(raw?.cliente||'').trim();
  const pagamento=String(raw?.pagamento||'').trim()||'A combinar';
  const cep=String(raw?.cep||'').replace(/\D/g,'');
  const endereco=String(raw?.endereco||'').trim();
  const obs=String(raw?.obs||'').trim();
  const rawItens=Array.isArray(raw?.itens)?raw.itens:[];
  const faltando=[];
  if(cliente.length<2)faltando.push('nome completo');
  if(cep.length!==8)faltando.push('CEP com 8 dígitos');
  if(endereco.length<6)faltando.push('endereço completo');
  if(!rawItens.length)faltando.push('itens do pedido');
  if(faltando.length)return{ok:false,erro:`Faltam dados para fechar: ${faltando.join(', ')}.`};
  const mapa=new Map();
  for(const it of rawItens){
    const id=String(it?.id||'').trim(),qtd=parseInt(it?.qtd,10);
    if(!id||!Number.isInteger(qtd)||qtd<=0)return{ok:false,erro:'Item ou quantidade inválida no pedido.'};
    mapa.set(id,(mapa.get(id)||0)+qtd);
  }
  const baixados=[],itensFinal=[];
  let total=0;
  for(const[id,qtd]of mapa.entries()){
    const r=await alterarQtd(id,-qtd);
    if(!r.ok){for(const b of baixados)await alterarQtd(b.id,b.qtd).catch(()=>{});return r;}
    baixados.push({id,qtd});
    const preco=Number(r.item.preco||0);
    total+=preco*qtd;
    itensFinal.push({id,nome:r.item.nome,variacao:r.item.variacao||'',qtd,preco});
  }
  const now=Date.now();
  const pedido={codigo:'PED-'+String(now).slice(-5),cliente,whatsapp:String(whatsapp||'').replace(/\D/g,''),pagamento,cep,endereco,obs,itens:itensFinal,total:Number(total.toFixed(2)),status:'pendente',criadoEm:now,atualizadoEm:now};
  try{await fbPost('/pedidos',pedido);return{ok:true,pedido};}
  catch(e){for(const b of baixados)await alterarQtd(b.id,b.qtd).catch(()=>{});throw e;}
}
module.exports={registrarPedido};
