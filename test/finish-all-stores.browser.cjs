// Isolated browser check: all requests are intercepted and no store report is sent.
const {chromium}=require('playwright');
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..');
const stores=require('../receiving-stores').ALL_STORES;

(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.HF_CHROMIUM_PATH});
  try{
    for(const store of stores){
      const context=await browser.newContext({serviceWorkers:'block',viewport:{width:390,height:844}});
      const page=await context.newPage(),errors=[],posts=[];let savedReport=null;
      const lake=store==='Lake Grove';
      const expected={orderId:lake?'gid://shopify/Order/101,gid://shopify/Order/102':'gid://shopify/Order/101',
        orderName:lake?'#101, #102':'#101',deliveryDate:'2026-12-29',pickedBy:'Fixture',crateCount:lake?13:1,
        foodShipmentKey:'a'.repeat(64),shipmentVerifiedAt:'2026-12-29T12:13:55Z',
        items:Array.from({length:lake?56:1},(_,i)=>({title:'Fixture item '+i,sku:'FIXTURE-'+i,expectedQty:2,pickedQty:2,status:'picked'}))};
      page.on('pageerror',e=>errors.push(e.message));
      await page.route('**/*',async route=>{
        const u=new URL(route.request().url()),p=u.pathname;
        if(u.hostname!=='receiving.test')return route.abort();
        if(p.startsWith('/receiving/'))return route.fulfill({contentType:'text/html',body:fs.readFileSync(path.join(root,'public/receiving.html'),'utf8')});
        if(p.startsWith('/api/expected/'))return route.fulfill({json:expected});
        if(p.startsWith('/api/eta/'))return route.fulfill({json:{started:false}});
        if(p.startsWith('/api/receiving-receipt/'))return route.fulfill({json:{ok:true,report:savedReport}});
        if(p==='/api/submit-receiving-check'){
          posts.push(route.request().postDataJSON());
          savedReport={id:store+'::isolated',store,orderId:expected.orderId,
            submittedAt:'2026-12-29T14:00:00Z',items:[],hasErrors:false,automation:{status:'complete'}};
          return route.fulfill({json:{ok:true,report:savedReport}});
        }
        const file=(p==='/receiving-counts.js'||p==='/receiving-stores.js')?path.join(root,p):path.join(root,'public',p);
        if(fs.existsSync(file))return route.fulfill({body:fs.readFileSync(file)});
        return route.fulfill({status:404,body:''});
      });
      await page.goto('http://receiving.test/receiving/'+encodeURIComponent(store)+'?access=isolated');
      await page.locator('#receivedByInput').fill('Local UI verification');
      for(const button of await page.locator('[data-confirm-key]').all())await button.click();
      assert.equal(await page.locator('#finishBtn').isDisabled(),false,store+' finish available after counts');
      await page.reload();await page.locator('#receivedByInput').waitFor();
      assert.equal(await page.locator('#receivedByInput').inputValue(),'Local UI verification',store+' name restored');
      assert.equal(await page.locator('#finishBtn').isDisabled(),false,store+' confirmations restored');
      await page.locator('#finishBtn').click();
      assert.equal(await page.locator('#confirmSubmitBtn').isVisible(),true,store+' shows final confirmation');
      await page.locator('#confirmSubmitBtn').click();
      await page.getByText('Receiving report saved.',{exact:false}).waitFor();
      assert.equal(posts.length,1,store+' submitted once');
      assert.equal(posts[0].store,store);
      assert.equal(Object.keys(posts[0].scannedCounts).length,expected.items.length);
      assert.deepEqual(errors,[],store+' page errors');
      await page.reload();await page.getByText('Receiving report saved.',{exact:false}).waitFor();
      assert.equal(posts.length,1,store+' reload never resubmits');
      assert.equal(await page.locator('#finishBtn').count(),0,store+' completed receipt stays locked');
      await context.close();
    }
    console.log('All 40 receiving stores: reload recovery, Finish, confirmation and one saved receipt passed in isolated Chromium');
  } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
