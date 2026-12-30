// Isolated browser tests: every request is intercepted; no production writes.
// Run with NODE_PATH pointing at the bundled Playwright installation.
const {chromium,webkit}=require('playwright');
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..');
const expected={orderId:'gid://shopify/Order/100',orderName:'#100',pickedBy:'Test',crateCount:1,items:[
  {sku:'WRAP',title:'Crispy Chicken Wrap',expectedQty:2,pickedQty:2,status:'picked'},
  {sku:'BOWL',title:'Zeus Bowl',scanCodes:['123456789099'],expectedQty:1,pickedQty:1,status:'picked'}]};
async function fixture(browser,{failStorage=false,conflict=false,initialUnavailable=false,savedReceipt=false,items=null,store='Holbrook'}={}){
  const context=await browser.newContext({serviceWorkers:'block',viewport:{width:390,height:844}}),page=await context.newPage();
  const errors=[],posts=[];let report=null,first=true,catalogStatus='matched',currentExpected=structuredClone(expected),expectedStatus=initialUnavailable?409:200;
  if(items)currentExpected.items=structuredClone(items);
  if(savedReceipt)report={id:'Holbrook::saved',store:'Holbrook',orderId:expected.orderId,receivedBy:'Staff',submittedAt:'2026-10-27T14:00:00Z',items:[],hasErrors:false,automation:{status:'complete'}};
  page.on('pageerror',e=>errors.push(e.message));
  if(failStorage)await page.addInitScript(()=>{Storage.prototype.setItem=function(){throw new Error('Storage is full');};});
  await page.clock.install();
  await page.route('**/*',async route=>{
    const u=new URL(route.request().url()),p=u.pathname;
    if(u.hostname!=='receiving.test')return route.abort();
    if(p.startsWith('/receiving/'))return route.fulfill({contentType:'text/html',body:fs.readFileSync(path.join(root,'public/receiving.html'),'utf8')});
    if(p==='/api/expected/'+encodeURIComponent(store)&&expectedStatus===0)return route.abort();
    if(p==='/api/expected/'+encodeURIComponent(store))return route.fulfill({status:expectedStatus,json:expectedStatus===200?currentExpected:{code:'current_delivery_unavailable',error:'Today’s delivery is not yet verified for receiving.'}});
    if(p==='/api/eta/'+encodeURIComponent(store))return route.fulfill({json:{delivered:true,deliveredAt:'2026-10-14T13:00:00Z'}});
    if(p==='/api/receiving-receipt/'+encodeURIComponent(store))return route.fulfill({json:{ok:true,report:report&&report.orderId===u.searchParams.get('orderId')?report:null}});
    if(p==='/api/lookup-received-barcode')return route.fulfill({json:{status:catalogStatus,title:'Extra meal',sku:'EXTRA'}});
    if(p==='/api/submit-receiving-check'){
      const body=route.request().postDataJSON();posts.push(body);
      if(conflict)return route.fulfill({status:409,json:{code:'receipt_conflict',error:'A different receipt already exists; contact logistics.'}});
      report={id:'Holbrook::test-receipt',store:'Holbrook',orderId:expected.orderId,hasErrors:true,errorPercent:50,
        inventoryReconciliation:{status:'corrected',label:'Shopify verified',detail:'Test proof'},automation:{status:'complete'}};
      if(first){first=false;return route.abort('failed');} // server saved; acknowledgment lost
      return route.fulfill({json:{ok:true,replayed:true,report}});
    }
    const file=(p==='/receiving-counts.js'||p==='/receiving-stores.js')?path.join(root,p):path.join(root,'public',p);
    if(p.endsWith('.css')&&fs.existsSync(file))return route.fulfill({contentType:'text/css',body:fs.readFileSync(file,'utf8')});
    if(p.endsWith('.png')&&fs.existsSync(file))return route.fulfill({contentType:'image/png',body:fs.readFileSync(file)});
    if(p.endsWith('.js')&&fs.existsSync(file))return route.fulfill({contentType:'application/javascript',body:fs.readFileSync(file,'utf8')});
    return route.fulfill({status:404,body:''});
  });
  await page.goto('http://receiving.test/receiving/'+encodeURIComponent(store)+'?access=test-only');
  if(initialUnavailable)await page.locator('#mainContent .error-state').filter({hasText:'Today’s delivery is not yet verified for receiving.'}).waitFor();
  else if(savedReceipt)await page.getByText('Receiving report saved.',{exact:false}).waitFor();
  else await page.locator('#receivedByInput').waitFor();
  return {page,context,posts,errors,setCatalogStatus(value){catalogStatus=value;},setUnavailable(status=409){expectedStatus=status;},setDelivery(value){currentExpected=value;expectedStatus=200;}};
}
async function counts(page){
  await page.locator('#receivedByInput').fill('Receiving Test');
  page.once('dialog',d=>d.accept('0'));
  await page.locator('[data-manual-key="WRAP"]').click();
  await page.locator('[data-confirm-key="BOWL"]').click();
}
async function run(engine,name){
  const browser=await engine.launch({headless:true,...(name==='Chromium'&&process.env.HF_CHROMIUM_PATH?{executablePath:process.env.HF_CHROMIUM_PATH}:{})});
  try {
    for(const failure of [409,503,0]){
    const offline=await fixture(browser);await counts(offline.page);offline.setUnavailable(failure);
    await offline.page.reload();await offline.page.locator('#receivedByInput').waitFor({timeout:5000});
    assert.equal(await offline.page.locator('#receivedByInput').inputValue(),'Receiving Test');
    assert.equal(await offline.page.locator('[data-manual-key="WRAP"]').textContent(),'0 / 2');
    assert.equal(await offline.page.locator('#finishBtn').isDisabled(),true,'cached draft cannot submit an unverified delivery');
    offline.setDelivery(structuredClone(expected));await offline.page.clock.fastForward(31000);
    await offline.page.waitForFunction(()=>!document.getElementById('finishBtn').disabled);
    assert.equal(await offline.page.locator('[data-manual-key="WRAP"]').textContent(),'0 / 2');
    assert.equal(offline.posts.length,0);assert.deepEqual(offline.errors,[]);await offline.context.close();
    }
    const tabs=await fixture(browser);await counts(tabs.page);tabs.setUnavailable(503);
    await tabs.page.reload();await tabs.page.locator('#receivedByInput').waitFor();
    await tabs.page.evaluate(()=>{
      const key=Object.keys(localStorage).find(k=>k.startsWith('hf-receiving-draft-v1:'));
      const draft=JSON.parse(localStorage.getItem(key));draft.scannedCounts.WRAP=7;draft.receivedBy='Other tab';
      localStorage.setItem(key,JSON.stringify(draft));
    });
    tabs.setDelivery(structuredClone(expected));await tabs.page.clock.fastForward(31000);
    await tabs.page.getByText('This receipt was changed in another tab.',{exact:false}).waitFor();
    assert.equal(await tabs.page.locator('[data-manual-key="WRAP"]').textContent(),'0 / 2','reconnection cannot overwrite on-screen counts from another tab');
    assert.equal(await tabs.page.locator('#receivedByInput').inputValue(),'Receiving Test');
    assert.equal(tabs.posts.length,0);await tabs.context.close();
    for(const store of ['Hicksville','Ares Philadelphia']){
      const extra=await fixture(browser,{store});await counts(extra.page);await extra.page.reload();
      await extra.page.locator('#receivedByInput').waitFor();
      assert.equal(await extra.page.locator('#receivedByInput').inputValue(),'Receiving Test',store+' saves on refresh');
      assert.equal(await extra.page.locator('[data-manual-key="WRAP"]').textContent(),'0 / 2');
      assert.equal(extra.posts.length,0);await extra.context.close();
    }
    const stable=await fixture(browser);await stable.page.locator('#receivedByInput').fill('Still typing');
    await stable.page.locator('#receivedByInput').focus();
    await stable.page.clock.fastForward(16000);
    assert.equal(await stable.page.locator('#receivedByInput').evaluate(el=>el===document.activeElement),true,'ETA polling preserves typing focus');
    assert.equal(await stable.page.evaluate(()=>getComputedStyle(document.documentElement).overscrollBehaviorY),'contain');
    const gesture=await stable.page.evaluate(()=>{
      function event(type,ys){const e=new Event(type,{bubbles:true,cancelable:true});Object.defineProperty(e,'touches',{value:ys.map(y=>({clientY:y}))});return e;}
      window.scrollTo(0,0);document.body.dispatchEvent(event('touchstart',[50]));
      const pull=document.body.dispatchEvent(event('touchmove',[90]));
      document.body.dispatchEvent(event('touchstart',[50,60]));
      const pinch=document.body.dispatchEvent(event('touchmove',[90,100]));
      document.body.dispatchEvent(event('touchstart',[90]));
      const normal=document.body.dispatchEvent(event('touchmove',[50]));
      return {pull,pinch,normal};
    });
    assert.deepEqual(gesture,{pull:false,pinch:true,normal:true},'boundary pull is contained; pinch and normal scrolling remain available');
    await stable.context.close();
    const large=await fixture(browser,{items:Array.from({length:120},(_,i)=>({sku:'ITEM-'+i,title:'Meal '+i,expectedQty:2,pickedQty:2,status:'picked'}))});
    assert.ok(await large.page.locator('[data-confirm-key="ITEM-70"]').evaluate(el=>el.getBoundingClientRect().height>=44),'count confirmation is easy to tap on a phone');
    await large.page.locator('[data-confirm-key="ITEM-70"]').click();
    const position=await large.page.evaluate(()=>window.scrollY);
    await large.page.clock.fastForward(16000);
    assert.equal(await large.page.evaluate(()=>window.scrollY),position,'ETA updates keep position on a large delivery');
    assert.equal(await large.page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true,'large delivery fits the phone');
    await large.page.reload();await large.page.locator('[data-confirm-key="ITEM-70"].done').waitFor();
    assert.equal(large.posts.length,0);assert.deepEqual(large.errors,[]);await large.context.close();

    const f=await fixture(browser),{page}=f;
    await page.locator('#deliverySearch').fill('chicken');
    assert.equal(await page.locator('[data-item-search]:visible').count(),1);
    assert.match(await page.locator('#deliverySearchSummary').textContent(),/Showing 1 of 2/);
    await page.locator('[data-confirm-key="WRAP"]').click();
    assert.equal(await page.locator('#deliverySearch').inputValue(),'chicken');
    assert.equal(await page.locator('#finishBtn').isDisabled(),true);
    await page.locator('#deliverySearch').fill('123456789099');
    assert.equal(await page.locator('[data-item-search]:visible').count(),1);
    assert.equal(await page.locator('[data-manual-key="BOWL"]').isVisible(),true);
    await page.locator('#deliverySearch').fill('no-such-item');assert.equal(await page.locator('#deliverySearchEmpty').isVisible(),true);
    await page.locator('#clearDeliverySearch').click();assert.equal(await page.locator('[data-item-search]:visible').count(),2);
    await page.locator('#deliverySearch').fill('ZEUS bowl');assert.equal(await page.locator('[data-item-search]:visible').count(),1);
    await page.clock.fastForward(16000);assert.equal(await page.locator('#deliverySearch').inputValue(),'ZEUS bowl');
    await page.locator('#clearDeliverySearch').click();
    for(const invalid of ['1.5','2 apples','1e2','-1','']){
      let prompt=true;const listener=async d=>{if(prompt){prompt=false;await d.accept(invalid);}else await d.accept();};
      page.on('dialog',listener);await page.locator('[data-manual-key="WRAP"]').click();page.off('dialog',listener);
      assert.equal(await page.locator('[data-manual-key="WRAP"]').textContent(),'2 / 2');
    }
    await counts(page);
    await page.locator('#reportExtraBtn').click();
    page.once('dialog',d=>d.accept('2'));
    await page.locator('#handheldBarcode').fill('123456789012');await page.locator('#handheldSubmit').click();
    await page.getByText('Extra meal',{exact:false}).first().waitFor();
    await page.reload();await page.locator('#receivedByInput').waitFor();
    assert.equal(await page.locator('#receivedByInput').inputValue(),'Receiving Test');
    assert.equal(await page.locator('[data-manual-key="WRAP"]').textContent(),'0 / 2');
    assert.doesNotMatch(await page.locator('[data-confirm-key="WRAP"]').getAttribute('class'),/done/);
    assert.match(await page.locator('[data-zero-key="WRAP"]').getAttribute('class'),/done/);
    assert.match(await page.locator('main').textContent(),/Extra meal/);
    await page.locator('#finishBtn').click();await page.locator('#confirmSubmitBtn').click();
    await page.getByText('Connection interrupted or confirmation unavailable.',{exact:false}).waitFor();
    assert.equal(f.posts.length,1);assert.equal(await page.locator('[data-manual-key="WRAP"]').isDisabled(),true);
    f.setUnavailable(503);await page.reload();await page.locator('#retrySubmitBtn').waitFor();await page.locator('#retrySubmitBtn').click();
    await page.getByText('Receiving report saved.',{exact:false}).waitFor();
    assert.equal(f.posts.length,2);assert.deepEqual(f.posts[0],f.posts[1]);
    assert.equal(f.posts[1].scannedCounts.WRAP,0);assert.equal(f.posts[1].extraScans['123456789012'],2);
    await page.clock.fastForward(16000);assert.equal(await page.locator('#finishBtn').count(),0);
    f.setDelivery(structuredClone(expected));await page.reload();await page.getByText('Receiving report saved.',{exact:false}).waitFor();
    assert.equal(await page.evaluate(()=>window.HFReceivingProgress.create(localStorage,'Holbrook').list().length),0);
    assert.equal(f.posts.length,2);assert.deepEqual(f.errors,[]);
    const nextDelivery={...structuredClone(expected),orderId:'gid://shopify/Order/101',orderName:'#101',deliveryDate:'2026-10-27'};
    f.setDelivery(nextDelivery);await page.evaluate(()=>window.dispatchEvent(new Event('pageshow')));
    await page.locator('#receivedByInput').waitFor();assert.match(await page.locator('#dateOrderRow').textContent(),/#101/);
    assert.equal(await page.locator('#receivedByInput').inputValue(),'');assert.equal(f.posts.length,2,'a new delivery never resubmits the saved receipt');
    await f.context.close();
    const active=await fixture(browser);await counts(active.page);active.setDelivery(nextDelivery);
    await active.page.clock.fastForward(31000);await active.page.getByRole('button',{name:'Open current delivery'}).waitFor();
    assert.equal(await active.page.locator('[data-manual-key="WRAP"]').textContent(),'0 / 2');assert.equal(active.posts.length,0);
    await active.page.getByRole('button',{name:'Open current delivery'}).click();await active.page.locator('#receivedByInput').waitFor();
    assert.match(await active.page.locator('#dateOrderRow').textContent(),/#101/);
    assert.equal(await active.page.evaluate(()=>window.HFReceivingProgress.create(localStorage,'Holbrook').list().find(d=>d.expected.orderId.endsWith('/100')).scannedCounts.WRAP),0);
    assert.deepEqual(active.errors,[]);await active.context.close();
    const waiting=await fixture(browser,{initialUnavailable:true});assert.equal(await waiting.page.locator('#receivedByInput').count(),0);
    waiting.setDelivery(nextDelivery);await waiting.page.clock.fastForward(31000);await waiting.page.locator('#receivedByInput').waitFor();
    assert.match(await waiting.page.locator('#dateOrderRow').textContent(),/Delivery: Tuesday, October 27/);assert.equal(waiting.posts.length,0);assert.deepEqual(waiting.errors,[]);await waiting.context.close();
    const restored=await fixture(browser,{savedReceipt:true});
    await restored.page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
    await restored.page.waitForURL('http://receiving.test/receiving/Holbrook');
    await restored.page.getByText('Receiving report saved.',{exact:false}).waitFor();
    assert.equal(await restored.page.locator('#finishBtn').count(),0,'reopened completed receipt stays locked');
    assert.equal(restored.posts.length,0);await restored.context.close();
    const tomorrow=await fixture(browser,{savedReceipt:true});tomorrow.setUnavailable();
    await tomorrow.page.clock.fastForward(31000);
    await tomorrow.page.getByText('Today’s delivery is not yet verified for receiving.',{exact:false}).waitFor();
    assert.equal(await tomorrow.page.locator('main').isVisible(),false,'old saved receipt cannot appear as today’s form');
    tomorrow.setDelivery({...nextDelivery,deliveryDate:'2026-10-28'});
    await tomorrow.page.clock.fastForward(31000);await tomorrow.page.locator('#receivedByInput').waitFor();
    assert.match(await tomorrow.page.locator('#dateOrderRow').textContent(),/Delivery: Wednesday, October 28/);
    assert.equal(tomorrow.posts.length,0);assert.deepEqual(tomorrow.errors,[]);await tomorrow.context.close();
    const changedDelivery={...structuredClone(expected),items:[...structuredClone(expected.items),{sku:'BUFFIN',title:'Chocolate Buffin',expectedQty:12,pickedQty:12,status:'picked'}]};
    const untouched=await fixture(browser);untouched.setDelivery(changedDelivery);
    await untouched.page.clock.fastForward(31000);await untouched.page.locator('[data-manual-key="BUFFIN"]').waitFor();
    assert.equal(await untouched.page.locator('[data-item-search]').count(),3);assert.equal(untouched.posts.length,0);assert.deepEqual(untouched.errors,[]);await untouched.context.close();
    const amended=await fixture(browser);await counts(amended.page);amended.setDelivery(changedDelivery);
    await amended.page.clock.fastForward(31000);await amended.page.getByText('The delivery contents changed.',{exact:false}).first().waitFor();
    assert.equal(await amended.page.locator('[data-manual-key="WRAP"]').textContent(),'0 / 2');
    assert.equal(await amended.page.locator('[data-manual-key="WRAP"]').isDisabled(),true);
    assert.equal(await amended.page.locator('[data-manual-key="BUFFIN"]').count(),0);
    assert.equal(await amended.page.evaluate(()=>window.HFReceivingProgress.create(localStorage,'Holbrook').read('gid://shopify/Order/100').scannedCounts.WRAP),0);
    await amended.page.clock.fastForward(31000);assert.equal(amended.posts.length,0);assert.deepEqual(amended.errors,[]);await amended.context.close();
    const rechecked=await fixture(browser);await counts(rechecked.page);
    const repicked={...structuredClone(expected),foodShipmentKey:'a'.repeat(64),items:[{...expected.items[0],pickedQty:3},expected.items[1]]};
    rechecked.setDelivery(repicked);
    await rechecked.page.clock.fastForward(31000);
    await rechecked.page.getByText('Your counts are saved; recheck the 2 changed items',{exact:false}).first().waitFor();
    assert.equal(await rechecked.page.locator('[data-manual-key="WRAP"]').textContent(),'0 / 3');
    assert.equal(await rechecked.page.locator('#finishBtn').isDisabled(),true);
    await rechecked.page.locator('[data-zero-key="WRAP"]').click();
    await rechecked.page.locator('[data-confirm-key="BOWL"]').click();
    assert.equal(await rechecked.page.locator('#finishBtn').isDisabled(),false);
    await rechecked.page.locator('#finishBtn').click();
    await rechecked.page.locator('#confirmSubmitBtn').click();
    await rechecked.page.getByText('Connection interrupted or confirmation unavailable.',{exact:false}).waitFor();
    assert.equal(rechecked.posts.length,1);
    assert.equal(rechecked.posts[0].foodShipmentKey,repicked.foodShipmentKey);
    assert.equal(rechecked.posts[0].scannedCounts.WRAP,0);
    assert.deepEqual(rechecked.errors,[]);
    await rechecked.context.close();
    const savedChanged=await fixture(browser,{savedReceipt:true});savedChanged.setDelivery(changedDelivery);
    await savedChanged.page.clock.fastForward(31000);await savedChanged.page.getByText('Delivery contents changed after this receipt was saved.',{exact:false}).waitFor();
    assert.equal(await savedChanged.page.locator('#finishBtn').count(),0);assert.equal(savedChanged.posts.length,0);await savedChanged.context.close();
    const zero=await fixture(browser);
    await zero.page.locator('#receivedByInput').fill('Zero Count Test');
    assert.equal(await zero.page.locator('#finishBtn').isDisabled(),true);
    await zero.page.locator('[data-zero-key="WRAP"]').click();
    assert.equal(await zero.page.locator('[data-manual-key="WRAP"]').textContent(),'0 / 2');
    assert.match(await zero.page.locator('[data-zero-key="WRAP"]').textContent(),/0 received/);
    assert.doesNotMatch(await zero.page.locator('[data-confirm-key="WRAP"]').getAttribute('class'),/done/);
    assert.equal(await zero.page.locator('#finishBtn').isDisabled(),true);
    await zero.page.reload();await zero.page.locator('#receivedByInput').waitFor();
    assert.match(await zero.page.locator('[data-zero-key="WRAP"]').textContent(),/0 received/);
    await zero.page.locator('[data-confirm-key="WRAP"]').click();
    assert.equal(await zero.page.locator('[data-manual-key="WRAP"]').textContent(),'2 / 2');
    assert.equal(await zero.page.locator('[data-zero-key="WRAP"]').count(),0);
    zero.page.once('dialog',d=>d.accept('0'));
    await zero.page.locator('[data-manual-key="WRAP"]').click();
    await zero.page.reload();await zero.page.locator('#receivedByInput').waitFor();
    assert.match(await zero.page.locator('[data-zero-key="WRAP"]').textContent(),/0 received/);
    await zero.page.locator('[data-confirm-key="BOWL"]').click();
    assert.equal(await zero.page.locator('#finishBtn').isDisabled(),false);
    await zero.page.locator('#finishBtn').click();await zero.page.locator('#confirmSubmitBtn').click();
    await zero.page.getByText('Connection interrupted or confirmation unavailable.',{exact:false}).waitFor();
    assert.equal(zero.posts.length,1);assert.equal(zero.posts[0].scannedCounts.WRAP,0);
    assert.equal(zero.posts[0].scannedCounts.BOWL,1);assert.deepEqual(zero.errors,[]);
    await zero.context.close();
    const quota=await fixture(browser,{failStorage:true});await counts(quota.page);
    assert.equal(await quota.page.locator('#finishBtn').isDisabled(),true);
    assert.match(await quota.page.locator('#finishBtn').textContent(),/Progress could not be saved/);
    assert.equal(quota.posts.length,0);assert.match(await quota.page.locator('main').textContent(),/Storage is full/);await quota.context.close();
    const conflict=await fixture(browser,{conflict:true});await counts(conflict.page);await conflict.page.locator('#finishBtn').click();await conflict.page.locator('#confirmSubmitBtn').click();
    await conflict.page.getByText('A different receipt already exists; contact logistics.').waitFor();
    assert.equal(await conflict.page.locator('[data-manual-key="WRAP"]').isDisabled(),true);
    assert.equal(await conflict.page.locator('#retrySubmitBtn').count(),0);assert.equal(conflict.posts.length,1);await conflict.context.close();
    const unmatched=await fixture(browser);await counts(unmatched.page);unmatched.setCatalogStatus('unmatched');
    await unmatched.page.locator('#reportExtraBtn').click();
    assert.equal(await unmatched.page.locator('#scannerManualExtraBtn').count(),0);
    await unmatched.page.locator('#handheldBarcode').fill('Chicken pesto');await unmatched.page.locator('#handheldSubmit').click();
    assert.match(await unmatched.page.locator('#scanProgressLabel').textContent(),/descriptions cannot be submitted/);
    unmatched.page.once('dialog',d=>d.accept('1'));
    await unmatched.page.locator('#handheldBarcode').fill('123456789012');await unmatched.page.locator('#handheldSubmit').click();
    await unmatched.page.getByText('Unverified — scan again or ask logistics',{exact:false}).waitFor();
    assert.equal(await unmatched.page.locator('#finishBtn').isDisabled(),true);assert.equal(unmatched.posts.length,0);
    await unmatched.page.reload();await unmatched.page.locator('#receivedByInput').waitFor();
    assert.equal(await unmatched.page.locator('#finishBtn').isDisabled(),true);
    unmatched.setCatalogStatus('matched');await unmatched.page.locator('[data-retry-extra]').click();
    await unmatched.page.getByText('Product identified',{exact:false}).waitFor();
    assert.equal(await unmatched.page.locator('#finishBtn').isDisabled(),false);assert.deepEqual(unmatched.errors,[]);
    assert.equal(await unmatched.page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,'phone layout must not overflow horizontally');
    await unmatched.page.setViewportSize({width:390,height:844});await unmatched.page.screenshot({path:'/tmp/hf-receiving-search-'+name.toLowerCase()+'.png',fullPage:true});
    await unmatched.context.close();
    const shared='641837885134';
    const collision=await fixture(browser,{items:[
      {sku:shared,title:'Turkey Bacon Cheddar Egg Muffins',scanCodes:[shared],expectedQty:3,pickedQty:3,status:'picked'},
      {sku:shared,title:'Buffin Muffin — Tiramisu',scanCodes:[shared,'641837881655'],expectedQty:12,pickedQty:12,status:'picked'},
    ]});
    const muffin=collision.page.locator('.item-row').filter({hasText:'Turkey Bacon Cheddar Egg Muffins'});
    const tiramisu=collision.page.locator('.item-row').filter({hasText:'Buffin Muffin — Tiramisu'});
    await muffin.locator('.confirm-btn').click();
    assert.equal(await muffin.locator('.item-count').textContent(),'3 / 3');
    assert.equal(await tiramisu.locator('.item-count').textContent(),'0 / 12');
    await tiramisu.locator('.confirm-btn').click();
    assert.equal(await muffin.locator('.item-count').textContent(),'3 / 3');
    assert.equal(await tiramisu.locator('.item-count').textContent(),'12 / 12');
    await collision.page.reload();
    await tiramisu.locator('.item-count').waitFor();
    assert.equal(await muffin.locator('.item-count').textContent(),'3 / 3');
    assert.equal(await tiramisu.locator('.item-count').textContent(),'12 / 12');
    assert.equal(collision.posts.length,0);
    assert.deepEqual(collision.errors,[]);
    await collision.context.close();
    console.log(name+': HTTP/network draft recovery, all-store autosave, large-delivery scroll stability, pull containment, typing focus, completed-page rollover, active-draft preservation, waiting-to-ready refresh, item search, hidden unresolved items, strict quantities, blocked text, unverified extras and retry, refresh, zero counts, extra barcodes, lost response, frozen retry, same payload, completed screen, storage failure and conflict passed');
  } finally {await browser.close();}
}
(async()=>{await run(chromium,'Chromium');if(!process.env.HF_CHROMIUM_ONLY)await run(webkit,'WebKit');})().catch(e=>{console.error(e);process.exitCode=1;});
