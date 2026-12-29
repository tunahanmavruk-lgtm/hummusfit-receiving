const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),crypto=require('node:crypto');
const {spawn}=require('node:child_process');
test('review manifest can be opened by its store, but cannot submit or post inventory',async t=>{
 if(fs.existsSync('/data'))return t.skip('Local isolated test only');
 const root=path.resolve(__dirname,'..'),tmp=fs.mkdtempSync(path.join(os.tmpdir(),'hf-review-http-'));
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
 for(const f of fs.readdirSync(root).filter(f=>f.endsWith('.js')))fs.copyFileSync(path.join(root,f),path.join(tmp,f));
 fs.symlinkSync(path.join(root,'node_modules'),path.join(tmp,'node_modules'),'dir');
 const store='Ronkonkoma',orderId='gid://shopify/Order/123',key='a'.repeat(64);
 const delivery={stopName:store,orderId,orderName:'#123',foodShipmentKey:key,foodShipmentVersion:'verified-food-shipment-v1',shopifyReviewPending:true,shipmentVerifiedAt:null,items:[{title:'Tacos',sku:'OLD',expectedQty:8,pickedQty:8,status:'picked'}]};
 let calls=0,submitReads=0,creditCalls=0;
 const mock=http.createServer((req,res)=>{
   res.setHeader('Content-Type','application/json');
   if(req.url===`/api/picked-summary/${store}`){
     if(req.headers['x-hf-receiving-review-draft']==='v1'){
       calls++;
       const token=req.headers.authorization.slice(7),[p,s]=token.split('.');
       assert.equal(s,crypto.createHmac('sha256','test-only').update(p).digest('base64url'));
       const decoded=JSON.parse(Buffer.from(p,'base64url'));
       assert.equal(decoded.store,store);assert.deepEqual(decoded.scope,['receiving.review.read']);
       return res.end(JSON.stringify(delivery));
     }
     submitReads++; // Deliberately return pending even on submit, to test defense in depth.
     return res.end(JSON.stringify(delivery));
   }
   if(req.method==='POST')creditCalls++;
   res.statusCode=404;res.end('{}');
 });
 await new Promise(r=>mock.listen(0,'127.0.0.1',r));t.after(()=>mock.close());
 const portServer=http.createServer();await new Promise(r=>portServer.listen(0,'127.0.0.1',r));const port=portServer.address().port;await new Promise(r=>portServer.close(r));
 const proc=spawn(process.execPath,['server.js'],{cwd:tmp,env:{PATH:process.env.PATH,PORT:String(port),HF_LOGISTICS_HANDOFF_SECRET:'test-only',STORE_TRACKING_SECRET:'store-test-only',ROUTE_BOARD_URL:`http://127.0.0.1:${mock.address().port}`},stdio:['ignore','pipe','pipe']});
 t.after(()=>proc.kill());await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('server startup timeout')),10000);proc.stdout.once('data',()=>{clearTimeout(timer);resolve();});proc.once('error',reject);});
 const sign=s=>{const p=Buffer.from(JSON.stringify({v:1,scope:'receiving.store',store:s})).toString('base64url');return p+'.'+crypto.createHmac('sha256','store-test-only').update(p).digest('base64url');};
 const base=`http://127.0.0.1:${port}`;
 const denied=await fetch(base+'/api/expected/'+store+'?access='+sign('Holbrook'));assert.equal(denied.status,403);
 const get=await fetch(base+'/api/expected/'+store+'?access='+sign(store));const payload=await get.json();assert.equal(get.status,200,JSON.stringify({payload,calls,submitReads}));assert.deepEqual(payload,delivery);assert.equal(calls,1);
 const body={access:sign(store),store,orderId,orderName:'#123',foodShipmentKey:key,receivedBy:'Test',submissionId:'b'.repeat(32),expectedItems:delivery.items,scannedCounts:{OLD:8}};
 const post=await fetch(base+'/api/submit-receiving-check',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 assert.equal(post.status,400);assert.equal((await post.json()).notSaved,true);assert.equal(submitReads,1);assert.equal(creditCalls,0);assert.equal(fs.existsSync(path.join(tmp,'reports.json')),false);
});
