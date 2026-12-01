(function(){
  const $=id=>document.getElementById(id);
  const srcColors={ChatGPT:'#10a37f',Claude:'#d97757',Gemini:'#4285f4',Custom:'var(--ac)'};
  function openConvViewer(conv){
    const modal=$('convViewerModal');
    $('convViewerDot').style.background=srcColors[conv.source]||'var(--ac)';
    $('convViewerTitle').textContent=conv.title||'Untitled Conversation';
    const turns=Math.floor(conv.messages.length/2);
    $('convViewerMeta').textContent=conv.source+' \u00B7 '+turns+' turns \u00B7 '+new Date(conv.date).toLocaleDateString();
    const msgs=$('convViewerMessages');
    msgs.innerHTML='';
    conv.messages.forEach(msg=>{
      const isUser=msg.role==='user';
      const wrapper=document.createElement('div');
      wrapper.style.cssText='display:flex;flex-direction:column;align-items:'+(isUser?'flex-end':'flex-start')+';';
      const roleLabel=document.createElement('div');
      roleLabel.style.cssText='font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:0.06em;color:var(--t3);margin-bottom:4px;padding:0 4px;';
      roleLabel.textContent=isUser?'You':'Assistant';
      const bubble=document.createElement('div');
      bubble.style.cssText='max-width:82%;padding:9px 13px;border-radius:'+(isUser?'12px 12px 4px 12px':'12px 12px 12px 4px')+';font-size:13px;line-height:1.55;white-space:pre-wrap;word-break:break-word;'+(isUser?'background:var(--ac-bg);color:var(--t1);border:1px solid var(--ac-bdr);':'background:var(--bg-surf);color:var(--t1);border:1px solid var(--bdr);');
      bubble.textContent=msg.content||'';
      wrapper.appendChild(roleLabel);
      wrapper.appendChild(bubble);
      msgs.appendChild(wrapper);
    });
    modal.style.display='flex';
    msgs.scrollTop=0;
  }
  $('convViewerClose').addEventListener('click',()=>{ $('convViewerModal').style.display='none'; });
  $('convViewerModal').addEventListener('click',e=>{ if(e.target===$('convViewerModal')) $('convViewerModal').style.display='none'; });
  document.addEventListener('keydown',e=>{ if(e.key==='Escape') $('convViewerModal').style.display='none'; });
  window._openConvViewer=openConvViewer;
})();
