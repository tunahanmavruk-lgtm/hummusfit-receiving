const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),crypto=require('node:crypto');
const {spawn}=require('node:child_process');

test('server rejects unstructured, fabricated and unverified receipts before saving or queuing inventory',async t=>{
  if(fs.existsSync('/data'))return t.skip('Local isolated test only');
  const root=path.resolve(__dirname,'..'),tmp=fs.mkdtempSync(path.join(os.tmpdir(),'hf-structured-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  for(const f of fs.readdirSync(root).filter(f=>f.endsWith('.js')))fs.copyFileSync(path.join(root,f),path.join(tmp,f));
  fs.symlinkSync(path.join(root,'node_modules'),path.join(tmp,'node_modules'),'dir');
  const delivery={orderId:'gid://shopify/Order/123',orderName:'#123',pickedBy:'Actual picker',items:[
    {sku:'WRAP',title:'Crispy Chicken Wrap',expectedQty:2,pickedQty:2,status:'picked'},
    {sku:'CASE-123',title:'Drink case',expectedQty:1,pickedQty:1,status:'picked',productTags:['Retail Essentials'],unitsPerCase:12},
    {sku:null,title:'Store supplies',expectedQty:1,pickedQty:1,status:'picked',productTags:['Other Essentials']}
  ]};
  let catalogStatus='matched',catalogSku='EXTRA-123',unavailable=false,writes=0;
  const mock=http.createServer(async(req,res)=>{
    res.setHeader('Content-Type','application/json');
    if(['/api/picked-summary/Holbrook','/api/picked-summary/Huntington'].includes(req.url)) {res.statusCode=unavailable?503:200;return res.end(JSON.stringify(delivery));}
    if(req.url==='/api/receiving-barcode-lookup')return res.end(JSON.stringify({status:catalogStatus,productStatus:'ACTIVE',variantId:'gid://shopify/ProductVariant/9',sku:catalogSku,title:'Server verified extra'}));
    writes++;res.statusCode=500;res.end('{}');
  });
  await new Promise(r=>mock.listen(0,'127.0.0.1',r));t.after(()=>mock.close());
  const sock=http.createServer();await new Promise(r=>sock.listen(0,'127.0.0.1',r));const port=sock.address().port;await new Promise(r=>sock.close(r));
  const proc=spawn(process.execPath,['server.js'],{cwd:tmp,env:{PATH:process.env.PATH,PORT:String(port),STORE_TRACKING_SECRET:'test-only',HF_LOGISTICS_HANDOFF_SECRET:'test-only',RECEIVING_AUTOMATION_ENABLED:'false',FOOD_SHIPMENT_PILOT:'Huntington',ROUTE_BOARD_URL:`http://127.0.0.1:${mock.address().port}`},stdio:['ignore','pipe','pipe']});
  t.after(()=>proc.kill());await new Promise((resolve,reject)=>{proc.stdout.once('data',resolve);proc.once('error',reject);});
  const p=Buffer.from(JSON.stringify({v:1,scope:'receiving.store',store:'Holbrook'})).toString('base64url');
  const access=p+'.'+crypto.createHmac('sha256','test-only').update(p).digest('base64url');
  const body=()=>({store:'Holbrook',access,submissionId:crypto.randomUUID(),orderId:delivery.orderId,expectedItems:structuredClone(delivery.items),scannedCounts:{WRAP:0,'CASE-123':1,'Store supplies':1}});
  const post=b=>fetch(`http://127.0.0.1:${port}/api/submit-receiving-check`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});
  async function rejected(b){const r=await post(b);assert.equal(r.status,400);assert.equal((await r.json()).notSaved,true);assert.equal(fs.existsSync(path.join(tmp,'reports.json')),false);assert.equal(writes,0);}
  for(const change of [
    b=>b.expectedItems[0].title='Typed new product',
    b=>b.expectedItems[0].pickedQty=200,
    b=>b.expectedItems[0].expectedQty=200,
    b=>b.expectedItems.splice(1,1),
    b=>b.expectedItems.push({sku:'FAKE',title:'Fake',pickedQty:1,expectedQty:1}),
    b=>b.orderId='gid://shopify/Order/999',
    b=>delete b.scannedCounts.WRAP,
    b=>b.scannedCounts.WRAP=null,
    b=>b.scannedCounts.WRAP='0',
    b=>b.scannedCounts.WRAP=1.5,
    b=>b.expectedItems[0]=null,
    b=>b.extraScans={'Chicken pesto':1},
    b=>{b.extraScans={'123456789012':1};b.extraDetails={'123456789012':{source:'manual'}};}
  ]){const b=body();change(b);await rejected(b);}
  unavailable=true;await rejected(body());unavailable=false;
  for(const status of ['unmatched','ambiguous']){
    catalogStatus=status;const b=body();b.extraScans={'123456789012':1};b.extraDetails={'123456789012':{lookupStatus:'matched',sku:'FORGED'}};await rejected(b);
  }
  catalogStatus='matched';catalogSku='WRAP';await rejected({...body(),extraScans:{'123456789012':1}});
  catalogSku='EXTRA-123';await rejected({...body(),extraScans:{'123456789012':1,'123456789013':1}});
  const good=body();good.expectedItems[1].productTags=['Other Essentials'];good.expectedItems[1].unitsPerCase=999;
  good.pickedBy='Forged picker';good.orderName='Forged order';good.extraScans={'123456789012':2};good.extraDetails={'123456789012':{source:'entered',sku:'FORGED'}};
  const response=await post(good);assert.equal(response.status,200);const saved=await response.json();
  assert.equal(saved.report.orderName,'#123');assert.equal(saved.report.pickedBy,'Actual picker');
  assert.equal(saved.report.items[0].actuallyReceived,0);assert.equal(saved.report.items[1].receivingCategory,'retail_essentials');assert.equal(saved.report.items[1].unitsPerCase,12);
  assert.equal(saved.report.extraItems[0].sku,'EXTRA-123');assert.equal(saved.report.extraItems[0].catalogVerified,true);
  unavailable=true;const replay=await post(good);assert.equal(replay.status,200);assert.equal((await replay.json()).report.id,saved.report.id);
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmp,'reports.json'))).length,1);assert.equal(writes,0);

  unavailable=false;
  delivery.orderId='gid://shopify/Order/124';
  delivery.orderName='#124';
  delivery.foodShipmentKey='a'.repeat(64);
  delivery.shipmentVerifiedAt=new Date().toISOString();
  Object.assign(delivery.items[0],{pickedQty:0,status:'missing'});
  const pilot=body();
  pilot.store='Huntington';
  const pilotPayload=Buffer.from(JSON.stringify({v:1,scope:'receiving.store',store:pilot.store})).toString('base64url');
  pilot.access=pilotPayload+'.'+crypto.createHmac('sha256','test-only').update(pilotPayload).digest('base64url');
  assert.equal((await post(pilot)).status,400,'a downgraded Route Board cannot accept new Huntington receipts');
  delivery.foodShipmentVersion='verified-food-shipment-v1';
  assert.equal((await post(pilot)).status,400,'an old client cannot submit an unscoped shipment');
  pilot.foodShipmentKey=delivery.foodShipmentKey;
  delete pilot.scannedCounts.WRAP;
  assert.equal((await post(pilot)).status,400,'an omitted count cannot become an explicit zero');
  pilot.scannedCounts.WRAP=0;
  const accepted=await post(pilot);
  assert.equal(accepted.status,200);
  const savedPilot=(await accepted.json()).report;
  assert.equal(savedPilot.foodShipmentKey,delivery.foodShipmentKey);
  assert.equal(savedPilot.shipmentVerifiedAt,delivery.shipmentVerifiedAt);
  assert.equal(savedPilot.items[0].actuallyReceived,0);
  assert.equal((await (await post(pilot)).json()).report.id,savedPilot.id);
  assert.equal(writes,0);

  // Large deliveries carry catalog metadata in existing saved browser drafts.
  // They must pass the JSON parser without changing that immutable retry body.
  delivery.orderId='gid://shopify/Order/125,gid://shopify/Order/126';
  delivery.orderName='#125, #126';
  delete delivery.foodShipmentKey;
  delete delivery.shipmentVerifiedAt;
  delivery.items=Array.from({length:89},(_,i)=>({
    sku:`ITEM-${i}`,title:`Delivery item ${i}`,expectedQty:2,
    pickedQty:i===88?0:2,status:i===88?'missing':'picked',
    productCollections:[{title:'Catalog metadata '.repeat(80)}]
  }));
  const large=body();
  large.scannedCounts=Object.fromEntries(delivery.items.map(i=>[i.sku,i.pickedQty]));
  const serialized=JSON.stringify(large);
  assert.ok(Buffer.byteLength(serialized)>100*1024,'regression exceeds Express default body limit');
  const largeResponse=await post(large);
  const largeResult=await largeResponse.json();
  assert.equal(largeResponse.status,200,JSON.stringify(largeResult));
  const largeReport=largeResult.report;
  assert.equal(largeReport.items.length,89);
  assert.equal(largeReport.items[88].actuallyReceived,0);
  unavailable=true;
  const largeReplay=await post(JSON.parse(serialized));
  assert.equal(largeReplay.status,200);
  assert.equal((await largeReplay.json()).report.id,largeReport.id);
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmp,'reports.json'))).length,3);
  assert.equal(writes,0,'isolated receipt tests never write inventory');
  // Archived orders can retain an old Shopify SKU after the catalog is fixed.
  // Use the two verified label codes from the collision, with a synthetic order.
  unavailable=false;
  delivery.orderId='gid://shopify/Order/127';
  delivery.orderName='#127';
  const shared='641837885134';
  delivery.items=[
    {sku:shared,title:'Turkey Bacon Cheddar Egg Muffins',expectedQty:3,pickedQty:3,status:'picked',scanCodes:[shared]},
    {sku:shared,title:'Buffin Muffin — Tiramisu',expectedQty:12,pickedQty:12,status:'picked',scanCodes:[shared,'641837881655']},
  ];
  const {countKeys}=require('../receiving-counts');
  const keys=[...countKeys(delivery.items).values()];
  const old=body();old.scannedCounts={[shared]:12};
  const denied=await post(old);assert.equal(denied.status,400);
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmp,'reports.json'))).length,3);
  const independent=body();independent.scannedCounts={[keys[0]]:3,[keys[1]]:12};
  const independentResponse=await post(independent);
  const independentResult=await independentResponse.json();
  assert.equal(independentResponse.status,200,JSON.stringify(independentResult));
  assert.deepEqual(independentResult.report.items.map(i=>i.actuallyReceived),[3,12]);
  assert.equal(independentResult.report.inventoryReconciliation.status,'requires_review');
  assert.equal(independentResult.report.automation,undefined);
  assert.equal((await (await post(independent)).json()).report.id,independentResult.report.id);
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmp,'reports.json'))).length,4);
  assert.equal(writes,0);

});
