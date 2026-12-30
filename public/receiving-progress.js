(function(root, factory){
  if(typeof module === 'object' && module.exports) module.exports = factory(require('../receiving-counts'));
  else root.HFReceivingProgress = factory(root.HFReceivingCounts);
})(typeof window === 'undefined' ? globalThis : window, function(counts){
  'use strict';
  if(!counts)return null;
  var countKeys=counts.countKeys,legacyKey=counts.legacyKey;
  var stores = ['Bellmore','Deer Park','Islip','Farmingdale','Holbrook','Huntington','Island Park','Lake Grove','Lindenhurst','Lynbrook','Miller Place','Ronkonkoma','Selden','Woodbury'];
  function canonical(value){ return String(value || '').split(',').map(function(s){return s.trim();}).sort().join(','); }
  function key(store, order){ return 'hf-receiving-draft-v1:' + encodeURIComponent(store) + ':' + encodeURIComponent(canonical(order)); }
  function migrateSharedCounts(draft){
    var items=draft.expected.items||[], keys=countKeys(items);
    var shared=[...new Set(items.filter(function(item){return keys.get(item)!==legacyKey(item);}).map(legacyKey))];
    var unsafe=shared.filter(function(key){
      return Object.hasOwn(draft.scannedCounts||{},key)||Object.hasOwn(draft.resolvedKeys||{},key)||
        Object.hasOwn(draft.pending?.scannedCounts||{},key);
    });
    if(!unsafe.length)return null;
    if(draft.pending||draft.completedReportId)return {reviewRequired:true};
    var updated=JSON.parse(JSON.stringify(draft));
    for(var key of unsafe){delete updated.scannedCounts?.[key];delete updated.resolvedKeys?.[key];}
    return {draft:updated,reviewRequired:false};
  }
  function signature(expected){
    var source=expected.items||[], keys=countKeys(source);
    var items=source.map(function(i){return [keys.get(i),i.expectedQty,i.pickedQty,i.status];}).sort(function(a,b){return JSON.stringify(a).localeCompare(JSON.stringify(b));});
    return JSON.stringify([expected.foodShipmentKey||null,items]);
  }
  function rebase(draft,current){
    if(draft.pending || canonical(draft.expected.orderId)!==canonical(current.orderId))return {reviewRequired:true};
    var old=draft.expected.items||[],fresh=current.items||[],before=countKeys(old),after=countKeys(fresh);
    var oldKeys=[...before.values()].sort(),newKeys=[...after.values()].sort();
    if(JSON.stringify(oldKeys)!==JSON.stringify(newKeys)||new Set(newKeys).size!==newKeys.length)return {reviewRequired:true};
    var result=JSON.parse(JSON.stringify(draft)),changed=[];
    for(var i=0;i<fresh.length;i++){
      var item=fresh[i],id=after.get(item),prior=old.find(function(p){return before.get(p)===id;});
      if(prior.sku!==item.sku)return {reviewRequired:true};
      var hasCount=Object.prototype.hasOwnProperty.call(result.scannedCounts||{},id),count=hasCount?result.scannedCounts[id]:0;
      if(!Number.isSafeInteger(count)||count<0||count>100000||(item.status==='missing'&&count>0))return {reviewRequired:true};
      if(prior.expectedQty!==item.expectedQty||prior.pickedQty!==item.pickedQty||prior.status!==item.status||prior.title!==item.title||
          draft.expected.foodShipmentKey!==current.foodShipmentKey||!hasCount){result.resolvedKeys[id]=false;changed.push(id);}
    }
    result.expected=JSON.parse(JSON.stringify(current));return {draft:result,changedKeys:changed,reviewRequired:false};
  }
  function create(storage, store){
    var prefix = 'hf-receiving-draft-v1:' + encodeURIComponent(store) + ':';
    var seen = Object.create(null);
    return {
      read: function(order){
        var raw = storage.getItem(key(store,order));
        seen[key(store,order)] = raw;
        if(!raw) return null;
        var draft = JSON.parse(raw);
        if(draft.version !== 1 || draft.store !== store || canonical(draft.expected.orderId) !== canonical(order)) throw new Error('Saved draft could not be verified. Do not clear browser storage; contact logistics.');
        return draft;
      },
      archive: function(draft){
        var clean=JSON.parse(JSON.stringify(draft));if(clean.pending)delete clean.pending.access;
        var target='hf-receiving-review-backup-v1:'+encodeURIComponent(store)+':'+Date.now()+':'+Math.random().toString(36).slice(2);
        var raw=JSON.stringify(clean);storage.setItem(target,raw);
        if(storage.getItem(target)!==raw)throw new Error('Previous receiving counts could not be preserved. Keep this page open.');
      },
      save: function(draft){
        var clean = JSON.parse(JSON.stringify(draft));
        clean.version = 1; clean.store = store; clean.updatedAt = new Date().toISOString();
        // A signed access link is never persisted in the draft.
        if(clean.pending) delete clean.pending.access;
        var raw = JSON.stringify(clean), target = key(store,clean.expected.orderId);
        if(Object.prototype.hasOwnProperty.call(seen,target) && storage.getItem(target)!==seen[target]) {
          throw new Error('This receipt was changed in another tab. Your current counts remain on screen. Contact logistics before closing either tab.');
        }
        storage.setItem(target,raw);
        if(storage.getItem(target) !== raw) throw new Error('Browser did not save receiving progress.');
        seen[target] = raw;
        return clean;
      },
      list: function(){
        var drafts=[];
        for(var i=0;i<storage.length;i++){
          var k=storage.key(i);
          if(k && k.indexOf(prefix)===0){
            var draft=JSON.parse(storage.getItem(k));
            if(draft.version===1 && draft.store===store && !draft.completedReportId) drafts.push(draft);
          }
        }
        return drafts.sort(function(a,b){return String(b.updatedAt).localeCompare(String(a.updatedAt));});
      }
    };
  }
  return { enabled: function(store){return stores.indexOf(store)!==-1;}, canonical:canonical, signature:signature, rebase:rebase, countKeys:countKeys, migrateSharedCounts:migrateSharedCounts, create:create };
});
