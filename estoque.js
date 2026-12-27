const{fbGet,fbGetEtag,fbPutIfMatch}=require('./firebase');
async function listarEstoque(){
  const d=(await fbGet('/estoque'))||{};
  return Object.entries(d).map(([id,v])=>({id,...v})).filter((it)=>it.ativo!==false);
}
function formatarCatalogo(lista){
  if(!lista.length)return'Nenhum produto cadastrado no momento.';
  return lista.map((it)=>`id=${it.id} | ${it.nome}${it.variacao?` (${it.variacao})`:''} | R$ ${Number(it.preco||0).toFixed(2)} | qtd=${Number(it.qtd||0)}${it.obs?` | ${it.obs}`:''}`).join('\n');
}
async function alterarQtd(id,delta){
  const p=`/estoque/${encodeURIComponent(id)}`;
  for(let i=0;i<5;i++){
    const{data,etag}=await fbGetEtag(p);
    if(!data)return{ok:false,erro:`Produto "${id}" não encontrado.`};
    if(delta<0&&data.ativo===false)return{ok:false,erro:`"${data.nome}" está pausado.`};
    const atual=Number(data.qtd||0),nova=atual+delta;
    if(nova<0)return{ok:false,erro:`Estoque insuficiente de "${data.nome}" (restam ${atual}).`};
    if(await fbPutIfMatch(p,{...data,qtd:nova,atualizadoEm:Date.now()},etag))return{ok:true,item:{...data,id,qtd:nova}};
  }
  return{ok:false,erro:'Conflito ao atualizar estoque. Tente novamente.'};
}
module.exports={listarEstoque,formatarCatalogo,alterarQtd};
