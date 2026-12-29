// Isolated local browser fixture; no production requests or data.
const {chromium}=require('playwright');
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..');
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.HF_CHROMIUM_PATH||'/usr/bin/chromium'});
 const context=await browser.newContext({serviceWorkers:'block',viewport:{width:390,height:844}});
 const page=await context.newPage();let posts=0,errors=[];
 const delivery={orderId:'gid://shopify/Order/123',orderName:'#123',foodShipmentKey:'a'.repeat(64),foodShipmentVersion:'verified-food-shipment-v1',shopifyReviewPending:true,shipmentVerifiedAt:null,crateCount:1,items:[{title:'Tacos',sku:'OLD',expectedQty:8,pickedQty:8,status:'picked'}]};
 page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',async route=>{
   const u=new URL(route.request().url());const p=u.pathname;
   if(u.hostname!=='receiving.test')return route.abort();
   if(route.request().method()!=='GET'){posts++;return route.abort();}
   if(p.startsWith('/receiving/'))return route.fulfill({contentType:'text/html',body:fs.readFileSync(path.join(root,'public/receiving.html'),'utf8')});
   if(p==='/api/expected/Ronkonkoma')return route.fulfill({json:delivery});
   if(p==='/api/receiving-receipt/Ronkonkoma')return route.fulfill({json:{ok:true,report:null}});
   if(p==='/api/eta/Ronkonkoma')return route.fulfill({json:{started:false}});
   const file=p==='/receiving-counts.js'?path.join(root,p):path.join(root,'public',p);
   if(p.endsWith('.js')&&fs.existsSync(file))return route.fulfill({contentType:'application/javascript',body:fs.readFileSync(file,'utf8')});
   if(p.endsWith('.css')&&fs.existsSync(file))return route.fulfill({contentType:'text/css',body:fs.readFileSync(file,'utf8')});
   return route.fulfill({status:404,body:''});
 });
 try{
   await page.goto('http://receiving.test/receiving/Ronkonkoma?access=test-only');
   await page.locator('#receivedByInput').waitFor();
   await page.locator('#receivedByInput').fill('Fixture staff');
   await page.locator('[data-confirm-key="OLD"]').click();
   assert.equal(await page.locator('[data-manual-key="OLD"]').textContent(),'8 / 8');
   assert.equal(await page.locator('#finishBtn').isDisabled(),true);
   assert.match(await page.locator('#mainContent').innerText(),/Final submission and inventory posting remain locked/);
   await page.reload();await page.locator('#receivedByInput').waitFor();
   assert.equal(await page.locator('[data-manual-key="OLD"]').textContent(),'8 / 8');
   assert.equal(await page.locator('#finishBtn').isDisabled(),true);
   assert.equal(posts,0);assert.deepEqual(errors,[]);
   console.log('Pending review displays the delivery, preserves the count after reload, and cannot submit.');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
