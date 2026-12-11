(function(root, factory){
  if(typeof module === 'object' && module.exports) module.exports = factory();
  else root.HFReceivingCounts = factory();
})(typeof window === 'undefined' ? globalThis : window, function(){
  'use strict';
  // Route Board merges identical title/SKU pairs into one delivery row.
  // Only disambiguate shared legacy keys, preserving old drafts and receipts
  // for deliveries whose SKUs were already unique.
  function legacyKey(item){return item.sku||item.title;}
  function countKeys(items){
    var frequencies=new Map(), result=new Map(), used=new Set();
    for(var item of items){var base=legacyKey(item);frequencies.set(base,(frequencies.get(base)||0)+1);}
    for(var item of items){
      var base=legacyKey(item);
      var key=frequencies.get(base)>1 ? 'receiving-line:'+JSON.stringify([item.sku||'',item.title]) : base;
      if(typeof key!=='string'||!key.trim()||used.has(key))throw new Error('Delivery rows could not be uniquely identified. Contact logistics before submitting.');
      used.add(key);result.set(item,key);
    }
    return result;
  }
  return {legacyKey:legacyKey,countKeys:countKeys};
});
