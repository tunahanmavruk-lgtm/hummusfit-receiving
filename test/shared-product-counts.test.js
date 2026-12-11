const test=require('node:test');
const assert=require('node:assert/strict');
const {countKeys}=require('../receiving-counts');
const {migrateSharedCounts}=require('../public/receiving-progress');
const {expectedItem,ambiguous}=require('../public/receiving-barcode');
const shared='641837885134', tiramisu='641837881655';
const items=[
  {sku:shared,title:'Turkey Bacon Cheddar Egg Muffins',scanCodes:[shared]},
  {sku:shared,title:'Buffin Muffin — Tiramisu',scanCodes:[shared,tiramisu]},
  {sku:'WRAP',title:'Wrap',scanCodes:['WRAP']},
];

test('same SKU does not share manual counts and ambiguous scans do not pick either row',()=>{
  const keys=countKeys(items), counts={};
  counts[keys.get(items[0])]=3;
  assert.equal(counts[keys.get(items[1])],undefined);
  counts[keys.get(items[1])]=12;
  assert.deepEqual(items.map(i=>counts[keys.get(i)]),[3,12,undefined]);
  assert.deepEqual([...countKeys([...items].reverse()).values()].reverse(),[...keys.values()]);
  assert.equal(keys.get(items[2]),'WRAP');
  assert.equal(ambiguous(items,shared),true);
  assert.equal(expectedItem(items,shared),null);
  assert.equal(expectedItem(items,tiramisu),items[1]);
  assert.throws(()=>countKeys([items[0],{...items[0]}]),/uniquely identified/);
});

test('old shared counts are never copied into new rows or silently replayed',()=>{
  const draft={expected:{items},scannedCounts:{[shared]:12,WRAP:2},resolvedKeys:{[shared]:true,WRAP:true}};
  const result=migrateSharedCounts(draft);
  assert.deepEqual(result.draft.scannedCounts,{WRAP:2});
  assert.deepEqual(result.draft.resolvedKeys,{WRAP:true});
  assert.equal(draft.scannedCounts[shared],12);
  assert.equal(migrateSharedCounts({...draft,pending:{scannedCounts:draft.scannedCounts}}).reviewRequired,true);
  assert.equal(migrateSharedCounts(result.draft),null);
});
