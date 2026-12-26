// The toolbar icon opens the checker window, or brings the open one to the front.
async function openPanel(){
  const url=chrome.runtime.getURL('panel.html');
  const [open]=await chrome.runtime.getContexts({contextTypes:['TAB'],documentUrls:[url]});
  if(open){ await chrome.windows.update(open.windowId,{focused:true,state:'normal'}); return; }
  const w=await chrome.windows.getLastFocused(), width=Math.min(500,w.width);
  // Chrome refuses positions that are mostly off-screen; then let it choose the place.
  await chrome.windows.create({url,type:'popup',width,height:w.height,left:w.left+w.width-width,top:w.top})
    .catch(()=>chrome.windows.create({url,type:'popup',width,height:800}));
}
chrome.action.onClicked.addListener(openPanel);
